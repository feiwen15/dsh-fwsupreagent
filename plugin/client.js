/**
 * Superagent — Web client half (M3 board).
 *
 * 形态：DSH Web 客户端插件（`dsh.client`，web 平台），纯 JS 无构建、无第三方依赖
 * （只用宿主提供的 `react`），产物由 `dsh-client-modules` 按 `./client` 导出原样加载。
 *
 * 注册面（0.2.2 已核实，见 docs/M3-board-client.md §1）：
 *  - `ctx.sidebarRightTabs.register({ id, kind, title, guide, priority })` —— 右侧栏 tab 类型；
 *  - `ctx.slots.register({ name:'sidebar.right.pane.tab', key:id }, Body)` —— 正文；
 *  - `ctx.slots.register({ name:'sidebar.right.pane.tab.title', key:id }, Title)` —— 可选标题；
 *  - `ctx.sidebarRight.openTab(kind)` / `mounted` / `openTabs` / `closeIn(...)` —— 打开与自愈；
 *  - `ctx.locale.register(NS,{zh,en})` + `ctx.locale.bind(NS)` —— 文案。
 * 参考：⟨asar⟩@deepseek-ai/dsh-client-ui-sidebar-right/README.zh.md:80-97（tab 类型/正文/标题席位、
 * 引导页、openTab 语义）；本机活样例 profile/created-plugins/53c3fec4-…/client.js:1,733-935。
 *
 * 数据面（M3 后端契约；后端未就绪时本文件仍可加载并显示"后端未就绪"）：
 *  - `GET  /superagent/api/board`    看板快照（F9-E E2 起**不再含** followups 推荐待办数据）
 *  - `GET  /superagent/api/settings` 设置（**早期版本起本 UI 不再渲染**；后端 API 保留）
 *  - `POST /superagent/api/settings` 保存设置（同上：API 保留、UI 不展示）
 *  - `POST /superagent/api/action`   按钮动作 { action, payload, ...payload }
 * 路由前缀可用 FALLBACK_BASES 里候选列表自愈（后端前缀若不同，以 docs/M3-board-backend.md 为准）。
 *
 * 页面（F9-E E2 起：followups「推荐待办」区退役，面板不再渲染；数据仍可经工具只读兼容）：
 *  ① 工单（含"哪里需要人"告警条，仅有需要人处理的事项时出现）
 *  ② 任务链
 *  ③ 授权范围（scope 区，F9-A 起）
 * 工具栏「显示已完成」默认关：工单/任务链默认只显示非终态（工单 queued/running/needs_you、
 * 链 running/paused）。
 * 刷新：进入 8s 轮询 + 手动刷新；错误只显示在页面内，不抛、不影响 DSH。
 */

// [announcement-refresh:start]
/**
 * 公告弹层缓存失效判据（纯函数；单测从本标记段抽取执行，浏览器与测试同源）。
 *
 * 背景：旧实现只在首次 GET 后缓存，早退条件让「关闭再打开 / 8s 轮询」都不刷新，
 * 只有整页重载才更新（用户现场：文件已更新但弹层仍显示旧字节数/时间）。
 *
 * 口径（fail-soft）：
 * - `cached` 为空 ⇒ 必须取（true）；
 * - `fresh` 为空/非对象 ⇒ 没有失效信号，不取（false）；
 * - 上次缓存是失败（ok!==true）⇒ 重试（true）；
 * - 身份字段（updatedAt/sha16/bytes/path）任一变化 ⇒ 失效（true）；否则 false。
 *
 * @param {object|undefined} cached 弹层缓存（GET /announcement 的 data 或 view.announcement）
 * @param {object|undefined} fresh 看板快照里的公告元数据（view.announcement）
 * @returns {boolean} 是否需要重新拉取
 */
function shouldRefetchAnnouncement(cached, fresh) {
  if (cached === undefined || cached === null) return true
  if (fresh === undefined || fresh === null || typeof fresh !== 'object') return false
  if (cached.ok !== true) return true
  const identityOf = (value) => {
    const source = value !== null && typeof value === 'object' && value.announcement !== undefined && value.announcement !== null
      ? value.announcement
      : value
    const object = source !== null && typeof source === 'object' ? source : {}
    return {
      updatedAt: typeof object.updatedAt === 'string' ? object.updatedAt : '',
      sha16: typeof object.sha16 === 'string' ? object.sha16 : '',
      bytes: Number.isFinite(object.bytes) ? object.bytes : -1,
      path: typeof object.path === 'string' ? object.path : '',
    }
  }
  const before = identityOf(cached)
  const after = identityOf(fresh)
  return before.updatedAt !== after.updatedAt
    || before.sha16 !== after.sha16
    || before.bytes !== after.bytes
    || before.path !== after.path
}
// [announcement-refresh:end]

// [reference-preview:start]
/**
 * 早期版本 R2 D1
 * 「打开」按钮的**端点 URL 生成**（纯函数；浏览器与 Node 单测跑同一份源码）。
 *
 * 旧实现 `window.open('file:///…')` 在 http 页面被浏览器/DSH Web 客户端拦截 ⇒ 点击静默无效；
 * 现改为插件同源只读预览端点：`GET <base>/file-preview?sessionId=<id>&path=<归一化的路径>`。
 * 相对路径与绝对路径都接受（服务端按会话工作区解析并做穿越防护）；反斜杠统一成 `/`。
 *
 * @param {string} base 后端路由前缀（如 `/superagent/api`；空/非字符串 ⇒ 默认前缀）
 * @param {string} sessionId 当前挂载会话 id（端点按该会话解析工作区）
 * @param {string} path 参考文档路径（工作区相对或绝对）
 * @returns {string} 端点 URL；参数缺失/非法 ⇒ `''`（调用方不渲染「打开」）
 */
function referencePreviewUrl(base, sessionId, path) {
  const baseText = typeof base === 'string' && base.trim() !== '' ? base.trim().replace(/\/+$/, '') : '/superagent/api'
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  const pathText = typeof path === 'string' ? path.trim() : ''
  if (id === '' || pathText === '') return ''
  const normalized = pathText.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (normalized === '') return ''
  // 逐段编码（与 DSH file address 同口径：`:` 保留可读，盘符 `E:` 不变成 `E%3A`；`/` 作为段分隔符保留）。
  const encodedPath = normalized.split('/').map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')).join('/')
  return `${baseText}/file-preview?sessionId=${encodeURIComponent(id)}&path=${encodedPath}`
}
// [reference-preview:end]

// [reference-open:start]
/**
 * 早期版本 A1 / E7；早期版本 T7： 「参考文档 → 打开」默认走 **host 系统默认程序打开
 * 接口** `POST <base>/open-file`（按用户要求
 * ⇒ Windows 系统默认关联；无关联 ⇒ OS 原生「打开方式」选择器）。
 *
 * 本标记段只放**纯函数**（浏览器与 Node 单测跑同一份源码；照 早期版本 `reference-preview` 段方式抽取）：
 *  - `referenceOpenUrl(base)`：端点 URL（base 缺省 `/superagent/api`、去尾斜杠）；
 *  - `referenceOpenModeOf(settingsReadonly)`：从看板快照 `settingsReadonly.rows` 的
 *    `referenceOpenMode` 行（`currentText` 为 JSON 文本）解析三模式；缺失/非法/坏 JSON/无投影 ⇒ `system`
 *    （默认；防未知状态静默走错路径）。
 */

/**
 * @param {string} base 后端路由前缀（如 `/superagent/api`；空/非字符串 ⇒ 默认前缀）
 * @returns {string} `POST` 端点 URL；参数在调用处补齐（body `{sessionId, path}`）
 */
function referenceOpenUrl(base) {
  const baseText = typeof base === 'string' && base.trim() !== '' ? base.trim().replace(/\/+$/, '') : '/superagent/api'
  return `${baseText}/open-file`
}

/**
 * 解析「参考文档打开方式」设置（数据源 = 面板已拿到的只读设置投影 `view.settingsReadonly`，
 * ⛔ 不新增端点/工具；行形状见 `host/settings-catalog.js#buildSettingsReadonly`：key/currentText/…）。
 *
 * @param {unknown} settingsReadonly 看板快照 `settingsReadonly`
 * @returns {'system'|'preview'|'browser-tab'} 三模式之一；任何缺失/非法 ⇒ `system`（默认）
 */
function referenceOpenModeOf(settingsReadonly) {
  const source = settingsReadonly !== null && typeof settingsReadonly === 'object' && !Array.isArray(settingsReadonly)
    ? settingsReadonly
    : {}
  const rows = Array.isArray(source.rows) ? source.rows : []
  const row = rows.find((item) => item !== null && typeof item === 'object' && item.key === 'referenceOpenMode')
  if (row === undefined) return 'system'
  let current = row.current
  if (current === undefined && typeof row.currentText === 'string') {
    try {
      current = JSON.parse(row.currentText)
    } catch {
      current = undefined
    }
  }
  return current === 'preview' || current === 'browser-tab' || current === 'system' ? current : 'system'
}

/**
 * 客户端构建标识（早期版本 R2 起）。
 *
 * 用途：面板工具栏显示本标识 + 打开点击日志带同一 build——用户/lead 刷新后可直接判断页面是否已加载
 * **新版前端 bundle**（旧包写 早期版本 → 早期版本）；早期版本 T7 改打开链路后同步为 `早期版本-r2`。
 * ⛔ 纯常量（无构建步骤/无 IO）：改 client.js 时**必须同步改这里**（m84 测试锚定）。
 */
const CLIENT_BUILD = '0.6.79-r1'
// [reference-open:end]

window.__ModuleLoader__.load({
  id: 'dsh-fwsupreagent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /**
     * 浏览器模块 id 必须等于包名（dsh-client-modules：模块 id == package name）。
     * 注意：Lead 若改 plugin/package.json 的 name，必须同步改这里与 tab 类型的 id。
     */
    const PACKAGE = 'dsh-fwsupreagent'
    /** locale 命名空间。 */
    const NS = 'superagent'
    /** 本插件拥有的右侧栏 tab kind（全注册表唯一）。 */
    const KIND = 'superagent-board'
    /** 轮询间隔。 */
    const POLL_MS = 8000
    /** 请求超时。 */
    const REQUEST_TIMEOUT_MS = 12000
    /** 后端路由前缀候选：第一个可用者会被记住；后端最终前缀以 docs/M3-board-backend.md 为准。 */
    const FALLBACK_BASES = ['/superagent/api', '/api/superagent']
    /** 自动打开重试预算（会话 store 由正在渲染的席位铸造）。 */
    const OPEN_RETRIES = 10
    /** 列表一次最多显示多少行（防止侧栏过长）。 */
    const LIST_LIMIT = 30
    /** 工单超过这个数量就放进滚动区，避免一屏刷屏。 */
    const TICKET_SCROLL_LIMIT = 10
    /** 早期版本：链展开状态记忆键（localStorage；存展开的 chain id 数组，默认全部收起）。 */
    const CHAIN_EXPAND_STORAGE_KEY = 'fw-supreagent.chain-expanded.v1'
    // 早期版本：按模块「显示已完成」/「需要你做什么」展开/批次折叠 的 localStorage 记忆键。
    // 早期版本 R2 [H4]：底部只读「设置」折叠区展开状态记忆键（默认收起）。
    const UI_FLAG_STORAGE_KEYS = Object.freeze({
      showDoneTickets: 'fw-supreagent.show-done.tickets.v1',
      showDoneChains: 'fw-supreagent.show-done.chains.v1',
      needsYouExpanded: 'fw-supreagent.needs-you-expanded.v1',
      readonlySettingsExpanded: 'fw-supreagent.readonly-settings-expanded.v1',
      // 早期版本 / F9-C R2 「已废弃」折叠区展开状态（默认 false=收起；
      // 票/链/scope 三处独立记忆）。
      abandonedTickets: 'fw-supreagent.abandoned.tickets.v1',
      abandonedChains: 'fw-supreagent.abandoned.chains.v1',
      abandonedScopes: 'fw-supreagent.abandoned.scopes.v1',
    })

    /** 读布尔 UI 记忆（不可用/损坏 ⇒ fallback）。 */
    function readUiFlag(key, fallback = false) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return fallback
        const raw = window.localStorage.getItem(key)
        if (raw === '1') return true
        if (raw === '0') return false
        return fallback
      } catch {
        return fallback
      }
    }
    /** 写布尔 UI 记忆（失败静默：仅本会话内存）。 */
    function writeUiFlag(key, value) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return
        window.localStorage.setItem(key, value === true ? '1' : '0')
      } catch { /* ignore */ }
    }
    /**
     * 早期版本 「显示已完成」默认关；关时列表只显示非终态。
     * 工单：queued/running/needs_you；链：running/paused。
     * 工单 chip 过滤与这个默认口径联动（关时 chip 只列非终态）。
     */
    // 早期环2：统一六态（queued/running/paused/needs_you/done/abandoned）。
    // R2（T-20261205-654）：stopped 已删出词表；client 终态 = host TERMINAL_STATUSES − abandoned
    // （abandoned 由下方独立折叠区处理，见 m160-02 设计差异）⇒ ['done']。
    const TICKET_OPEN_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
    const CHAIN_OPEN_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
    const TICKET_TERMINAL_STATUSES = Object.freeze(['done'])

    // [abandoned-rows:start]
    /**
     * 早期版本 / F9-C R2：**废弃（abandoned）行拆分**（票/链列表共用；
     * 「已废弃」默认折叠区的数据源）。
     *
     * ⛔ 纯函数、只读：不改行、不写账本；`base` = 非废弃行，交给既有列表/「显示已完成」逻辑
     * ⇒ 非废弃行渲染逐字不变。废弃行可由状态 chip 筛选（见 `TicketTable`）。
     */
    const ABANDONED_STATUS = 'abandoned'
    /** 行是否废弃（宽松：仅认 status 字符串，trim 后全等）。 */
    function isAbandonedRow(row) {
      return row !== null && typeof row === 'object' && !Array.isArray(row)
        && typeof row.status === 'string' && row.status.trim() === ABANDONED_STATUS
    }
    /** 拆成 `{abandoned, base}`（非法行丢弃，与既有 asArray/列表过滤口径一致）。 */
    function splitAbandonedRows(rows) {
      const list = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row)) : []
      const abandoned = []
      const base = []
      for (const row of list) {
        if (isAbandonedRow(row)) abandoned.push(row)
        else base.push(row)
      }
      return { abandoned, base }
    }
    // [abandoned-rows:end]

    // -----------------------------------------------------------------------
    // 文案（zh/en；缺 key 回退 key，locale 失败不影响页面）
    // -----------------------------------------------------------------------
    const zh = {
      'tab.title': 'fw supreagent',
      'guide.title': '打开 fw supreagent 看板',
      'guide.description': '授权范围 / 任务链 / 执行单元',
      'board.title': 'fw supreagent',
      'board.badge.live': '实时',
      'board.badge.offline': '后端未就绪',
      'board.badge.attention': '{n} 项需要你',
      'board.refresh': '刷新',
      'board.refreshing': '刷新中…',
      // 早期版本 R6：日报功能整体下线（用户『日报没用』）⇒ 面板 i18n 删除。
      // 早期版本 「显示已完成」按模块拆（工单一个、任务链一个），
      // 移除顶部全局开关；每模块独立 localStorage 记忆。
      'board.showDone': '显示已完成',
      'board.hideDone': '隐藏已完成',
      'board.showDoneTickets': '显示已完成执行单元',
      'board.hideDoneTickets': '隐藏已完成执行单元',
      'board.showDoneChains': '显示已完成任务链',
      'board.hideDoneChains': '隐藏已完成任务链',
      // 早期版本 「需要你做什么」面板（表格 + 默认折叠 + 前 3 条）。
      'needsYou.title': '需要你做什么',
      'needsYou.count': '共 {n} 条',
      'needsYou.more': '共 {n} 条，显示前 {shown} 条',
      'needsYou.expand': '展开全部',
      'needsYou.collapse': '收起',
      // 早期版本 Ring3 C2：panel.tidy —— 把 stale/已办结/已排期项移出（幂等、审计 panel/tidy、不动账本）。
      'needsYou.tidy': '整理',
      'needsYou.tidyHint': '移出 stale/已办结/已排期项（不动账本）',
      'needsYou.tidyDone': '已整理：移出 {n} 条（数据层保留）',
      'needsYou.tidyNone': '无需整理（已幂等）',
      // 2026-12-02 用户：「把那个按钮做成清空所有告知」——告知条数变多后刷屏。
      // 只清「告知」类（info/notice）行，⛔ 不动决策/待办行（那些需要用户处理）。
      'needsYou.clearNotices': '清空告知',
      'needsYou.clearNoticesHint': '清空全部「告知」行（只动 notices.json，不动账本/决策项）',
      'needsYou.clearNoticesDone': '已清空 {n} 条告知',
      'needsYou.col.index': '#',
      'needsYou.col.item': '待确认',
      'needsYou.col.recommend': '我的推荐',
      'needsYou.col.action': '所需操作',
      // 2026-12-02 用户看板 D2 三类（info=告知 / decision=待裁 / action=待操作）。
      'needsYou.kind.info': '告知',
      'needsYou.kind.decision': '待裁',
      'needsYou.kind.action': '待操作',
      'needsYou.info.time': '写入于 {time}',
      'needsYou.info.action': '无需操作，知悉即可；点「知道了」清除',
      'needsYou.installGate': '安装审批门',
      'needsYou.installGate.recommend': '回装（批准安装 + 重启后恢复链）',
      'needsYou.installGate.action': '回复批准；由秘书执行安装门',
      'needsYou.installGate.detail': '版本 {version} · 包 {packagePath} · sha16 {sha16} · 回退 {rollback} · 影响 {impact} · 需重启 {restart}',
      'needsYou.needsYou.recommend': '按待决问题给出选择',
      'needsYou.needsYou.action': '在对话中回答 / 裁定',
      'needsYou.failed.recommend': '看证据后 retry（或 stop）',
      'needsYou.failed.action': 'retry / stop',
      'needsYou.pausedChain.recommend': '确认后恢复链（chain_start）',
      'needsYou.pausedChain.action': '继续 / 停止链',
      'needsYou.pendingApproval.recommend': '核对后 approve',
      'needsYou.pendingApproval.action': 'approve / reject',
      'needsYou.wakeBlocked.recommend': '检查目标会话/冷唤醒后补投',
      'needsYou.wakeBlocked.action': '介入重试',
      // G4-R2b：client 只做 host 聚合行的**渲染投影** ⇒ 行来源新增的 4 类文案（host 行 source ⇒ 文案）。
      // ⛔ 不新增动作/按钮语义；zh/en 必须成对（缺 key 回退 key）。
      'needsYou.awaitingReview.recommend': '看执行者报告与证据后决定 approve / 打回',
      'needsYou.awaitingReview.action': '等总管审阅（无需你操作；可查看证据）',
      'needsYou.installGate.detailPlain': '待批准回装（版本/包/sha/回退/影响详见链卡片与工具返回）',
      'needsYou.holdNextRing.detail': '总管批准后已 hold：等秘书放行下一执行单元',
      'needsYou.rotateHold.detail': '等秘书注册新总管后自动放行（per-chain 动态轮换）',
      'needsYou.secretaryHold.detail': '秘书 hold：放行后继续',
      'attention.holdNextRing': '任务链 hold（待放行）',
      'attention.rotateHold': '轮换 hold（待注册总管）',
      'attention.secretaryHold': '秘书 hold',
      // 早期版本：项目参考文档（只给链接，点击打开文件）+ cost（只总 token/不可得如实标）。
      // 早期版本 R2 [H3]：A/C/D/E 置顶必读组 + 缺失显示「缺失」+ E 组只列路径 pointer（不读跨区内容）。
      'referenceDocs.title': '项目参考文档',
      'referenceDocs.none': '未发现参考文档（置顶 A/C/D/E 组 / README / 项目计划 / docs / 存档）。',
      'referenceDocs.open': '打开',
      'referenceDocs.copy': '复制路径',
      'referenceDocs.copied': '已复制路径：{path}',
      // 早期版本 R2 D1：旧 `openFailed`（"无法直接打开本地文件，已复制路径"）语义已被「预览端点」取代。
      // 三个新 key 分别覆盖：预览失败但已复制 / 预览失败需手动复制 / 复制失败（不再谎报"已复制"）。
      'referenceDocs.previewFailedCopied': '无法预览「{path}」（{detail}），已复制路径。',
      'referenceDocs.previewFailed': '无法预览「{path}」（{detail}），请手动复制路径。',
      'referenceDocs.copyFailed': '复制失败，请手动复制路径：{path}',
      // 早期版本 A1 / E7 「打开」默认=**系统默认程序**（用户口径），preview 模式=
      // 面板内只读预览（文本，≤200000 字符截断）。早期版本 T7：⛔ 成功不再显示任何成功文案（按用户要求
      // **失败仍必须可见**（openFailed/openFailedCopied 保留）。
      'referenceDocs.openFailed': '无法打开「{path}」（{detail}），请手动复制路径。',
      'referenceDocs.openFailedCopied': '无法打开「{path}」（{detail}），已复制路径。',
      'referenceDocs.previewTitle': '面板预览：{path}',
      'referenceDocs.previewClose': '关闭预览',
      'referenceDocs.previewTruncated': '内容超过 200000 字符已截断（完整内容请用系统默认程序打开）。',
      'referenceDocs.previewUnsupported': '该文件类型（{detail}）不支持面板预览，请用系统默认程序打开或复制路径。',
      'referenceDocs.previewLoadFailed': '面板预览加载失败（{detail}），请用系统默认程序打开或复制路径。',
      // （「含平台不支持降级」） 平台无系统 opener ⇒ **可见**降级为只读预览（⛔ 静默）。
      'referenceDocs.degradedToBrowserTab': '系统默认程序不可用（{detail}），已降级为只读预览：{path}',
      'referenceDocs.missing': '缺失',
      'referenceDocs.pointer': '仅路径 pointer（不读内容）',
      'referenceDocs.pinnedNote': '置顶必读：A→C→D→E；缺失显示「缺失」，不伪造',
      // 早期版本 R2 [H4]：面板最下方只读「设置」折叠区（默认收起；只读行由 board 快照 settingsReadonly 派生自 R1 schema）。
      // 固定提示语逐字（按用户要求定稿）：本区只读；如需修改请在对话中告知会话（秘书），由会话按口径执行并回显。
      'readonlySettings.expand': '设置（只读 · 展开 {n} 项）',
      'readonlySettings.collapse': '设置（只读 · 收起）',
      'readonlySettings.hint': '本区只读；如需修改请在对话中告知会话（秘书），由会话按口径执行并回显',
      'readonlySettings.unavailable': '设置快照不可用（旧服务端或读取失败）⇒ 不伪造键值；可在对话中让秘书查询口径。',
      'readonlySettings.change': '改法：对话',
      'readonlySettings.highRisk': '高风险',
      'readonlySettings.userOnly': '需用户明话',
      'readonlySettings.current': '当前值：{value}',
      'readonlySettings.default': '默认值：{value}',
      'readonlySettings.range': '范围：{value}',
      'readonlySettings.impact': '影响：{value}',
      // 早期版本 / 0.6.30：面板「总 token」真实会话用量（用户样例 5 项 + 工作区合计第二行）。
      'cost.totalUsage': '总 Token 用量 {tokens} tok',
      'cost.cacheHit': '缓存命中 {percent}%',
      'cost.uncachedInput': '未缓存输入 {tokens} tok',
      'cost.cacheRead': '缓存读取 {tokens} tok',
      'cost.output': '输出 {tokens} tok',
      'cost.workspaceTotal': '工作区合计：{tokens} tok（{sessions} 个会话）',
      'cost.total': '总 token：{tokens}',
      'cost.unavailable': '总 token：不可得（{reason}）',
      'cost.note': '（会话用量来自 DSH 内部存储/宿主接口，版本守卫；不可得如实标注、不估算）',
      'board.updatedAt': '最后更新 {time}',
      'board.never': '尚未成功加载',
      // 早期版本 R2 [判据③]：面板顶部显示客户端构建标识（判断刷新后是否加载到新前端 bundle）。
      'board.clientBuild': '客户端构建 {build}',
      // 早期版本：看板跟随当前挂载会话工作区，并在 header 显著显示绑定标识。
      'board.binding': '已绑定：{workspace} · {session}',
      'board.binding.none': '未绑定会话工作区',
      'board.unbound.title': '未绑定会话工作区',
      'board.unbound.hint': '看板数据只跟随当前挂载会话的工作区（不回落全局/其它工作区）；请在该工作区的会话中打开本看板。',
      // 早期版本 [任务单 A]：活动心跳状态条。
      'board.activity.running': '运行中',
      'board.activity.idle': '空闲',
      'board.activity.chain': '链 {id} · 执行单元 {step}',
      'board.activity.worker': '执行者 {ticket} 已运行 {elapsed}',
      'board.activity.lastEvent': '最后活动 {ago} 前',
      'board.activity.noActivity': '暂无活动记录',
      // 早期版本 [任务单 B]：总管准备期 / 执行者处理中文案（phase 分支）。
      'board.activity.managerPreparing': '总管准备中（{ticket}）· 已 {elapsed}',
      'board.activity.executorTicket': '执行者 {ticket} 处理中 · 已 {elapsed}',
      // 早期版本 [任务单 B]：工单/链行内活动徽标 + 会话跳转/复制。
      'board.row.running': '运行中 {elapsed}',
      'board.row.executorLabel': '执行者',
      'board.row.managerLabel': '总管',
      'board.row.managerPreparing': '总管准备中',
      'board.row.awaitingReview': '待总管审阅',
      'board.row.needsYou': '需要你',
      'board.row.queued': '排队中',
      'board.row.chainStep': '执行单元 {index}/{total}',
      'board.row.chainPaused': '已暂停',
      'board.row.ticketPaused': '已暂停',
      'board.row.chainQueued': '排队中',
      'board.row.chainNeedsYou': '待处理',
      'board.row.workerElapsed': '执行者 {ticket} 已运行 {elapsed}',
      'board.session.jumpTitle': '点击跳转到会话 {id}',
      'board.session.jumped': '已跳转到会话 {id}',
      'board.session.copied': '已复制会话 id：{id}（跳转不可用，可粘贴到侧栏/搜索打开）',
      'board.session.copyHint': '跳转不可用；会话 id：{id}（请手动复制到侧栏/搜索打开）',
      // 早期版本 [热修]：跳转失败显示具体原因（不再静默复制）。
      'board.session.jumpFailedCopied': '跳转失败（{code}{detail}）；已复制会话 id：{id}',
      'board.session.jumpFailed': '跳转失败（{code}{detail}）；会话 id：{id}（请手动复制到侧栏/搜索打开）',
      // 早期版本 [UX]：全部终态被隐藏时的空态提示（+一键展开）。
      // 早期版本 [追加要求 A/B/C]：needs_you 细分归因文案 + 处理中计数。
      'board.badge.processing': '{n} 项处理中',
      'attention.awaitingReview': '待总管审阅',
      'attention.executorSelfFix': '执行者修复中',
      'attention.managerHandling': '管家中处理',
      'attention.chainManagerHandling': '链已暂停 · 管家中处理',
      'attention.processing.title': '{n} 项处理中',
      'attention.processing.hint': '流水线内部等待，无需你操作',
      // 早期版本 [口径更正]：内部等待写进行内状态文本（统一「等待xx完成中」）。
      'status.waitingReview': '等待总管审阅完成中',
      'status.waitingExecutorFix': '等待执行者修复完成中',
      'status.waitingManager': '等待总管处理完成中',
      'status.waitingNextRing': '等待下一执行单元启动中',
      'status.compressionFailed': '压缩失败（已记录 requested-unconfirmed，链不阻断）',
      // 早期版本 / 0.6.35 Ring4：压缩计数口径（根会话成功 N / 子会话待 lead 代压缩 M）。
      'compression.summary': '压缩：{line}',
      // 早期版本 R4：里程碑占比门跳过只读显示（board 快照 compression.milestoneSkip）。
      'compression.milestoneSkip': '里程碑压缩 {at}：{line}',
      // F11/R4：CONTEXT BREAKDOWN 只读显示（board 快照 compression.breakdown；
      // 旧服务端无该字段/不可得 ⇒ 不渲染/如实「不可得」，⛔ 不伪造 0）。
      'compression.breakdown.tokens': '上下文分布：工具 {tool}（{toolPct}%）· 文本 {text}（{textPct}%）· 摘要 {summaries}（{summariesPct}%）｜合计 {total} tok（{method}）',
      'compression.breakdown.methodEstimated': 'chars/4 估算',
      'compression.breakdown.methodMeasured': '宿主 tokenMeter',
      'compression.breakdown.tokensUnavailable': '上下文分布：不可得（{reason}）',
      'compression.breakdown.blocks': '压缩块 {count}：{items}',
      'compression.breakdown.blocksState': '压缩块 {count}（state 锚点，无日志块号）',
      'compression.breakdown.blocksUnavailable': '压缩块账本：不可得（{reason}）',
      'compression.breakdown.decision': '最近压缩决策 {at}：{line}',
      // dev98 T2：多会话归属（面板上下文分布/决策行的会话短号；旧服务端缺字段 ⇒ 不渲染/不拼）。
      'compression.breakdown.session': '上下文分布会话：{session}',
      'compression.breakdown.decisionSession': '会话 {session}',
      'compression.breakdown.decisionSessionUnknown': '历史/未知会话',
      'attention.nothing': '当前无需你处理',
      // O5-R2（用户裁定 Q1/D3）：回收站下线 ⇒ 子代理区四数口径（在册/活跃/待命/已删除）；分母=DSH 子代理目录总数。
      'agents.stats': '子代理：在册 {onDuty} · 活跃 {active} · 待命 {standby} · 已删除 {purged}',
      // 旧服务端（无 agentsPanel）回退分支——purged 缺失 ⇒ 占位「—/不可用」，⛔ 不把未知当 0 伪造。
      'agents.statsLegacy': '子代理：在册 {onDuty} · 活跃 {active} · 待命 {standby} · 已删除 —（旧服务端不可用）',
      'agents.partial': '（DSH 目录读取不完整 partial：以上为已读部分，不伪造完整）',
      'agents.unavailable': '子代理：不可用（{reason}；⛔ 不伪造数字）',
      'agents.note': '口径=DSH 子代理目录总数；在册+已删除=目录总数；活跃=当前在用（执行中的执行单元+运行中/暂停任务链的总管/执行者）；已删除=purge 不可恢复（manifest 可查）',
      'attention.wakeBlocked': '注入阻塞（需介入）',
      // 早期版本 / 0.6.31 Ring2 ⑬/⑭：watchdog 告警 + 分层升级（只来自本工作区快照）。
      'attention.watchdog': 'watchdog 告警',
      'attention.escalation': '升级未处置（需裁定）',
      'needsYou.watchdog.recommend': '按告警建议查证并处置（重启后自动巡检；工作区隔离）',
      'needsYou.watchdog.action': '看板/会话处置',
      'needsYou.escalation.recommend': '确认该执行单元是否继续：继续 ⇒ 通知秘书重派/让总管恢复；停止 ⇒ 看板 stop',
      'needsYou.escalation.action': '给出继续/停止决定',
      'attention.wakeBlockedDetail': '冷唤醒失败，待补投',
      'board.loading': '加载中…',
      'board.error.title': '加载失败',
      'board.error.hint': '看板后端（HTTP）可能尚未就绪；页面会自动重试，也可点“刷新”。',
      'board.error.detail': '详情',
      'board.empty': '暂无数据',
      'attention.title': '哪里需要人',
      'attention.hint': '待决策、失败/中断、暂停的链、安装审批门、档案待批准',
      // 早期版本：M8 档案漂移不再在面板显示（只注入提示词给秘书/总管看）。

      'attention.none': '现在没有需要你处理的事。',
      'attention.needsYou': '等你决定',
      'attention.failed': '失败/中断',
      'attention.pausedChain': '链已暂停',
      // 2026-12-02 用户看板：通告/暂停原因/链结算 info 行来源标签。
      'attention.notice': '告知',
      'attention.pendingApproval': '档案待批准',
      'attention.drift': '档案漂移',
      'tickets.title': '执行单元',
      'tickets.count': '共 {n} 个',
      // 早期环4：工单模块标题口径 =「工单（顶层 N）· 任务链（M）· 活跃任务（N+M）」。
      // R5 / G3a（概念收敛）：显示名词换对外三词（执行单元/任务链；⛔ 计数与插值参数逐字不变：
      // n=顶层执行单元、chains=非终态链、active=activeTasks；只是把「执行单元」排在「任务链」后以便 N+M 可读）。
      // 顶层执行单元已取消（2026-12-02）：n 恒为 0，标题不再出现该段（本键仅回退/旧锚保留）。
      'tickets.countTasks': '任务链（{chains}）· 活跃任务（{active}）',
      // 早期环6：标题明细「运行 X · 暂停 Y · 待你 Z」（数据源 counts.activeTasks.byStatus；
      // 旧服务端缺 ⇒ 不拼这段，回退旧标题，⛔ 不伪造 0）。
      'tickets.countTasksDetail': '运行 {running} · 暂停 {paused} · 待你 {needsYou}',
      // 顶层执行单元已取消（2026-12-02 用户明话「其余，尤其面板可以删了」）：顶层执行单元区整区删除，
      // 原 `tickets.titleTopLevel` / `countTopLevel` / `countFallback` / `emptyTopLevel` 四键同步删除
      // （防复活由 m173 反向断言守护）。
      // 列表被快照行上限截断时如实标注（shown=列表实列行数、total=标题口径全量；⛔ 不为了让两者相等改动传参）。
      'tickets.truncatedHint': '列表仅显示最近 {shown}/{total} 个（面板快照上限）',
      // 早期版本 chainA-r2 / A2：
      // 工单触发态文案（**只是本地化**：相位派生单一来源＝host status-normalize 的触发态投影；
      // client 只渲染 board 行 `ticket.trigger`，⛔ 不按 status 二次派生）。
      'tickets.trigger.triggered': '已触发',
      'tickets.trigger.queued': '已触发·排队中',
      'tickets.trigger.inProgress': '进行中',
  // 早期环1 B：父单交付统计口径（已交付不含链父单；父单只在此单列显示）。
  // R5 / G3a：显示名词换对外三词（父单/排链工单 ⇒ 任务链入口）；⛔ 键名/插值/计数语义不变。
  // R6 / G3b：S-R5-1 称呼定稿＝「任务链入口」（与 `chains.parents` 同一名词；单一来源 display-terms#buildChainEntryNaming）。
  'tickets.delivery': '已交付 {delivered} · 已交接/已转化的任务链入口 {convertedParents}（不计入已交付）',
      'tickets.showAll': '显示全部（{n}）',
      'tickets.showLess': '收起',
      'tickets.empty': '还没有执行单元。在会话里说一件事，调度员会建链。',
      'tickets.hiddenDone': '已完成/终态执行单元已隐藏（可点“显示已完成”展开）。',
      'tickets.title.col': '执行单元 / 标题',
      'tickets.status.col': '状态',
      'tickets.filter.label': '按状态看',
      'tickets.filter.all': '全部',
      'tickets.filter.none': '该状态下没有执行单元。',
      'tickets.route.col': '路由',
      'tickets.elapsed.col': '耗时',
      'tickets.updated.col': '最近更新',
      'chains.title': '任务链',
      'chains.count': '共 {n} 条',
      // S-233237b7e4 / P2-R1：任务链区标题接 host `tasks`（n=总链数、open=非终态链数、units=链内执行单元数，
      // 同 host 单源：`chains` + `folded.executionUnits`）；旧宿主快照无 `tasks` ⇒ 逐字回退上一行 `chains.count`
      // （本键新增，不改既有键语义；`units` 缺失 ⇒ 本键不用，回退 `chains.count`）。
      'chains.countHost': '共 {n} 个任务链 · 活跃 {open} · 执行单元 {units}',
      'chains.empty': '还没有任务链。',
      'chains.hiddenDone': '已完成/终态任务链已隐藏（可点“显示已完成”展开）。',
      'chains.progress': '进度 {cursor}/{total}',
      // 早期版本设置表单不再渲染；settings.* 键保留（后端 API/旧 locale 兼容，UI 不引用）。
      'settings.title': '设置',
      'settings.hint': '保存后生效；以下规则由插件读取，不改代码。',
      'settings.maxConcurrent': '最大并发执行者',
      'settings.maxConcurrentHint': '同时运行的执行者会话数；上限跟随 DSH 设置 → 子智能体（maxActiveSubagents）。',
      'settings.maxConcurrentFollow': '跟随 DSH「子智能体」设置（maxActiveSubagents = {n}）；改平台设置后对新会话生效。',
      'settings.save': '保存设置',
      'settings.saving': '保存中…',
      'settings.reset': '撤销修改',
      'settings.saved': '已保存',
      'settings.dirty': '有未保存的修改',
      'settings.restarting': '已保存（后端提示可能需要重启生效）',
      'settings.revisionHint': '版本 {revision}',
      'settings.error': '保存失败',
      'action.retry': '重试',
      'action.stop': '停止',
      // 早期版本 C10 ⑳：看板 dismiss 单条 watchdog 告警（TTL 24h 内不再重复）。
      'action.dismiss': '忽略',
      // 2026-12-02 用户看板：通告 info 行「知道了」清除（notice.clear）。
      'action.known': '知道了',
      'action.resume': '继续',
      'action.pause': '暂停链',
      'action.stopChain': '停止链',
      'action.approve': '批准',
      'action.reject': '拒绝',
      'action.acceptDrift': '接受漂移',
      'action.confirm.stop': '确定要停止这个执行单元吗？执行者会话会被终止。',
      'action.confirm.stopChain': '确定要停止这条任务链吗？',
      'action.confirm.reject': '确定拒绝这条档案修改申请吗？',
      'action.failed': '操作失败',
      'action.ok': '操作成功',
      'status.paused': '已暂停',
      // 早期环3：统一暂停看板文案
      // （票行 paused 显示「已暂停」；在飞执行者等冻结 ⇒「暂停中」）。
      'board.row.paused': '已暂停',
      'status.pausing': '暂停中（等当前步完成）',
      // 早期环2：needs_you reason 文案（统一六态；旧 failed/interrupted/blocked_memory 读时归一化）。
      'needsYou.reason.failed': '执行失败',
      'needsYou.reason.interrupted': '中断（可重试）',
      'needsYou.reason.memory-blocked': '档案阻塞（修复后重试）',
      'needsYou.reason.unknown': '状态无法判定',
      'needsYou.reason.review-pending': '待总管审阅',
      'needsYou.reason.worker-lost': '执行者会话丢失',
      // 早期版本 / F9-D R1：settle 无报告（即时判定；与 state-catalog 文案同值）。
      'needsYou.reason.worker-no-report': '执行者结束但无有效报告',
      'needsYou.reason.user-question': '等你回答',
      'chain.queued': '排队中',
      'chain.needs_you': '待处理',
      'chain.pause.install-gate': '等安装批准',
      'chain.pause.hold-next-ring': '待秘书放行',
      'chain.pause.review-pending': '待总管审阅',
      'chain.pause.user': '用户暂停',      'status.queued': '排队中',
      'status.running': '进行中',
      'status.needs_you': '等你决定',
      // 早期版本：needs_you + review.pending 是"待总管审阅"，不是需要你。
      'status.reviewPending': '待总管审阅',
      'status.done': '已完成',
      'status.failed': '失败',
      'status.stopped': '已停止',
      // 早期版本 / F9-C R2：废弃（终态，需求取消；⛔ 失败/完成）可见文案（新服务端由快照 uiLabels 覆盖）。
      'status.abandoned': '已废弃',
      'status.interrupted': '中断',
      'status.blocked_memory': '阻塞(档案)',
      'route.self': '主会话自办',
      'route.executor': '执行者',
      'chain.running': '进行中',
      'chain.paused': '已暂停',
      'chain.done': '已完成',
      'chain.stopped': '已停止',
      'chain.abandoned': '已废弃',
      'time.justNow': '刚刚',
      'empty.backend': '后端还没有 /superagent/api/board 响应：按钮动作与列表会在后端就绪后出现。',
      // 早期版本：项目公告链接 / User 备注收件箱 / 链可展开 / 运行中会话。
      'announcement.title': '项目公告',
      'announcement.missing': '未配置项目公告',
      'announcement.missingHint': '创建 {path} 后刷新看板即可查看并注入（可在 settings.workspaceAnnouncementPath 覆盖路径）。',
      'announcement.meta': '{path} · {bytes} 字节 · 更新 {updatedAt}',
      'announcement.stale': '刷新失败：显示上次成功内容（可能已过期）。',
      'announcement.openFailed': '公告加载失败：{code}',
      'announcement.copyPath': '复制路径',
      'announcement.copied': '已复制公告路径：{path}',
      'announcement.close': '收起',
      'notes.title': '给秘书留言',
      // 2026-12-02 用户口径：留言固定投奔本会话（去掉目标会话下拉）⇒ `notes.hint` 与
      // `notes.target.general/session/hint` 三键随下拉一并删除（避免死键双源）；保留「本会话」标签与已读归属。
      'notes.pending': '待读 {n} 条',
      'notes.placeholder': '给秘书的备注（单条 ≤4KB，待读最多 20 条）',
      'notes.submit': '保存留言',
      'notes.saved': '已保存，秘书下次激活时读取',
      'notes.empty': '还没有留言。',
      'notes.tooLong': '留言太长（单条 ≤4KB）',
      'notes.recent': '最近已读：{text}',
      'notes.target.thisSession': '本会话（{session}）',
      'notes.attribution.target': '→ 会话 {session}',
      'notes.attribution.none': '未指定/通用',
      // 2026-12-02 用户看板：面板不再独立渲染「通告」区（数据源保留；文案键删除）。
      'chains.expand': '▸ 展开',
      'chains.collapse': '▾ 收起',
      // 早期版本 / F9-C R2：「已废弃」折叠区标题/展开文案（新服务端由快照 uiLabels 覆盖；默认收起）。
      'abandoned.expand': '▸ 已废弃（{n}）',
      'abandoned.collapse': '▾ 已废弃（{n}）',
      'chains.pausedReason': '暂停原因：{reason}',
      // 早期环4 attempt2：暂停审核只读区文案
      // （待审/已拒/超时/不可用可读；无记录整段隐藏；⛔ 只读、无 action）。
      'pauseAudit.title': '暂停审核',
      'pauseAudit.counts': '待审 {pending} · 已拒 {rejected} · 超时 {timeout}',
      'pauseAudit.state.pending': '审核中（只冻结新派发）',
      'pauseAudit.state.applied': '已批准·已暂停',
      'pauseAudit.state.rejected': '已驳回·未暂停',
      'pauseAudit.state.timeout': '超时·未暂停',
      'pauseAudit.state.unavailable': '审核不可用·未暂停',
      'pauseAudit.state.cancelled': '已取消',
      'pauseAudit.state.other': '状态：{state}',
      'pauseAudit.scope.chain': '任务链',
      'pauseAudit.scope.ticket': '执行单元',
      'pauseAudit.scope.workspace': '工作区',
      'pauseAudit.reason': '理由',
      'pauseAudit.decisionReason': '裁决',
      'chains.round': '执行单元 {index}/{total}',
      'chains.round.status': '状态',
      'chains.round.ticket': '执行单元',
      'chains.round.worker': '执行者',
      'chains.round.timing': '耗时',
      'chains.round.delivery': '交付摘要',
      'chains.round.gate': '安装门',
      'chains.progress.planned': '已做 {done} / 共有 {total} 个执行单元 · 剩余 {remaining}',
      // R5 / G3a（概念收敛 · 任务链父单折叠）：链卡片展开区新增只读「任务链入口」段（数据源=board 链行
      // `parent`；旧服务端无该字段 ⇒ 整段不渲染，回退逐字不变）。父单**不单列为任务**，只在本段可查（历史留痕）。
      // R6 / G3b：S-R5-1 称呼定稿＝「任务链入口」（「链入口」降为同段简称；⛔ 不引入第二个名词）。
      // 说明行文案单一来源 = host/display-terms.js#buildClientChainParentLabels（测试断言逐字一致）。
      'chains.parents': '任务链入口（折叠）',
      'chains.parent.note': '任务链入口（父单已折叠进本链，不单列为任务）',
      'chains.parent.ticket': '票号',
      'chains.parent.status': '状态',
      'chains.parent.history': '历史仍可查（显示已完成）',
      // R5 / G3a：展开区无执行单元计划时的小字（原「（无计划环明细）」换对外三词）。
      'chains.units.empty': '（暂无执行单元计划）',
      'chains.gate.pending': '待批安装',
      'chains.gate.approved': '安装已批',
      'running.title': '运行中会话',
      'running.worker': '执行者 {ticket}',
      'running.manager': '总管 {ticket}',
      'running.preparing': '总管准备中 {ticket}',
      'running.elapsed': '已 {elapsed}',
      'running.open': '跳转',
      // 早期版本 / 0.6.40 环2：独立「授权范围」面板区（只读投影；
      // 数据来自 board 快照顶层 `scopes`；i18n zh/en 必须齐全、渲染不落 key）。
      'scopes.title': '授权范围',
      'scopes.count': '{scopes} 个 scope · {done}/{items} 项已勾销',
      'scopes.closureReadyCount': '{n} 个可收口',
      'scopes.readings': '读数：running 物化票 {running} · 并发槽 {slot} · 暂停 {paused} · 静默 {silent}',
      // 早期版本 A2 [E6-4]：每会话「已用/上限」+ 全局 running/平台容量（缺失 ⇒ 渲染「—」，不伪造）。
      'scopes.concurrency': '并发读数：每会话已用 {used}/{limit} · 全局 {total}/{capacity}',
      'scopes.yes': '是',
      'scopes.no': '否',
      'scopes.archived': '已归档',
      'scopes.lead': '负责会话：{session}',
          'scopes.closureReady': '可收口',
      // 早期版本 R4：done 但缺证据的 item 只读告警（不阻断收口；面板只读渲染）。
      'scopes.evidenceMissing': '已完成但缺证据：{keys}（只读告警，不影响收口）',
      // 早期版本b / 0.6.41 环2：旧按状态分组 i18n 删除
      // （面板改扁平列表，不再渲染分组标题）；状态词映射为中性显示词（blocked ⇒ 待依赖，渲染不出现 blocked）。
      'scopes.state.planned': '待排',
      'scopes.state.blocked': '待依赖',
      'scopes.state.ready': '可放行',
      'scopes.state.running': '进行中',
      'scopes.state.done': '已完成',
      'scopes.state.failed': '失败',
      'scopes.state.deferred': '延后',
      'scopes.state.needsUser': '需你处理',
      // 早期版本 / F9-C R2：scope item 显式废弃 badge（v2 持久 state=abandoned；新服务端由快照 uiLabels 覆盖）。
      'scopes.state.abandoned': '已废弃',
      'scopes.state.source-done': '已完成',
      // 早期环 V [Q14 ③]：软删（excluded）项状态词（面板灰显；账本保留；30 天保留期后真删）。
      'scopes.state.excluded': '已排除（保留30天）',
          'scopes.state.unknown': '—',
      'scopes.needsReviewHint': '{n} 项 needsReview（含糊行不猜）：解除路径 = 源文档依赖列改 gate:<name> → scope_sync → scope_update 标 done+evidence',
      'scopes.closure.checked': '收口门已检（{by} · {at} · 未勾销 {n} 项 · 签名 {signature}）',
      'scopes.closure.none': '收口门尚未检查（scope 静默后自动检查）',
      'scopes.closure.injected': '未勾销清单已注入秘书（{session}）',
      'scopes.closure.injectFailed': '未勾销清单注入失败（{code}）——已如实落账，下一轮重试',
      'scopes.closure.prompt': '可收口：全部项已勾销（记 closure，不注入噪音）',
      // C4 / 2026-12-01（scope 三件套）：摘要 / 验收契约 / 交付物 / Q12 收口裁决只读显示。
      'scopes.acceptance': '验收契约：{text}',
      'scopes.acceptanceFrozen': '验收契约（执行前已冻结）：{text}',
      'scopes.acceptance.field.deliverableTypes': '交付物',
      'scopes.acceptance.field.evidenceTypes': '证据',
      'scopes.acceptance.field.reviewChecklist': '审阅清单',
      'scopes.acceptance.field.verification': '验证方式',
      'scopes.acceptance.field.deliveryFormat': '交付格式',
      'scopes.deliverable': '交付物：{text}',
      'scopes.reviewLabel': 'Q12 收口裁决',
      'scopes.review': '{verdict}｜claims {ok}/{total} 已核｜未实现 {unimplemented}｜偏差 {deviations}｜风险 {risks}',
      'scopes.reviewReason': '理由：{reason}',
      'scopes.verdict.pass': '通过（pass）',
      'scopes.verdict.conditional': '有条件通过（conditional）',
      'scopes.verdict.fail': '不通过（fail）',
      // 早期版本-F16：
      // 面板「上下文划分」栏 UI 已删（zh/en i18n + 面板组件 + Board 渲染接线）；host context-attribution
      // 机制/API/账本/工具与 client 投影函数 contextAttributionViewOf 按 lead 明示保留（内部诊断用）。
    }

    const en = {
      'tab.title': 'fw supreagent',
      'guide.title': 'Open the fw supreagent board',
      'guide.description': 'authorization scope / task chain / execution unit',
      'board.title': 'fw supreagent',
      'board.badge.live': 'live',
      'board.badge.offline': 'backend offline',
      'board.badge.attention': '{n} need you',
      'board.refresh': 'Refresh',
      'board.refreshing': 'Refreshing…',
      // 早期版本 R6：日报功能整体下线（面板 i18n 删除）。
      'board.showDone': 'Show completed',
      'board.hideDone': 'Hide completed',
      'board.showDoneTickets': 'Show completed execution units',
      'board.hideDoneTickets': 'Hide completed execution units',
      'board.showDoneChains': 'Show completed chains',
      'board.hideDoneChains': 'Hide completed chains',
      'needsYou.title': "What needs you",
      'needsYou.count': '{n} items',
      'needsYou.more': '{n} items, showing first {shown}',
      'needsYou.expand': 'Expand all',
      'needsYou.collapse': 'Collapse',
      // 早期版本 Ring3 C2：panel.tidy（stale/done/scheduled moved out of the view; ledger untouched）.
      'needsYou.tidy': 'Tidy',
      'needsYou.tidyHint': 'Move stale/done/scheduled rows out (ledger untouched)',
      'needsYou.tidyDone': 'Tidied: {n} hidden (data retained)',
      'needsYou.tidyNone': 'Nothing to tidy (idempotent)',
      'needsYou.clearNotices': 'Clear notices',
      'needsYou.clearNoticesHint': 'Clear all info/notice rows (notices.json only; ledger & decisions untouched)',
      'needsYou.clearNoticesDone': 'Cleared {n} notice rows',
      'needsYou.col.index': '#',
      'needsYou.col.item': 'Pending',
      'needsYou.col.recommend': 'My recommendation',
      'needsYou.col.action': 'Required action',
      // 2026-12-02 用户看板 D2 三类（info=notice / decision=pending decision / action=pending action）。
      'needsYou.kind.info': 'Notice',
      'needsYou.kind.decision': 'Decision',
      'needsYou.kind.action': 'Action',
      'needsYou.info.time': 'Written at {time}',
      'needsYou.info.action': 'No action needed; click "Got it" to clear',
      'needsYou.installGate': 'Install approval gate',
      'needsYou.installGate.recommend': 'Reinstall (approve + resume chain after restart)',
      'needsYou.installGate.action': 'Reply approve; secretary runs the gate',
      'needsYou.installGate.detail': 'version {version} · package {packagePath} · sha16 {sha16} · rollback {rollback} · impact {impact} · restart {restart}',
      'needsYou.needsYou.recommend': 'Pick an option for the question',
      'needsYou.needsYou.action': 'Answer / decide in conversation',
      'needsYou.failed.recommend': 'Review evidence then retry (or stop)',
      'needsYou.failed.action': 'retry / stop',
      'needsYou.pausedChain.recommend': 'Resume chain (chain_start)',
      'needsYou.pausedChain.action': 'Resume / stop chain',
      'needsYou.pendingApproval.recommend': 'Review then approve',
      'needsYou.pendingApproval.action': 'approve / reject',
      'needsYou.wakeBlocked.recommend': 'Check target session and redeliver',
      'needsYou.wakeBlocked.action': 'Intervene and retry',
      // G4-R2b：host 聚合行 source ⇒ 文案（zh/en 成对；⛔ 不新增动作）。
      'needsYou.awaitingReview.recommend': 'Read the executor report and evidence, then approve / reject',
      'needsYou.awaitingReview.action': 'Awaiting manager review (no action from you; evidence viewable)',
      'needsYou.installGate.detailPlain': 'Reinstall pending approval (version/package/sha/rollback/impact: see chain card and tool output)',
      'needsYou.holdNextRing.detail': 'Held after manager approval: waiting for the secretary to release the next execution unit',
      'needsYou.rotateHold.detail': 'Released automatically after the secretary registers a new manager (per-chain rotation)',
      'needsYou.secretaryHold.detail': 'Secretary hold: continues after release',
      'attention.holdNextRing': 'Task chain hold (awaiting release)',
      'attention.rotateHold': 'Rotation hold (awaiting manager)',
      'attention.secretaryHold': 'Secretary hold',
      // 早期版本 R2 [H3]：A/C/D/E pinned required groups + missing marker + E group path pointers only.
      'referenceDocs.title': 'Project reference docs',
      'referenceDocs.none': 'No reference docs found (pinned A/C/D/E groups / README / plan / docs / archive).',
      'referenceDocs.open': 'Open',
      'referenceDocs.copy': 'Copy path',
      'referenceDocs.copied': 'Path copied: {path}',
      // 早期版本 R2 D1: preview failures are visible (with copied/manual copy fallback); never claim "copied" when it failed.
      'referenceDocs.previewFailedCopied': 'Cannot preview "{path}" ({detail}); the path was copied.',
      'referenceDocs.previewFailed': 'Cannot preview "{path}" ({detail}); copy the path manually.',
      'referenceDocs.copyFailed': 'Copy failed; copy the path manually: {path}',
      // 早期版本 A1 / E7: "Open" defaults to the **system default program**; preview mode = in-panel read-only preview.
      // 早期版本 T7: no success toast/notice at all (user 早期 "just delete them"); failures stay visible.
      'referenceDocs.openFailed': 'Cannot open "{path}" ({detail}); copy the path manually.',
      'referenceDocs.openFailedCopied': 'Cannot open "{path}" ({detail}); the path was copied.',
      'referenceDocs.previewTitle': 'Panel preview: {path}',
      'referenceDocs.previewClose': 'Close preview',
      'referenceDocs.previewTruncated': 'Content exceeds 200000 characters and was truncated (open it with the system default program for the full file).',
      'referenceDocs.previewUnsupported': 'This file type ({detail}) cannot be previewed in the panel; use the system default program or copy the path.',
      'referenceDocs.previewLoadFailed': 'Panel preview failed to load ({detail}); use the system default program or copy the path.',
      // [per acceptance criterion: degrade visibly when the platform has no system opener]
      'referenceDocs.degradedToBrowserTab': 'System default program unavailable ({detail}); degraded to read-only preview: {path}',
      'referenceDocs.missing': 'missing',
      'referenceDocs.pointer': 'path pointer only (content not read)',
      'referenceDocs.pinnedNote': 'Pinned required reading: A→C→D→E; missing items are shown as "missing" (never fabricated)',
      // 早期版本 R2 [H4]: bottom readonly "Settings" collapsible section (collapsed by default; rows come from board snapshot settingsReadonly derived from the R1 schema).
      'readonlySettings.expand': 'Settings (read-only · expand {n} items)',
      'readonlySettings.collapse': 'Settings (read-only · collapse)',
      'readonlySettings.hint': 'This section is read-only; to change a setting, tell the session (secretary) in conversation — the session applies it per the documented rules and echoes the result.',
      'readonlySettings.unavailable': 'Settings snapshot unavailable (older server or read failure) — values are not fabricated; ask the secretary in conversation instead.',
      'readonlySettings.change': 'How to change: conversation',
      'readonlySettings.highRisk': 'high risk',
      'readonlySettings.userOnly': 'requires explicit user instruction',
      'readonlySettings.current': 'current: {value}',
      'readonlySettings.default': 'default: {value}',
      'readonlySettings.range': 'range: {value}',
      'readonlySettings.impact': 'impact: {value}',
      // 早期版本 / 0.6.30：real session token usage (5 items + workspace total line).
      'cost.totalUsage': 'Total token usage {tokens} tok',
      'cost.cacheHit': 'cache hit {percent}%',
      'cost.uncachedInput': 'uncached input {tokens} tok',
      'cost.cacheRead': 'cache read {tokens} tok',
      'cost.output': 'output {tokens} tok',
      'cost.workspaceTotal': 'Workspace total: {tokens} tok ({sessions} sessions)',
      'cost.total': 'Total tokens: {tokens}',
      'cost.unavailable': 'Total tokens: unavailable ({reason})',
      'cost.note': '(session usage from DSH internal storage/host APIs, version-guarded; unavailable is reported honestly, never estimated)',
      'board.updatedAt': 'Updated {time}',
      'board.never': 'not loaded yet',
      // 早期版本 R2 [判据③]：client build marker shown in the panel toolbar.
      'board.clientBuild': 'client build {build}',
      'board.binding': 'Bound: {workspace} · {session}',
      'board.binding.none': 'Not bound to a session workspace',
      'board.unbound.title': 'Not bound to a session workspace',
      'board.unbound.hint': 'This board only follows the currently mounted session workspace (no global fallback). Open the board from a session in that workspace.',
      'board.activity.running': 'running',
      'board.activity.idle': 'idle',
      'board.activity.chain': 'chain {id} · execution unit {step}',
      'board.activity.worker': 'worker {ticket} running {elapsed}',
      'board.activity.lastEvent': 'last activity {ago} ago',
      'board.activity.noActivity': 'no activity yet',
      'board.activity.managerPreparing': 'manager preparing ({ticket}) · {elapsed}',
      'board.activity.executorTicket': 'executor {ticket} working · {elapsed}',
      'board.row.running': 'running {elapsed}',
      'board.row.executorLabel': 'executor',
      'board.row.managerLabel': 'manager',
      'board.row.managerPreparing': 'manager preparing',
      'board.row.awaitingReview': 'awaiting manager review',
      'board.row.needsYou': 'needs you',
      'board.row.queued': 'queued',
      'board.row.chainStep': 'execution unit {index}/{total}',
      'board.row.chainPaused': 'paused',
      // 早期环3：unified pause labels
      'board.row.paused': 'paused',
      'status.pausing': 'pausing (waiting for current step)',
      'board.row.ticketPaused': 'paused',
      'board.row.chainQueued': 'queued',
      'board.row.chainNeedsYou': 'needs you',
      'board.row.workerElapsed': 'executor {ticket} running {elapsed}',
      'board.session.jumpTitle': 'Open session {id}',
      'board.session.jumped': 'Opened session {id}',
      'board.session.copied': 'Session id copied: {id} (jump unavailable; paste into sidebar/search to open)',
      'board.session.copyHint': 'Jump unavailable; session id: {id}',
      'board.session.jumpFailedCopied': 'Jump failed ({code}{detail}); session id copied: {id}',
      'board.session.jumpFailed': 'Jump failed ({code}{detail}); session id: {id} (copy it into sidebar/search to open)',
      'board.badge.processing': '{n} processing',
      'attention.awaitingReview': 'awaiting manager review',
      'attention.executorSelfFix': 'executor self-fixing',
      'attention.managerHandling': 'manager handling',
      'attention.chainManagerHandling': 'chain paused · manager handling',
      'attention.processing.title': '{n} processing',
      'attention.processing.hint': 'pipeline-internal wait; no action needed from you',
      'status.waitingReview': 'waiting for manager review',
      'status.waitingExecutorFix': 'waiting for executor fix',
      'status.waitingManager': 'waiting for manager handling',
      'status.waitingNextRing': 'waiting for next execution unit',
      'status.compressionFailed': 'compaction failed (recorded requested-unconfirmed; chain not blocked)',
      // 早期版本 / 0.6.35 Ring4：压缩计数口径（root success N / subagent pending lead delegation M）。
      'compression.summary': 'compaction: {line}',
      // 早期版本 R4：里程碑占比门跳过只读显示（board snapshot compression.milestoneSkip）。
      'compression.milestoneSkip': 'milestone compaction {at}: {line}',
      // F11/R4：CONTEXT BREAKDOWN read-only display (board snapshot
      // compression.breakdown; legacy server without the field / unavailable ⇒ not rendered, never faked as 0).
      'compression.breakdown.tokens': 'context breakdown: tool {tool} ({toolPct}%) · text {text} ({textPct}%) · summaries {summaries} ({summariesPct}%) | total {total} tok ({method})',
      'compression.breakdown.methodEstimated': 'chars/4 estimate',
      'compression.breakdown.methodMeasured': 'host tokenMeter',
      'compression.breakdown.tokensUnavailable': 'context breakdown: unavailable ({reason})',
      'compression.breakdown.blocks': 'compaction blocks {count}: {items}',
      'compression.breakdown.blocksState': 'compaction blocks {count} (state anchors; no log block ordinal)',
      'compression.breakdown.blocksUnavailable': 'compaction block ledger: unavailable ({reason})',
      'compression.breakdown.decision': 'last compaction decision {at}: {line}',
      // dev98 T2: multi-session attribution (session short id in breakdown / decision row; legacy server without field ⇒ not rendered).
      'compression.breakdown.session': 'context breakdown session: {session}',
      'compression.breakdown.decisionSession': 'session {session}',
      'compression.breakdown.decisionSessionUnknown': 'historic/unknown session',
      'attention.nothing': 'nothing needs you right now',
      // 早期版本 ring5: on-duty = active + standby (unarchived); archived listed separately (kept in DSH history, cannot be deleted).
      // O5-R2 (user verdict Q1/D3): trash bin removed => four-count agents line (on duty/active/standby/deleted).
      'agents.stats': 'subagents: on duty {onDuty} · active {active} · standby {standby} · deleted {purged}',
      'agents.statsLegacy': 'subagents: on duty {onDuty} · active {active} · standby {standby} · deleted — (legacy server: unavailable)',
      'agents.partial': '(DSH catalog read incomplete (partial): numbers are a lower bound; not faked as complete)',
      'agents.unavailable': 'subagents: unavailable ({reason}; numbers not fabricated)',
      'agents.note': 'denominator = DSH subagent catalog total; on duty + deleted = catalog total; active = currently in use (executing tickets + managers/executors of running/paused chains); deleted = purged (irrecoverable, manifest auditable)',
      'attention.wakeBlocked': 'injection blocked (needs help)',
      // 早期版本 / 0.6.31 Ring2 ⑬/⑭：watchdog alerts + layered escalations（本工作区快照 only）。
      'attention.watchdog': 'watchdog alert',
      'attention.escalation': 'escalation unhandled (needs decision)',
      'needsYou.watchdog.recommend': 'Verify and handle per the alert suggestion (auto-scan after restart; workspace-isolated)',
      'needsYou.watchdog.action': 'Handle via board/session',
      'needsYou.escalation.recommend': 'Decide whether to continue: continue ⇒ ask the secretary to re-dispatch / resume the manager; stop ⇒ stop on the board',
      'needsYou.escalation.action': 'Decide continue/stop',
      'attention.wakeBlockedDetail': 'cold wake failed; pending re-delivery',
      'board.loading': 'Loading…',
      'board.error.title': 'Load failed',
      'board.error.hint': 'The board HTTP backend may not be ready yet; the page retries automatically, or press Refresh.',
      'board.error.detail': 'Details',
      'board.empty': 'No data',
      'attention.title': 'What needs a person',
      'attention.hint': 'Decisions, failures/interruptions, paused chains, install approval gate, pending approvals',
      'attention.none': 'Nothing needs you right now.',
      'attention.needsYou': 'Waiting for you',
      'attention.failed': 'Failed/interrupted',
      'attention.pausedChain': 'Chain paused',
      // 2026-12-02 用户看板：通告/暂停原因/链结算 info 行来源标签（English mirror）。
      'attention.notice': 'Notice',
      'attention.pendingApproval': 'Memory approval',
      'attention.drift': 'Memory drift',
      'tickets.title': 'Execution units',
      'tickets.count': '{n} total',
      // 早期环4：工单模块标题口径（见 zh 注释）。
      // 顶层执行单元已取消（2026-12-02）：n 恒为 0，标题不再出现该段（本键仅回退/旧锚保留）。
      'tickets.countTasks': 'task chains ({chains}) · active tasks ({active})',
      // 早期环6：标题明细（旧服务端缺 byStatus ⇒ 不拼接，保持旧文案）。
      'tickets.countTasksDetail': 'running {running} · paused {paused} · needs you {needsYou}',
      // 顶层执行单元已取消（2026-12-02）：顶层执行单元区整区删除（English mirror 四键同步删除）。
      // 列表被快照行上限截断时如实标注（shown/total 口径同 zh；⛔ 不为对齐改传参）。
      'tickets.truncatedHint': 'list shows latest {shown}/{total} (snapshot cap)',
      // 早期版本 chainA-r2 / A2：trigger display copy (English mirror).
      'tickets.trigger.triggered': 'triggered',
      'tickets.trigger.queued': 'triggered · queued',
      'tickets.trigger.inProgress': 'in progress',
  // 早期环1 B：父单交付统计口径（English mirror）。
  // R6 / G3b：S-R5-1 称呼定稿＝「task chain entry」（与 `chains.parents` 同一名词）。
  'tickets.delivery': 'delivered {delivered} · converted task chain entries {convertedParents} (not counted as delivered)',
      'tickets.showAll': 'Show all ({n})',
      'tickets.showLess': 'Show less',
      'tickets.empty': 'No execution units yet. Say something in a session and the dispatcher creates a chain.',
      'tickets.hiddenDone': 'Completed/terminal execution units are hidden (toggle “Show completed” to expand).',
      'tickets.title.col': 'Execution unit / title',
      'tickets.status.col': 'Status',
      'tickets.filter.label': 'Filter',
      'tickets.filter.all': 'All',
      'tickets.filter.none': 'No execution units in this status.',
      'tickets.route.col': 'Route',
      'tickets.elapsed.col': 'Elapsed',
      'tickets.updated.col': 'Updated',
      'chains.title': 'Chains',
      'chains.count': '{n} total',
      // S-233237b7e4 / P2-R1：任务链区标题（zh + en 双语同加）：旧宿主快照无 `tasks` ⇒ 回退 `chains.count`。
      'chains.countHost': 'chains {n} · active {open} · units {units}',
      'chains.empty': 'No chains yet.',
      'chains.hiddenDone': 'Completed/terminal chains are hidden (toggle “Show completed” to expand).',
      'chains.progress': 'Progress {cursor}/{total}',
      // 早期版本: the settings form is no longer rendered; keys kept for backend/legacy locale compatibility.
      'settings.title': 'Settings',
      'settings.hint': 'Saved rules take effect without code changes.',
      'settings.maxConcurrent': 'Max concurrent executors',
      'settings.maxConcurrentHint': 'Executor sessions running at once; capped by DSH settings → Subagents (maxActiveSubagents).',
      'settings.maxConcurrentFollow': 'Follows the DSH Subagents setting (maxActiveSubagents = {n}); changes apply to new sessions.',
      'settings.save': 'Save settings',
      'settings.saving': 'Saving…',
      'settings.reset': 'Discard changes',
      'settings.saved': 'Saved',
      'settings.dirty': 'Unsaved changes',
      'settings.restarting': 'Saved (the backend says a restart may apply it)',
      'settings.revisionHint': 'revision {revision}',
      'settings.error': 'Save failed',
      'action.retry': 'Retry',
      'action.stop': 'Stop',
      'action.dismiss': 'Dismiss',
      // 2026-12-02 用户看板：通告 info 行「知道了」清除（notice.clear；English mirror）。
      'action.known': 'Got it',
      'action.resume': 'Resume',
      'action.pause': 'Pause chain',
      'action.stopChain': 'Stop chain',
      'action.approve': 'Approve',
      'action.reject': 'Reject',
      'action.acceptDrift': 'Accept drift',
      'action.confirm.stop': 'Stop this ticket? Its executor session is terminated.',
      'action.confirm.stopChain': 'Stop this chain?',
      'action.confirm.reject': 'Reject this memory change request?',
      'action.failed': 'Action failed',
      'action.ok': 'Action applied',
      'status.paused': 'paused',
      'needsYou.reason.failed': 'failed',
      'needsYou.reason.interrupted': 'interrupted',
      'needsYou.reason.memory-blocked': 'blocked (memory)',
      'needsYou.reason.unknown': 'unknown',
      'needsYou.reason.review-pending': 'awaiting manager review',
      'needsYou.reason.worker-lost': 'worker session lost',
      // 早期版本 / F9-D R1: settle without a valid report (immediate detection; same value as state-catalog).
      'needsYou.reason.worker-no-report': 'worker ended without report',
      'needsYou.reason.user-question': 'awaiting your answer',
      'chain.queued': 'queued',
      'chain.needs_you': 'needs you',
      'chain.pause.install-gate': 'awaiting install approval',
      'chain.pause.hold-next-ring': 'waiting for secretary release',
      'chain.pause.review-pending': 'awaiting manager review',
      'chain.pause.user': 'paused by user',      'status.queued': 'queued',
      'status.running': 'running',
      'status.needs_you': 'needs you',
      'status.reviewPending': 'awaiting manager review',
      'status.done': 'done',
      'status.failed': 'failed',
      'status.stopped': 'stopped',
      // 早期版本 / F9-C R2: abandoned (terminal; requirement cancelled — not failure/done).
      'status.abandoned': 'abandoned',
      'status.interrupted': 'interrupted',
      'status.blocked_memory': 'blocked (memory)',
      'route.self': 'self',
      'route.executor': 'executor',
      'chain.running': 'running',
      'chain.paused': 'paused',
      'chain.done': 'done',
      'chain.stopped': 'stopped',
      'chain.abandoned': 'abandoned',
      'time.justNow': 'just now',
      'empty.backend': 'The backend has not answered /superagent/api/board yet; lists and actions appear once it is ready.',
      // 早期版本：project announcement link / user notes inbox / expandable chains / running sessions.
      'announcement.title': 'Project announcement',
      'announcement.missing': 'No project announcement configured',
      'announcement.missingHint': 'Create {path} and refresh the board to view/inject it (override via settings.workspaceAnnouncementPath).',
      'announcement.meta': '{path} · {bytes} bytes · updated {updatedAt}',
      'announcement.stale': 'Refresh failed: showing the last successful content (may be stale).',
      'announcement.openFailed': 'Failed to load announcement: {code}',
      'announcement.copyPath': 'Copy path',
      'announcement.copied': 'Announcement path copied: {path}',
      'announcement.close': 'Collapse',
      'notes.title': 'Message the secretary',
      'notes.pending': '{n} pending',
      'notes.placeholder': 'Note for the secretary (≤4KB per note, max 20 pending)',
      'notes.submit': 'Save note',
      'notes.saved': 'Saved; the secretary will read it on the next activation',
      'notes.empty': 'No notes yet.',
      'notes.tooLong': 'Note too long (≤4KB per note)',
      'notes.recent': 'Recently read: {text}',
      // 2026-12-02 用户口径：留言固定投奔本会话（去掉目标会话下拉）⇒ en 同 zh 删
      // `notes.hint` 与 `notes.target.general/session/hint` 三键；保留「本会话」标签与已读归属。
      'notes.target.thisSession': 'this session ({session})',
      'notes.attribution.target': '→ session {session}',
      'notes.attribution.none': 'unspecified/general',
      // 2026-12-02 用户看板：面板不再独立渲染「通告」区（数据源保留；文案键删除）。
      'chains.expand': '▸ expand',
      'chains.collapse': '▾ collapse',
      // 早期版本 / F9-C R2: abandoned folded-section copy (new server overrides via snapshot uiLabels; default collapsed).
      'abandoned.expand': '▸ abandoned ({n})',
      'abandoned.collapse': '▾ abandoned ({n})',
      'chains.pausedReason': 'pause reason: {reason}',
      // 早期环4 attempt2 [REVIEW 阻断3 修复]：pause-audit read-only section copy
      // (pending/rejected/timeout/unavailable; whole section hidden with no records; read-only, no action).
      'pauseAudit.title': 'Pause audit',
      'pauseAudit.counts': 'pending {pending} · rejected {rejected} · timeout {timeout}',
      'pauseAudit.state.pending': 'auditing (only freezes new dispatch)',
      'pauseAudit.state.applied': 'approved · paused',
      'pauseAudit.state.rejected': 'rejected · not paused',
      'pauseAudit.state.timeout': 'timeout · not paused',
      'pauseAudit.state.unavailable': 'audit unavailable · not paused',
      'pauseAudit.state.cancelled': 'cancelled',
      'pauseAudit.state.other': 'state: {state}',
      'pauseAudit.scope.chain': 'chain',
      'pauseAudit.scope.ticket': 'ticket',
      'pauseAudit.scope.workspace': 'workspace',
      'pauseAudit.reason': 'reason',
      'pauseAudit.decisionReason': 'decision',
      'chains.round': 'execution unit {index}/{total}',
      'chains.round.status': 'status',
      'chains.round.ticket': 'execution unit',
      'chains.round.worker': 'executor',
      'chains.round.timing': 'time',
      'chains.round.delivery': 'delivery summary',
      'chains.round.gate': 'install gate',
      'chains.progress.planned': '{done} done / {total} execution units · {remaining} left',
      // R5 / G3a：任务链入口（父单折叠）段文案（English mirror；同 zh 注释）。
      // R6 / G3b：S-R5-1 称呼定稿＝「task chain entry（折叠）」。
      'chains.parents': 'task chain entry (folded)',
      'chains.parent.note': 'the parent assignment is folded into this chain and is not listed as a task',
      'chains.parent.ticket': 'ticket',
      'chains.parent.status': 'status',
      'chains.parent.history': 'history still searchable (show completed)',
      'chains.units.empty': '(no execution units planned)',
      'chains.gate.pending': 'awaiting install approval',
      'chains.gate.approved': 'install approved',
      'running.title': 'Running sessions',
      'running.worker': 'executor {ticket}',
      'running.manager': 'manager {ticket}',
      'running.preparing': 'manager preparing {ticket}',
      'running.elapsed': '{elapsed}',
      'running.open': 'jump',
      // 早期版本 / 0.6.40 环2：authorized-scope panel (read-only projection; data = board snapshot top-level `scopes`;
      // zh/en keys must both exist and render without raw keys).
      'scopes.title': 'Authorized scopes',
      'scopes.count': '{scopes} scope(s) · {done}/{items} items closed',
      'scopes.closureReadyCount': '{n} ready to close',
      'scopes.readings': 'Readings: running materialized tickets {running} · slots {slot} · paused {paused} · silent {silent}',
      // 早期版本 A2 [E6-4]: per-session used/limit + global running/platform capacity (missing ⇒ "—", never faked).
      'scopes.concurrency': 'Concurrency: per-session {used}/{limit} · global {total}/{capacity}',
      'scopes.yes': 'yes',
      'scopes.no': 'no',
      'scopes.archived': 'archived',
      'scopes.lead': 'Lead session: {session}',
          'scopes.closureReady': 'ready to close',
      // 早期版本 R4（panel badge）: done-without-evidence read-only warning (closure not blocked).
      'scopes.evidenceMissing': 'done without evidence: {keys} (read-only warning, closure not blocked)',
      // 早期版本b / 0.6.41 环2: status-group i18n removed (flat list); state words mapped to neutral
      // display words (blocked ⇒ pending deps, so the rendered panel never shows "blocked").
      'scopes.state.planned': 'planned',
      'scopes.state.blocked': 'pending deps',
      'scopes.state.ready': 'ready',
      'scopes.state.running': 'running',
      'scopes.state.done': 'done',
      'scopes.state.failed': 'failed',
      'scopes.state.deferred': 'deferred',
      'scopes.state.needsUser': 'needs you',
      'scopes.state.abandoned': 'abandoned',
      'scopes.state.source-done': 'done',
      'scopes.state.excluded': 'excluded (kept 30d)',
          'scopes.state.unknown': '—',
      'scopes.needsReviewHint': '{n} needsReview item(s) (ambiguous rows are never guessed): resolve via source dep column → gate:<name>, then scope_sync, then scope_update with done+evidence',
      'scopes.closure.checked': 'Closure check (by {by} · {at} · {n} items left · signature {signature})',
      'scopes.closure.none': 'Closure not checked yet (runs automatically once the scope is silent)',
      'scopes.closure.injected': 'Items-left list injected to secretary ({session})',
      'scopes.closure.injectFailed': 'Items-left injection failed ({code}) — recorded honestly, retried next round',
      'scopes.closure.prompt': 'Ready to close: all items closed (closure recorded; no noise injection)',
      // C4 / 2026-12-01 (scope triad): summary / acceptance / deliverable / Q12 closure verdict (read-only).
      'scopes.acceptance': 'Acceptance: {text}',
      'scopes.acceptanceFrozen': 'Acceptance (frozen before work): {text}',
      'scopes.acceptance.field.deliverableTypes': 'deliverables',
      'scopes.acceptance.field.evidenceTypes': 'evidence',
      'scopes.acceptance.field.reviewChecklist': 'review checklist',
      'scopes.acceptance.field.verification': 'verification',
      'scopes.acceptance.field.deliveryFormat': 'format',
      'scopes.deliverable': 'Deliverable: {text}',
      'scopes.reviewLabel': 'Q12 closure verdict',
      'scopes.review': '{verdict} | claims {ok}/{total} verified | unimplemented {unimplemented} | deviations {deviations} | risks {risks}',
      'scopes.reviewReason': 'Reason: {reason}',
      'scopes.verdict.pass': 'pass',
      'scopes.verdict.conditional': 'conditional',
      'scopes.verdict.fail': 'fail',
      // 早期版本-F16: context-attribution panel UI removed (host mechanism kept).
    }

    /** 绑定后由 locale 服务翻译；未绑定回退 zh。 */
    let translate
    /**
     * 早期版本 [任务单 B]：客户端 Workspace 导航服务（`ctx.uiWorkspace.openSession(sessionId)`）。
     * 只读调研结论：DSH Web 客户端公开 `ctx.uiWorkspace.openSession(target)`（ui-workspace 包），
     * 目标可为已知 Session id 或持久直接父子 subagent 地址；同步切换主区域 Conversation。
     * 该服务缺失/调用抛错 ⇒ 降级复制 sessionId（不假装跳转）。
     */
    let workspaceNav
    const interpolate = (text, values) => text.replace(/\{(\w+)\}/g, (match, key) => (values && values[key] !== undefined ? String(values[key]) : match))
    function t(key, values) {
      let text = key
      try {
        // 早期版本 / F9-A R2：状态可见文案优先取 board 快照 `uiLabels`
        // （state-catalog 单一来源；值=既有 i18n 现值 ⇒ 视觉零变化）；快照缺字段（旧服务端）
        // ⇒ 走下方既有 i18n 路径（逐字不变）。⛔ 本函数不新增文案、不改 key。
        const mapped = uiLabelI18nKeyOf(key)
        const catalogText = mapped === undefined ? undefined : catalogLabelOf(mapped.group, mapped.key)
        if (catalogText !== undefined) {
          text = catalogText
        } else if (typeof translate === 'function') {
          const found = translate(key)
          if (typeof found === 'string' && found !== key) text = found
          else text = zh[key] ?? key
        } else {
          text = zh[key] ?? key
        }
      } catch {
        text = zh[key] ?? key
      }
      return values === undefined ? text : interpolate(text, values)
    }

    // [state-catalog-labels:start]
    /**
     * 早期版本 / F9-A R2：**状态文案单一来源读取**。
     *
     * 数据流：`host/state-catalog.js` UI_LABELS → board 快照 `uiLabels` → 本模块（浏览器模块不能 import host）
     * 按 locale 读取；快照缺字段（旧服务端）⇒ 回退既有 i18n 表（逐字不变）。⛔ 本段不自造词表。
     */
    /** 最近一次看板快照的 uiLabels（catalog 单一来源；缺省 {} ⇒ 回退 i18n）。 */
    let catalogUiLabels = {}

    /** 当前 locale（用既有 locale 绑定探测；未绑定/异常 ⇒ zh，与 t() 回退口径一致）。 */
    function uiLabelLocaleOf(translateFn, zhTable) {
      try {
        if (typeof translateFn === 'function' && zhTable !== null && typeof zhTable === 'object') {
          const probe = 'board.showDone'
          const active = translateFn(probe)
          if (typeof active === 'string' && active !== probe) return active === zhTable[probe] ? 'zh' : 'en'
        }
      } catch { /* 探测失败按默认 zh（与 t() 回退一致） */ }
      return 'zh'
    }

    /** 从 uiLabels 取单条可见文案（own-key；缺失/locale 非 en ⇒ zh；再缺 ⇒ undefined ⇒ 调用方回退 i18n）。 */
    function uiLabelPickOf(labels, group, key, locale) {
      if (labels === null || typeof labels !== 'object') return undefined
      const table = labels[group]
      if (table === null || typeof table !== 'object') return undefined
      const entry = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined
      if (entry === null || typeof entry !== 'object') return undefined
      const value = entry[locale === 'en' ? 'en' : 'zh']
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    }

    /**
     * 按快照分区取行（catalog `panelSection`；只读分组）：
     * - 行带 `panelSection` ⇒ 只保留声明分区 = sectionId 的行；
     * - 全部行都缺该字段（旧服务端）⇒ 原样返回（既有渲染逐字不变）；
     * - 混合（部分缺）⇒ 缺字段行保留（向后兼容，不丢行）。
     */
    function sectionRowsOf(rows, sectionId) {
      const list = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row)) : []
      let declared = false
      const kept = []
      for (const row of list) {
        const section = typeof row.panelSection === 'string' ? row.panelSection : ''
        if (section === '') { kept.push(row); continue }
        declared = true
        if (section === sectionId) kept.push(row)
      }
      return declared ? kept : list
    }

    /** i18n key → catalog uiLabel 分组/键（只映射状态词族；其它 key ⇒ undefined ⇒ 走既有 i18n）。 */
    function uiLabelI18nKeyOf(key) {
      const text = typeof key === 'string' ? key : ''
      // 早期版本 / F9-A R2 attempt2：等待类 `status.waiting*` 与
      // 压缩提示 `status.compressionFailed` 属独立展示组（⛔ 非票六态/非 needs_you reason），
      // 走 catalog `waiting`/`compression` 组；值=既有 i18n 现值 ⇒ 视觉零变化。
      if (/^status\.(waitingReview|waitingExecutorFix|waitingManager|waitingNextRing)$/.test(text)) return { group: 'waiting', key: text.slice(7) }
      if (text === 'status.compressionFailed') return { group: 'compression', key: 'compressionFailed' }
      if (text.startsWith('status.')) return { group: 'ticketStatus', key: text.slice(7) }
      if (text.startsWith('needsYou.reason.')) return { group: 'needsYouReason', key: text.slice(16) }
      if (text.startsWith('chain.pause.')) return { group: 'pauseReason', key: text.slice(12) }
      if (text.startsWith('scopes.state.')) return { group: 'scopeItem', key: text.slice(13) }
      // 早期版本 / F9-C R2：「已废弃」折叠区标题/展开文案（⛔ 非状态词；默认收起）。
      if (text === 'abandoned.expand' || text === 'abandoned.collapse') return { group: 'abandonedSection', key: text.slice(10) }
      if (/^chain\.(queued|running|paused|needs_you|done|stopped|abandoned)$/.test(text)) return { group: 'chainStatus', key: text.slice(6) }
      return undefined
    }

    /** 快照 UI 文案读取入口（locale 探测 + own-key 查表；缺省 ⇒ undefined ⇒ 调用方回退 i18n）。 */
    function catalogLabelOf(group, key) {
      return uiLabelPickOf(catalogUiLabels, group, key, uiLabelLocaleOf(translate, zh))
    }
    // [state-catalog-labels:end]

    // -----------------------------------------------------------------------
    // 主题 token / 样式（只用宿主 CSS 变量，不硬编码颜色；状态着色例外有 fallback）
    // -----------------------------------------------------------------------
    const C = {
      label: 'var(--dsw-alias-label-primary, inherit)',
      secondary: 'var(--dsw-alias-label-secondary, #6b7280)',
      tertiary: 'var(--dsw-alias-label-tertiary, #9ca3af)',
      border: 'var(--dsw-alias-border-secondary, rgba(128,128,128,0.25))',
      info: 'var(--dsw-alias-state-info-primary, #247bbf)',
      warning: 'var(--dsw-alias-state-warning-primary, #b76e00)',
      error: 'var(--dsw-alias-state-error-primary, #c62828)',
      success: 'var(--dsw-alias-state-success-primary, #2e7d32)',
    }

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 14px', color: C.label, fontSize: 13, lineHeight: 1.5, overflowY: 'auto', height: '100%', boxSizing: 'border-box' },
      head: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      title: { margin: 0, fontSize: 15, fontWeight: 600, color: C.label },
      row: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      grow: { flex: 1, minWidth: 0 },
      toolbar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      note: { margin: 0, color: C.secondary, fontSize: 12 },
      muted: { margin: 0, color: C.tertiary, fontSize: 11 },
      section: { display: 'flex', flexDirection: 'column', gap: 8, border: `1px solid ${C.border}`, borderRadius: 10, padding: '10px 12px', background: 'transparent' },
      sectionHead: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' },
      sectionTitle: { margin: 0, fontSize: 13, fontWeight: 600, color: C.label },
      card: { display: 'flex', flexDirection: 'column', gap: 6, border: `1px solid ${C.border}`, borderLeft: `3px solid ${C.warning}`, borderRadius: 8, padding: '8px 10px' },
      item: { display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 0', borderTop: `1px solid ${C.border}` },
      itemFirst: { display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 0 6px' },
      itemTitle: { margin: 0, fontSize: 12.5, color: C.label, wordBreak: 'break-word' },
      itemMeta: { margin: 0, color: C.tertiary, fontSize: 11, wordBreak: 'break-all' },
      // 早期版本 Ring3 F1 「项目参考文档」区
      // 高度受限（240–320px）+ 内部垂直滚动，不再把面板整体拉长；窄屏用 45vh 兜底（不超一屏一半）。
      docScroll: { maxHeight: 'min(280px, 45vh)', overflowY: 'auto', overflowX: 'hidden', display: 'flex', flexDirection: 'column', gap: 3, paddingRight: 4, overscrollBehavior: 'contain' },
      // 早期版本 A1 / E7：`referenceOpenMode='preview'` 的**面板内只读预览**块（文本预格式 + 标题/关闭行）。
      docPreview: { display: 'flex', flexDirection: 'column', gap: 4, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 8px' },
      docPreviewText: { margin: 0, maxHeight: 'min(320px, 50vh)', overflow: 'auto', padding: '6px 8px', borderRadius: 6, border: `1px solid ${C.border}`, color: C.label, fontSize: 11.5, lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      // 早期版本 R2 [H3]：参考文档置顶分组小标题（A/C/D/E + 既有组；组标签来自 host 行内 groupLabel）。
      docGroupHead: { margin: '6px 0 2px', color: C.tertiary, fontSize: 11, fontWeight: 600 },
      // 早期版本 R2 [H4]：面板最下方「设置」长按钮（整行宽；默认收起）+ 只读区内部滚动容器 + 只读行样式。
      settingsToggle: { cursor: 'pointer', width: '100%', boxSizing: 'border-box', textAlign: 'center', fontSize: 12, lineHeight: 1.3, padding: '6px 10px', borderRadius: 8, border: `1px solid ${C.border}`, background: 'transparent', color: C.label, fontFamily: 'inherit' },
      settingsScroll: { maxHeight: 'min(520px, 55vh)', overflowY: 'auto', overflowX: 'hidden', display: 'flex', flexDirection: 'column', gap: 2, paddingRight: 4, overscrollBehavior: 'contain' },
      settingRow: { display: 'flex', flexDirection: 'column', gap: 2, padding: '5px 0', borderTop: `1px solid ${C.border}` },
      settingHead: { margin: 0, fontSize: 12, color: C.label, wordBreak: 'break-word' },
      btn: { cursor: 'pointer', fontSize: 11.5, lineHeight: 1.2, padding: '3px 9px', borderRadius: 6, border: `1px solid ${C.border}`, background: 'transparent', color: C.label },
      btnPrimary: { cursor: 'pointer', fontSize: 11.5, lineHeight: 1.2, padding: '3px 9px', borderRadius: 6, border: `1px solid ${C.info}`, background: 'transparent', color: C.info },
      btnDanger: { cursor: 'pointer', fontSize: 11.5, lineHeight: 1.2, padding: '3px 9px', borderRadius: 6, border: `1px solid ${C.error}`, background: 'transparent', color: C.error },
      banner: { fontSize: 12, padding: '6px 9px', borderRadius: 8, border: `1px solid ${C.error}`, color: C.error, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      ok: { fontSize: 12, padding: '4px 9px', borderRadius: 8, border: `1px solid ${C.success}`, color: C.success },
      tag: { fontSize: 10.5, padding: '0 6px', borderRadius: 999, border: `1px solid ${C.border}`, color: C.secondary, whiteSpace: 'nowrap' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 11.5 },
      th: { textAlign: 'left', color: C.tertiary, fontWeight: 500, padding: '3px 4px', borderBottom: `1px solid ${C.border}`, whiteSpace: 'nowrap' },
      td: { padding: '4px', borderBottom: `1px solid ${C.border}`, color: C.label, verticalAlign: 'top' },
      tdMuted: { padding: '4px', borderBottom: `1px solid ${C.border}`, color: C.tertiary, verticalAlign: 'top', whiteSpace: 'nowrap' },
      filterRow: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginBottom: 6 },
      filterLabel: { color: C.tertiary, fontSize: 11 },
      filterChip: { cursor: 'pointer', fontSize: 11, lineHeight: 1.2, padding: '2px 7px', borderRadius: 999, border: `1px solid ${C.border}`, background: 'transparent', color: C.secondary },
      filterChipActive: { borderColor: C.info, color: C.info },
      scrollArea: { maxHeight: 340, overflowY: 'auto', border: `1px solid ${C.border}`, borderRadius: 8, padding: '2px 6px' },
      chainScrollArea: { maxHeight: 300, overflowY: 'auto', paddingRight: 2 },
      // 早期版本 [任务单 B]：工单/链行内活动行 + 可点击会话链接。
      activityLine: { display: 'flex', gap: 5, alignItems: 'baseline', flexWrap: 'wrap', margin: '2px 0 0', fontSize: 11, color: C.tertiary },
      // 早期版本 [UX]：全部终态被隐藏时的醒目空态提示（+一键展开）。
      link: { cursor: 'pointer', fontSize: 11, padding: 0, border: 'none', background: 'transparent', color: C.info, textDecoration: 'underline', fontFamily: 'inherit' },
      divider: { height: 1, background: C.border, margin: '2px 0' },
    }

    /** 状态 → 色调（决定 badge 左边框/文字）。 */
    function statusTone(status) {
      switch (status) {
        case 'needs_you':
        case 'blocked_memory':
        case 'paused':
          return C.warning
        case 'failed':
        case 'interrupted':
        case 'error':
          return C.error
        case 'done':
          return C.success
        case 'running':
        case 'open':
        case 'live':
          return C.info
        case 'stopped': // 旧账本/归档快照只读展示（R2 起账本不再产生该值）
        case 'abandoned':
        case 'queued':
        default:
          return C.secondary
      }
    }

    // -----------------------------------------------------------------------
    // 纯函数：时间/数据归一化/派生“哪里需要人”
    // -----------------------------------------------------------------------
    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    const asArray = value => (Array.isArray(value) ? value : isObject(value) ? Object.values(value) : [])
    const firstString = (...values) => values.find(value => typeof value === 'string' && value !== '')

    // [tasks-projection:start]
    /**
     * S-233237b7e4 / P2-R1：host **`tasks` 主读入口**的只读投影（`superagent_status.tasks`，
     * host 单一来源 `host/tools/status.js` 的 `tasks` 常量；形状 `{primary, chains:{total,open,byStatus},
     * folded:{executionUnits,chainEntries}, activeTasks:{total,chains,topTickets}, ticketsExcluded, note}`）。
     *
     * 纪律（P2-R1「最小改动」）：
     *  - **白名单透传 + 数值校验**：只认上面这几个键；非有限数/缺失 ⇒ `undefined`（⛔ 伪造 0）。
     *  - **顶层执行单元已取消（2026-12-02）**：旧版 server 若仍在 `tasks` 里带 `topLevel`，这里**不投影**
     *    （白名单外一律丢弃）⇒ 面板不渲染该概念（由 m174 反向断言守护）。
     *  - 整个 `tasks` 缺失/非对象 ⇒ `{}`（渲染侧按各键 `undefined` 回退既有文案）。
     * @param {unknown} raw host `tasks` 段
     * @returns {{primary?:string,chains?:{total:number|undefined,open:number|undefined,byStatus:object|undefined},folded?:{executionUnits:number|undefined,chainEntries:number|undefined},activeTasks?:{total:number|undefined,chains:number|undefined,topTickets:number|undefined},ticketsExcluded?:{total:number|undefined,basis:string|undefined,open:number|undefined},note?:string}}
     */
    function tasksProjectionOf(raw) {
      const source = isObject(raw) ? raw : {}
      const num = value => (Number.isFinite(value) ? value : undefined)
      const chainsRaw = isObject(source.chains) ? source.chains : {}
      const foldedRaw = isObject(source.folded) ? source.folded : {}
      const activeRaw = isObject(source.activeTasks) ? source.activeTasks : {}
      const excludedRaw = isObject(source.ticketsExcluded) ? source.ticketsExcluded : {}
      return {
        primary: firstString(source.primary),
        chains: {
          total: num(chainsRaw.total),
          open: num(chainsRaw.open),
          byStatus: isObject(chainsRaw.byStatus) ? { ...chainsRaw.byStatus } : undefined,
        },
        folded: {
          executionUnits: num(foldedRaw.executionUnits),
          chainEntries: num(foldedRaw.chainEntries),
        },
        activeTasks: {
          total: num(activeRaw.total),
          chains: num(activeRaw.chains),
          // 顶层执行单元已取消（2026-12-02）：host `activeTasksOf` 的 `topTickets` 恒 0；
          // 只有旧服务端（旧口径可能 >0）才透传（与本文件 `counts.activeTasks.topTickets` 同款判据）。
          topTickets: Number.isFinite(activeRaw.topTickets) && activeRaw.topTickets > 0 ? activeRaw.topTickets : undefined,
        },
        ticketsExcluded: {
          total: num(excludedRaw.total),
          // 旧版 server（顶层执行单元未取消）的 `ticketsExcluded` 带 `open`；白名单内只读「不计任务」那一面
          // （total/basis），`open` 不进渲染（顶层概念已取消）。
          basis: firstString(excludedRaw.basis),
        },
        note: firstString(source.note),
      }
    }
    // [tasks-projection:end]

    /**
     * S-233237b7e4 / P2-R1：任务链区标题文案（`SectionHead.note`）接线。
     * 优先用 host `tasks.chains`（`open`/`total`）+ `tasks.folded.executionUnits`（链内执行单元，ring-plan §R1 C 态
     * 「`chains.open/total`、`folded.executionUnits` 正确」）；**任一非法/缺失 ⇒ 逐字回退既有 `chains.count` 文案**
     * （⛔ 改既有键语义、⛔ 伪造 0）。新口径只在三数都可得时启用 ⇒ 旧宿主快照(A)/旧版 server(B) 视觉不变。
     * @param {{total?:number,open?:number}|undefined} chainsView 归一化后的 `tasks.chains`
     * @param {{executionUnits?:number}|undefined} foldedView 归一化后的 `tasks.folded`
     * @param {number} visibleCount 既有口径：当前可见任务链条数
     * @returns {string}
     */
    function chainsHeadingNoteOf(chainsView, foldedView, visibleCount) {
      const total = isObject(chainsView) ? chainsView.total : undefined
      const open = isObject(chainsView) ? chainsView.open : undefined
      const units = isObject(foldedView) ? foldedView.executionUnits : undefined
      if (Number.isFinite(total) && Number.isFinite(open) && Number.isFinite(units)) {
        return t('chains.countHost', { n: total, open, units })
      }
      return t('chains.count', { n: visibleCount })
    }

    /** 毫秒 → 简短耗时（3m 12s / 2h 5m / 4d）。 */
    function formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      const seconds = Math.floor(ms / 1000)
      if (seconds < 5) return t('time.justNow')
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes}m ${seconds % 60}s`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours}h ${minutes % 60}m`
      return `${Math.floor(hours / 24)}d ${hours % 24}h`
    }

    /** ISO/时间戳 → 本地时间 HH:MM:SS。 */
    function formatClock(value) {
      if (value === undefined || value === null || value === '') return '—'
      const time = typeof value === 'number' ? value : Date.parse(String(value))
      if (!Number.isFinite(time)) return String(value).slice(0, 19)
      try {
        return new Date(time).toLocaleTimeString(undefined, { hour12: false })
      } catch {
        return new Date(time).toISOString().slice(11, 19)
      }
    }

    /** 早期环5：字节数 → 面板短文本（B/KB/MB/GB；非数字 ⇒ '—'；不估算）。 */
    function formatBytes(value) {
      const bytes = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
      if (bytes === undefined) return '—'
      if (bytes < 1024) return `${bytes}B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
      if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`
      return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`
    }

    /** 到现在为止的耗时。 */
    function elapsedSince(value) {
      const time = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
      if (!Number.isFinite(time)) return '—'
      return formatDuration(Date.now() - time)
    }

    /** 早期版本 [任务单 B]：短会话 id（行内展示；完整 id 在 tooltip/复制/提示里）。 */
    function shortSessionId(id) {
      const value = typeof id === 'string' ? id : String(id ?? '')
      if (value === '') return '?'
      return value.length <= 26 ? value : `${value.slice(0, 14)}…${value.slice(-6)}`
    }

    /** 早期版本 [口径更正]：内部等待 → 行内状态文本（统一「等待xx完成中」句式；不进入"哪里需要人"栏）。 */
    function waitTextOf(waitKind) {
      const kind = typeof waitKind === 'string' ? waitKind : ''
      if (kind === 'awaiting-review') return t('status.waitingReview')
      if (kind === 'executor-self-fix') return t('status.waitingExecutorFix')
      if (kind === 'manager-handling') return t('status.waitingManager')
      if (kind === 'next-ring') return t('status.waitingNextRing')
      if (kind === 'queued') return t('board.row.queued')
      return undefined
    }

    /** 早期版本 [任务单 B]：可点击的会话标识（点击 = 跳转，失败降级复制；title 带完整 id）。 */
    function sessionLink(id, onOpenSession, key) {
      const sessionId = firstString(id)
      if (sessionId === undefined) return null
      return h('button', {
        key: key ?? `session-${sessionId}`,
        type: 'button',
        style: S.link,
        title: t('board.session.jumpTitle', { id: sessionId }),
        onClick: (event) => {
          try { event?.stopPropagation?.() } catch { /* ignore */ }
          try { event?.preventDefault?.() } catch { /* ignore */ }
          if (typeof onOpenSession === 'function') onOpenSession(sessionId)
        },
      }, shortSessionId(sessionId))
    }

    /** 早期版本：复制文本（公告路径等降级动作；失败返回 false，不抛）。 */
    async function copyText(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(String(text ?? ''))
          return true
        }
      } catch {
        /* 降级：返回 false，由调用方显示"请手动复制" */
      }
      return false
    }

    /** 早期版本：链逐环状态文案（awaiting-install-approval / ticket 状态 / pending）。 */
    function roundStatusLabel(status) {
      const value = firstString(status)
      if (value === undefined) return '—'
      if (value === 'awaiting-install-approval') return t('chains.gate.pending')
      if (value === 'pending') return '待启动'
      return statusLabel(value)
    }

    /** 触发态相位 → 文案 key（client 仅本地化；相位派生单一来源＝host status-normalize 的触发态投影）。 */
    const TRIGGER_TEXT_KEYS = Object.freeze({
      triggered: 'tickets.trigger.triggered',
      queued: 'tickets.trigger.queued',
      running: 'tickets.trigger.inProgress',
    })

    /** 相位 → 文案（未知相位 ⇒ undefined ⇒ 不渲染）。 */
    function triggerTextOf(phase) {
      // 早期版本 / F9-C R4：普通对象表查表先核自有键，
      // 原型键（constructor/__proto__/…）不命中 ⇒ 走「未知相位不渲染」。
      const key = Object.hasOwn(TRIGGER_TEXT_KEYS, phase) ? TRIGGER_TEXT_KEYS[phase] : undefined
      return key === undefined ? undefined : t(key)
    }

    /**
     * 早期版本 chainA-r2 / A2：
     * 工单触发态行内标记（**只渲染服务端 board 行投影 `ticket.trigger`**；⛔ 不在 client 二次派生）。
     * - 建票未派发：已触发；已排队：已触发·排队中；running：进行中；
     * - paused/needs_you/终态/旧服务端缺字段 ⇒ 不渲染（不误报进行中/已触发）。
     * `data-superagent-trigger` = 稳定可测标记（in-progress / triggered / queued）。
     */
    function ticketTriggerLine(ticket) {
      const trigger = isObject(ticket?.trigger) ? ticket.trigger : undefined
      if (trigger === undefined) return null
      const phase = firstString(trigger.phase)
      const text = phase === undefined ? undefined : triggerTextOf(phase)
      if (text === undefined) return null
      return h('p', {
        style: { ...S.activityLine, margin: 0 },
        'data-superagent-trigger': trigger.inProgress === true ? 'in-progress' : phase,
      }, text)
    }

    /**
     * 早期版本 [任务单 B]：工单行内活动徽标（"运行中 9m · 执行者 [worker-…]" / 待总管审阅 / 排队中 / 空闲）。
     * 数据来自 board ticket rows 的 早期版本字段（workerSessionId/workerAgeMs/activityLabel/managerSessionId）。
     */
    function ticketActivityLine(ticket, onOpenSession) {
      const label = firstString(ticket?.activityLabel)
      const workerId = firstString(ticket?.workerSessionId)
      const managerId = firstString(ticket?.managerSessionId)
      const parts = []
      // 早期版本 [口径更正]：内部等待 ⇒ 直接显示「等待xx完成中」（不进"哪里需要人"栏）。
      const waitText = waitTextOf(firstString(ticket?.waitKind))
      if (waitText !== undefined) {
        parts.push(waitText)
        if (workerId !== undefined) {
          parts.push(t('board.row.executorLabel'))
          parts.push(sessionLink(workerId, onOpenSession, `worker-${ticket?.id}`))
        } else if (managerId !== undefined) {
          parts.push(t('board.row.managerLabel'))
          parts.push(sessionLink(managerId, onOpenSession, `manager-${ticket?.id}`))
        }
        return h('p', { style: { ...S.activityLine, margin: 0 } }, ...parts)
      }
      const elapsed = typeof ticket?.workerAgeMs === 'number' ? formatDuration(ticket.workerAgeMs) : ''
      if (label === 'executor-running') {
        parts.push(t('board.row.running', { elapsed }).trim())
        if (workerId !== undefined) {
          parts.push(t('board.row.executorLabel'))
          parts.push(sessionLink(workerId, onOpenSession, `worker-${ticket?.id}`))
        }
      } else if (label === 'manager-preparing') {
        parts.push(t('board.row.managerPreparing'))
        if (managerId !== undefined) parts.push(sessionLink(managerId, onOpenSession, `manager-${ticket?.id}`))
      } else if (label === 'awaiting-review') {
        parts.push(t('board.row.awaitingReview'))
      } else if (label === 'needs-you') {
        parts.push(t('board.row.needsYou'))
      } else if (label === 'queued') {
        parts.push(t('board.row.queued'))
      } else if (label === 'paused') {
        parts.push(t('board.row.ticketPaused'))
      }
      if (parts.length === 0) return null
      return h('p', { style: { ...S.activityLine, margin: 0 } }, ...parts)
    }

    /**
     * 链行元数据漂移提示（**只渲染服务端 board 链行的只读投影 `metaHint`**）：
     * 环票与环任务不一致时提示审阅「以任务正文为准」；⛔ client 不二次派生、不改账本；
     * 旧服务端无该字段 ⇒ 不渲染（向后兼容）。
     * `data-superagent-meta-drift` = 稳定可测标记。
     */
    function chainMetaDriftLine(chain) {
      const hint = firstString(chain?.metaHint)
      if (hint === undefined) return null
      return h('p', {
        style: { ...S.activityLine, margin: 0 },
        'data-superagent-meta-drift': 'chain',
      }, hint)
    }

    /**
     * 早期版本 [任务单 B]：链行内活动行（"环 1/3 · 执行者 T-xxx 已运行 9m · 总管 [manager]"）。
     * 数据来自 board chain rows 的 早期版本字段（currentStep/currentWorkerSessionId/currentWorkerAgeMs/managerSessionId）。
     */
    function chainActivityLine(chain, onOpenSession) {
      const parts = []
      // 早期版本 [口径更正]：链内部等待（总管处理中）⇒ 行内「等待总管处理完成中」，不再只写"链已暂停"。
      const waitText = waitTextOf(firstString(chain?.waitKind))
      if (waitText !== undefined) {
        parts.push(waitText)
        const managerId = firstString(chain?.managerSessionId)
        if (managerId !== undefined) {
          parts.push(t('board.row.managerLabel'))
          parts.push(sessionLink(managerId, onOpenSession, `chain-manager-${chain?.id}`))
        }
        return h('p', { style: S.activityLine }, ...parts)
      }
      // 早期版本 [C·真机缺陷]：清理压缩失败 ⇒ 链行显示「压缩失败」提示（可复算/重试，不阻断链）。
      const compressionFailedText = chain?.compressionFailed === true ? t('status.compressionFailed') : undefined
      if (compressionFailedText !== undefined) parts.push(compressionFailedText)
      const step = isObject(chain?.currentStep) ? chain.currentStep : undefined
      const cursor = Number.isFinite(chain?.cursor) ? chain.cursor : 0
      // 早期环4（R3 附注①·面板口径修正）：环进度使用**计划环数**（`progress.total` / `currentStep.total`；
      // 兼容旧字段 ticketCount）——lazy 建票时旧 ticketCount 只到当前环，会出现「3/3」而账本 8 环。
      const total = (() => {
        const progress = isObject(chain?.progress) ? chain.progress : undefined
        if (progress !== undefined && Number.isFinite(progress.total) && progress.total > 0) return progress.total
        if (step !== undefined && Number.isFinite(step.total) && step.total > 0) return step.total
        return Number.isFinite(chain?.ticketCount) ? chain.ticketCount : undefined
      })()
      if (total !== undefined && total > 0) parts.push(t('board.row.chainStep', { index: Math.min(cursor + 1, total), total }))
      const chainStatus = firstString(chain?.status)
      if (chainStatus === 'paused') parts.push(t('board.row.chainPaused'))
      else if (chainStatus === 'queued') parts.push(t('board.row.chainQueued'))
      else if (chainStatus === 'needs_you') parts.push(t('board.row.chainNeedsYou'))
      const workerId = firstString(chain?.currentWorkerSessionId)
      const workerTicket = firstString(chain?.currentTicketId)
      if (workerId !== undefined && workerTicket !== undefined) {
        const elapsed = typeof chain?.currentWorkerAgeMs === 'number' ? formatDuration(chain.currentWorkerAgeMs) : ''
        parts.push(t('board.row.workerElapsed', { ticket: workerTicket, elapsed }).trim())
        parts.push(sessionLink(workerId, onOpenSession, `chain-worker-${chain?.id}`))
      }
      const managerId = firstString(chain?.managerSessionId)
      if (managerId !== undefined) {
        parts.push(t('board.row.managerLabel'))
        parts.push(sessionLink(managerId, onOpenSession, `chain-manager-${chain?.id}`))
      }
      if (parts.length === 0) return null
      return h('p', { style: S.activityLine }, ...parts)
    }

    /**
     * 早期版本：看板顶部状态条（运行中/空闲 + 链第几环 + 执行者已运行 + 最后活动）。
     * 数据源 = board snapshot `activity`（后端读 events.jsonl 尾部 + watchdog tick 心跳）。
     * 早期版本：补「总管准备中（route=manager running 票）」文案与 phase 分支。
     * @returns {{text:string, tone:string}|null}
     */
    function activityViewOf(activity) {
      if (!isObject(activity)) return null
      const running = activity.state === 'running'
      const phase = firstString(activity.phase) ?? (running ? 'executor-running' : 'idle')
      const parts = []
      const chains = asArray(activity.chains).filter(isObject)
      const primary = chains[0]
      const workers = isObject(activity.workers) ? activity.workers : {}
      const worker = asArray(workers.rows).filter(isObject)[0]
      const tickets = isObject(activity.tickets) ? activity.tickets : {}
      const ticketRows = asArray(tickets.rows).filter(isObject)
      const managers = isObject(activity.managers) ? activity.managers : {}
      const managerRows = asArray(managers.rows).filter(isObject)
      if (phase === 'manager-preparing' || (primary === undefined && managerRows.length > 0)) {
        // 早期版本：总管准备期（route=manager 的 running 票，链尚未建/未跑）
        const manager = managerRows[0]
        parts.push(t('board.activity.managerPreparing', {
          ticket: firstString(manager?.ticketId, manager?.id) ?? '?',
          elapsed: typeof manager?.ageMs === 'number' ? formatDuration(manager.ageMs) : elapsedSince(firstString(manager?.createdAt)),
        }))
        if (primary !== undefined) parts.push(t('board.activity.chain', { id: firstString(primary.id) ?? '?', step: firstString(primary.currentStep) ?? '?' }))
      } else if (primary !== undefined) {
        parts.push(t(running ? 'board.activity.running' : 'board.activity.idle'))
        parts.push(t('board.activity.chain', { id: firstString(primary.id) ?? '?', step: firstString(primary.currentStep) ?? '?' }))
        if (worker !== undefined) parts.push(t('board.activity.worker', { ticket: firstString(worker.ticketId) ?? '?', elapsed: elapsedSince(worker.startedAt) }))
      } else if (running) {
        parts.push(t('board.activity.running'))
        if (worker !== undefined) {
          parts.push(t('board.activity.worker', { ticket: firstString(worker.ticketId) ?? '?', elapsed: elapsedSince(worker.startedAt) }))
        } else if (ticketRows.length > 0) {
          const ticket = ticketRows[0]
          parts.push(t('board.activity.executorTicket', {
            ticket: firstString(ticket.id) ?? '?',
            elapsed: typeof ticket.ageMs === 'number' ? formatDuration(ticket.ageMs) : elapsedSince(firstString(ticket.createdAt)),
          }))
        }
      } else {
        parts.push(t('board.activity.idle'))
      }
      const last = firstString(activity.lastEventAt, activity.heartbeatAt)
      parts.push(last !== undefined ? t('board.activity.lastEvent', { ago: elapsedSince(last) }) : t('board.activity.noActivity'))
      return { text: parts.join(' · '), tone: running ? C.success : C.secondary }
    }

    const ticketIdOf = ticket => firstString(ticket?.id, ticket?.ticketId, ticket?.ticket_id)
    const chainIdOf = chain => firstString(chain?.id, chain?.chainId, chain?.chain_id)

    /**
     * 早期环4：工单行任务身份判定（环票/链父单不列为独立任务）。
     * board 行带 `ringTicket`/`chainParent`（后端 active-tasks 单点判定）；旧服务端缺字段 ⇒ 行内字段回退：
     *  - 环票：`chainId` 非空（链内环票）；
     *  - 链父单：`convertedToChain.chainId` 非空（旧账本读视图已派生）。
     */
    function isRingTicketRow(ticket) {
      if (ticket?.ringTicket === true) return true
      return firstString(ticket?.chainId) !== undefined
    }
    function isChainParentRow(ticket) {
      if (ticket?.chainParent === true) return true
      return isObject(ticket?.convertedToChain) && firstString(ticket.convertedToChain.chainId) !== undefined
    }
    /** 工单模块只显示**顶层**工单（环票折叠进链行展开、链父单不复列为任务）。 */
    function isTaskTicketRow(ticket) {
      return !isRingTicketRow(ticket) && !isChainParentRow(ticket)
    }

    /**
     * 后端快照归一化：容忍 {ok,data}、{board}、裸对象、数组；字段名容忍 camel/snake。
     * 后端最终形状以 docs/M3-board-backend.md 为准：
     * tickets/chains = {total,byStatus,rows}；memory.pendingApprovals={count,items}；
     * memory.drift={count,slots} —— 这里统一解包成数组。
     */
    const collectionOf = (value) => {
      if (Array.isArray(value)) return value
      if (isObject(value)) {
        if (Array.isArray(value.rows)) return value.rows
        if (Array.isArray(value.items)) return value.items
        if (Array.isArray(value.slots)) return value.slots
        return Object.values(value)
      }
      return []
    }

    // [context-attribution-projection:start]
    /**
     * 早期版本链B 第4环（/ C4）：`contextAttribution` **只读投影**。
     * 数据来源＝board 快照顶层 `contextAttribution`（host `buildContextAttributionSnapshot` 有界输出）
     * ＋既有 `counts.contextAttributionPending` / `counts.contextAttributionScopeReorgs` 两个计数字段。
     * 只读：⛔ 不写入、⛔ 不并入 needsAttention/needsUser（归属由 lead 判断，代码不判归属）。
     * 缺失/非法 ⇒ 0/空、available:false（⛔ 不伪造；面板据此整段不渲染）。
     * @param {unknown} raw board 快照 `contextAttribution`；@param {unknown} rawCounts board 快照 `counts`
     * @returns {{available:boolean,hasData:boolean,pendingCount:number,ackedRecent:Array,scopeReorgsPending:Array,sessions:Array,counts:{pending:number,scopeReorgs:number}}}
     */
    function contextAttributionViewOf(raw, rawCounts) {
      const source = isObject(raw) ? raw : undefined
      const rawCountsNode = isObject(rawCounts) ? rawCounts : {}
      const pendingFromCounts = Number.isFinite(rawCountsNode.contextAttributionPending) ? rawCountsNode.contextAttributionPending : 0
      const reorgFromCounts = Number.isFinite(rawCountsNode.contextAttributionScopeReorgs) ? rawCountsNode.contextAttributionScopeReorgs : 0
      const pendingCount = source !== undefined && Number.isFinite(source.pendingCount) ? source.pendingCount : pendingFromCounts
      const ackedRecent = (source !== undefined ? asArray(source.ackedRecent) : []).filter(isObject).map((row) => ({
        roundNo: Number.isFinite(row.roundNo) ? row.roundNo : 0,
        targets: asArray(row.targets).filter((value) => typeof value === 'string' && value !== ''),
        noOwner: row.noOwner === true,
        ackAt: firstString(row.ackAt) ?? '',
      })).filter((row) => row.roundNo > 0)
      const scopeReorgsPending = (source !== undefined ? asArray(source.scopeReorgsPending) : []).filter(isObject).map((row) => ({
        scopeId: firstString(row.scopeId) ?? '',
        at: firstString(row.at) ?? '',
        itemKeys: asArray(row.itemKeys).filter((value) => typeof value === 'string' && value !== ''),
      })).filter((row) => row.scopeId !== '')
      const sessions = (source !== undefined ? asArray(source.sessions) : []).filter(isObject).map((row) => ({
        sessionId: firstString(row.sessionId) ?? '',
        roundNo: Number.isFinite(row.roundNo) ? row.roundNo : 0,
        lastSeq: Number.isFinite(row.lastSeq) ? row.lastSeq : 0,
        lastTurn: Number.isFinite(row.lastTurn) ? row.lastTurn : null,
        baselineSource: firstString(row.baselineSource) ?? '',
        updatedAt: firstString(row.updatedAt) ?? '',
      })).filter((row) => row.sessionId !== '')
      // 早期版本 F4 环1：每轮标注**只读派生**（每任务分布/
      // noOwner/共享轮计数）；数据＝host `buildContextAttributionSnapshot().annotation`（有界摘要）。
      // 只读：⛔ 不改写、⛔ 不新增请求；缺失/旧服务端 ⇒ available:false、0/空（⛔ 不伪造）。
      const annotationCountOf = (value) => (Number.isFinite(value) && value >= 0 ? value : 0)
      const annotationNode = source !== undefined && isObject(source.annotation) ? source.annotation : undefined
      const annotationStats = annotationNode !== undefined && isObject(annotationNode.stats) ? annotationNode.stats : {}
      const annotationNotes = annotationNode !== undefined && isObject(annotationNode.notes) ? annotationNode.notes : {}
      const annotationTopTasks = (annotationNode !== undefined ? asArray(annotationNode.topTasks) : []).filter(isObject).map((row) => ({
        key: firstString(row.key) ?? '',
        rounds: annotationCountOf(row.rounds),
        chainIds: asArray(row.chainIds).filter((value) => typeof value === 'string' && value !== '').slice(0, 3),
      })).filter((row) => row.key !== '').slice(0, 5)
      const annotation = {
        available: annotationNode !== undefined,
        stats: {
          rounds: annotationCountOf(annotationStats.rounds),
          acked: annotationCountOf(annotationStats.acked),
          noOwner: annotationCountOf(annotationStats.noOwner),
          multiTarget: annotationCountOf(annotationStats.multiTarget),
        },
        taskCount: annotationNode !== undefined && Number.isFinite(annotationNode.taskCount) && annotationNode.taskCount >= 0
          ? annotationNode.taskCount
          : annotationTopTasks.length,
        topTasks: annotationTopTasks,
        notes: {
          badRows: annotationCountOf(annotationNotes.badRows),
          unknownKeys: annotationCountOf(annotationNotes.unknownKeys),
          mappingFallbackRounds: annotationCountOf(annotationNotes.mappingFallbackRounds),
          missingTime: annotationCountOf(annotationNotes.missingTime),
        },
      }
      const available = (source !== undefined && Object.keys(source).length > 0)
        || Number.isFinite(rawCountsNode.contextAttributionPending)
        || Number.isFinite(rawCountsNode.contextAttributionScopeReorgs)
      const hasData = pendingCount > 0 || ackedRecent.length > 0 || scopeReorgsPending.length > 0 || sessions.length > 0
      return {
        available,
        hasData,
        pendingCount,
        ackedRecent,
        scopeReorgsPending,
        sessions,
        annotation,
        counts: {
          pending: Number.isFinite(rawCountsNode.contextAttributionPending) ? rawCountsNode.contextAttributionPending : pendingCount,
          scopeReorgs: Number.isFinite(rawCountsNode.contextAttributionScopeReorgs) ? rawCountsNode.contextAttributionScopeReorgs : scopeReorgsPending.length,
        },
      }
    }
    // [context-attribution-projection:end]

    function normalizeBoard(raw) {
      const root = isObject(raw) ? raw : {}
      const data = isObject(root.data) ? root.data : isObject(root.board) ? root.board : root
      const memory = isObject(data.memory) ? data.memory : {}
      const memoryStatus = isObject(data.memoryStatus) ? data.memoryStatus : {}
      const settings = isObject(data.settings) ? data.settings : {}
      // 早期版本 / F9-E E2：推荐待办区退役 ⇒ 快照不再含 followups 数据（旧服务端若带也忽略，不渲染）。
      return {
        ok: root.ok !== false,
        workspace: firstString(data.workspace, root.workspace),
        generatedAt: firstString(data.generatedAt, data.updatedAt, root.generatedAt),
        // 早期版本 / F9-A R2：状态可见文案单一来源（state-catalog UI_LABELS 经 board 下发）；
        // 旧服务端无该字段 ⇒ null ⇒ catalogLabelOf 返回 undefined ⇒ 回退既有 i18n（视觉零变化）。
        uiLabels: isObject(data.uiLabels) ? data.uiLabels : null,
        // 早期版本 [任务单 A]：活动心跳（运行中/空闲 + 链进度 + 执行者 + 最后活动）。
        activity: isObject(data.activity)
          ? {
              state: firstString(data.activity.state) ?? 'idle',
              phase: firstString(data.activity.phase),
              chains: asArray(data.activity.chains).filter(isObject),
              workers: isObject(data.activity.workers) ? data.activity.workers : { active: 0, rows: [] },
              tickets: isObject(data.activity.tickets) ? data.activity.tickets : { active: 0, rows: [] },
              managers: isObject(data.activity.managers) ? data.activity.managers : { preparing: 0, rows: [] },
              lastEventAt: firstString(data.activity.lastEventAt),
              heartbeatAt: firstString(data.activity.heartbeatAt),
              generatedAt: firstString(data.activity.generatedAt),
              reviewPending: Number.isFinite(data.activity.reviewPending) ? data.activity.reviewPending : 0,
              needsUser: Number.isFinite(data.activity.needsUser) ? data.activity.needsUser : 0,
            }
          : null,
        // 早期版本 / 0.6.31 Ring2 ⑬：本工作区 watchdog 账本（lastScanAt + alerts；只来自本区快照）。
        // 早期版本 C9b/C9c：`panelAlerts` 默认 'hidden'（lead-first：告警只写 state/事件/注入 lead，
        // 用户面板默认不渲染）；'shown' 恢复面板显示（仍只渲染 C9b 短标题）。旧服务端无该字段 ⇒ 同样按默认 hidden。
        watchdog: isObject(data.watchdog)
          ? {
            lastScanAt: firstString(data.watchdog.lastScanAt),
            panelAlerts: firstString(data.watchdog.panelAlerts) === 'shown' ? 'shown' : 'hidden',
            alerts: asArray(data.watchdog.alerts).filter(isObject),
          }
          : { lastScanAt: undefined, panelAlerts: 'hidden', alerts: [] },
        // 早期版本 / 0.6.31 Ring2 ⑭：分层升级（open/needsUser 行；看板「需要你做什么」用）。
        escalations: isObject(data.escalations)
          ? {
            open: Number.isFinite(data.escalations.open) ? data.escalations.open : 0,
            needsUser: Number.isFinite(data.escalations.needsUser) ? data.escalations.needsUser : 0,
            rows: asArray(data.escalations.rows).filter(isObject),
          }
          : { open: 0, needsUser: 0, rows: [] },
        // 早期版本 / 0.6.31 Ring2 ⑬ C：最近一次周期自检汇总（诊断用）。
        selfCheck: isObject(data.selfCheck) ? data.selfCheck : null,
        // 早期版本 / 0.6.31 Ring2 ⑰：徽标开关/轮询间隔（本区 settings；关闭 ⇒ 不轮询不渲染）。
        sessionRowBadge: isObject(settings) && settings.sessionRowBadge === false ? false : true,
        sessionRowBadgeIntervalSeconds: isObject(settings) && Number.isFinite(settings.sessionRowBadgeIntervalSeconds)
          ? settings.sessionRowBadgeIntervalSeconds
          : undefined,
        // 早期版本：子代理退役统计（在册/活跃/可退役 + 最近一次里程碑清理结果）。
        // 早期环5：新口径字段 onDuty（在册=活跃+待命未归档）/standby/archived；
        // 旧服务端没有新字段 ⇒ 回退旧 total 口径（升级后同源；不伪造 archived 计数）。
        agents: isObject(data.agents)
          ? {
            total: Number.isFinite(data.agents.total) ? data.agents.total : 0,
            active: Number.isFinite(data.agents.active) ? data.agents.active : 0,
            candidates: Number.isFinite(data.agents.candidates) ? data.agents.candidates : 0,
            retired: Number.isFinite(data.agents.retired) ? data.agents.retired : 0,
            onDuty: Number.isFinite(data.agents.onDuty)
              ? data.agents.onDuty
              : (Number.isFinite(data.agents.total) ? data.agents.total : 0),
            // 早期环4 [F2｜design-card §H.2-3]：在册渲染改用**去重活跃** activeOnDuty（保证 onDuty=activeOnDuty+standby）；
            // 旧服务端无该字段 ⇒ 回退旧 `active`（兼容，不伪造）。
            activeOnDuty: Number.isFinite(data.agents.activeOnDuty)
              ? data.agents.activeOnDuty
              : (Number.isFinite(data.agents.active) ? data.agents.active : 0),
            standby: Number.isFinite(data.agents.standby)
              ? data.agents.standby
              : Math.max(0, (Number.isFinite(data.agents.total) ? data.agents.total : 0) - (Number.isFinite(data.agents.active) ? data.agents.active : 0)),
            archived: Number.isFinite(data.agents.archived) ? data.agents.archived : null,
            lastCleanup: isObject(data.agents.lastCleanup)
              ? {
                at: firstString(data.agents.lastCleanup.at),
                archived: Number.isFinite(data.agents.lastCleanup.archived) ? data.agents.lastCleanup.archived : 0,
                skipped: Number.isFinite(data.agents.lastCleanup.skipped) ? data.agents.lastCleanup.skipped : 0,
                failed: Number.isFinite(data.agents.lastCleanup.failed) ? data.agents.lastCleanup.failed : 0,
                cause: firstString(data.agents.lastCleanup.cause),
              }
              : null,
            limits: firstString(data.agents.limits),
          }
          : null,
        // O5-R2（D3）：面板四数（分母=DSH 子代理目录全量；读不全 ⇒ partial/不可用，⛔ 不伪造数字）。
        // 旧 `agents` 结构保留（API 内部字段/调试面；面板不再渲染可退役/跳过/已归档行）。
        agentsPanel: isObject(data.agentsPanel)
          ? {
            available: data.agentsPanel.available === true,
            partial: data.agentsPanel.partial === true,
            reason: firstString(data.agentsPanel.reason),
            onDuty: Number.isFinite(data.agentsPanel.onDuty) ? data.agentsPanel.onDuty : null,
            active: Number.isFinite(data.agentsPanel.active) ? data.agentsPanel.active : null,
            standby: Number.isFinite(data.agentsPanel.standby) ? data.agentsPanel.standby : null,
            purged: Number.isFinite(data.agentsPanel.purged) ? data.agentsPanel.purged : null,
            catalogTotal: Number.isFinite(data.agentsPanel.catalogTotal) ? data.agentsPanel.catalogTotal : null,
            equationOk: typeof data.agentsPanel.equationOk === 'boolean' ? data.agentsPanel.equationOk : null,
            note: firstString(data.agentsPanel.note),
            catalog: isObject(data.agentsPanel.catalog)
              ? {
                available: data.agentsPanel.catalog.available === true,
                total: Number.isFinite(data.agentsPanel.catalog.total) ? data.agentsPanel.catalog.total : null,
                truncated: data.agentsPanel.catalog.truncated === true,
                scanned: Number.isFinite(data.agentsPanel.catalog.scanned) ? data.agentsPanel.catalog.scanned : null,
                source: firstString(data.agentsPanel.catalog.source),
              }
              : null,
          }
          : null,
        tickets: collectionOf(data.tickets ?? data.ticketList),
        chains: collectionOf(data.chains ?? data.chainList),
        // S-233237b7e4 / P2-R1：host `tasks` **主读入口**（只读透传，白名单 + 数值校验；缺失/非法 ⇒ 各键 undefined）。
        // 旧宿主快照（无 `tasks`）⇒ `{}` ⇒ 渲染侧逐字回退既有文案（⛔ 伪造 0）。
        tasks: tasksProjectionOf(data.tasks),
        // 早期环4：**活跃任务去重口径**（board `counts.activeTasks`；四处同口径）。
        // 旧服务端无该字段 ⇒ 渲染侧按行内 ringTicket/chainParent 标记回退计算（不伪造）。
        counts: (() => {
          const rawCounts = isObject(data.counts) ? data.counts : {}
          const activeRaw = isObject(rawCounts.activeTasks) ? rawCounts.activeTasks : {}
          // 早期环1 A：看板 `counts.needsUser` = 待你裁定统一聚合（五来源同源）；
          // 早期环1 B：看板 `counts.delivery` = 父单交付统计口径（四处同源之一）。
          const attentionRaw = isObject(rawCounts.needsAttention) ? rawCounts.needsAttention : {}
          const deliveryRaw = isObject(rawCounts.delivery) ? rawCounts.delivery : {}
          return {
            activeTasks: {
              total: Number.isFinite(activeRaw.total) ? activeRaw.total : undefined,
              chains: Number.isFinite(activeRaw.chains) ? activeRaw.chains : undefined,
              // 顶层执行单元已取消（2026-12-02）：host `activeTasksOf` 的 `topTickets` 恒 0；
              // 只有旧服务端（旧口径可能 >0）才透传，避免新口径把旧快照的顶层计数静默抹成 0。
              topTickets: Number.isFinite(activeRaw.topTickets) && activeRaw.topTickets > 0 ? activeRaw.topTickets : undefined,
            },
            // 顶层执行单元已取消（2026-12-02）：`counts.ticketsTopLevel` 透传随之删除（无消费方）。
            ticketsScope: firstString(rawCounts.ticketsScope),
            needsUser: Number.isFinite(rawCounts.needsUser) ? rawCounts.needsUser : undefined,
            needsAttention: {
              total: Number.isFinite(attentionRaw.total) ? attentionRaw.total : undefined,
              bySource: isObject(attentionRaw.bySource) ? { ...attentionRaw.bySource } : undefined,
              // G4-R2b（client 收敛到 host 口径）：host 聚合**行**（`needs-attention.js#items`，有界 50）。
              // 客户端「需要你做什么」**只渲染这份行**（行按 `source` 映射 label/动作），⛔ 不再自己扫
              // chain/ticket 状态算行；**缺失/非数组 ⇒ undefined ⇒ attention 行整块不渲染**（fail-soft，
              // ⛔ 不伪造行、⛔ 不回落本地派生第二套）。旧服务端无该字段 ⇒ 面板无「需要你做什么」行。
              items: Array.isArray(attentionRaw.items)
                ? attentionRaw.items.filter(isObject)
                : undefined,
              tidyHidden: Number.isFinite(attentionRaw.tidyHidden) ? attentionRaw.tidyHidden : undefined,
            },
            delivery: {
              done: Number.isFinite(deliveryRaw.done) ? deliveryRaw.done : undefined,
              delivered: Number.isFinite(deliveryRaw.delivered) ? deliveryRaw.delivered : undefined,
              convertedParents: Number.isFinite(deliveryRaw.convertedParents) ? deliveryRaw.convertedParents : undefined,
            },
          }
        })(),
        // 早期版本链B 第4环（/ C4）：上下文划分只读投影
        // （未 ack 轮次 / scope 重整 / 会话基准 + counts 两字段；缺失 ⇒ 0/空，⛔ 不伪造；
        //  ⛔ 不进 needsAttention/needsUser 聚合）。
        contextAttribution: contextAttributionViewOf(data.contextAttribution, data.counts),
        // 早期版本 / F9-E E2：推荐待办（followups）不再归一/渲染（面板区退役；旧数据走工具只读）。
        // 早期版本 / 0.6.40 环2：独立「授权范围」区只读投影（board 快照顶层 `scopes`）。
        // 旧服务端无该字段 ⇒ total=0（面板整段不渲染）；字段缺失不伪造（计数缺省 0、读出 null）。
        scopes: (() => {
          const raw = isObject(data.scopes) ? data.scopes : {}
          const counts = isObject(raw.counts) ? raw.counts : {}
          const readings = isObject(raw.readings) ? raw.readings : {}
          const num = (value) => (Number.isFinite(value) ? value : 0)
          return {
            total: Number.isFinite(raw.total) ? raw.total : asArray(raw.cards).length,
            counts: {
              scopes: num(counts.scopes),
              items: num(counts.items),
              done: num(counts.done),
              ready: num(counts.ready),
              blocked: num(counts.blocked),
              running: num(counts.running),
              needsUser: num(counts.needsUser),
              deferred: num(counts.deferred),
              failed: num(counts.failed),
              planned: num(counts.planned),
              sourceDone: num(counts.sourceDone),
              materialized: num(counts.materialized),
              needsReview: num(counts.needsReview),
              closureReady: num(counts.closureReady),
            },
            closureReadyCount: num(raw.closureReadyCount),
            readings: {
              paused: readings.paused === true,
              silent: readings.silent === true,
              runningWorkers: num(readings.runningWorkers),
              maxConcurrentWorkers: Number.isFinite(readings.maxConcurrentWorkers) ? readings.maxConcurrentWorkers : null,
              // 早期版本 A2 [E6-4]：每会话「已用/上限」+ 全局 running/平台容量只读读数（缺失 ⇒ null，面板显示「—」）。
              perSession: isObject(readings.perSession)
                ? {
                    sessionId: firstString(readings.perSession.sessionId) ?? null,
                    running: Number.isFinite(readings.perSession.running) ? readings.perSession.running : null,
                    limit: Number.isFinite(readings.perSession.limit) ? readings.perSession.limit : null,
                  }
                : null,
              global: isObject(readings.global)
                ? {
                    running: Number.isFinite(readings.global.running) ? readings.global.running : null,
                    capacity: Number.isFinite(readings.global.capacity) ? readings.global.capacity : null,
                  }
                : null,
            },
            workspaceFilter: isObject(raw.workspaceFilter)
              ? { enforced: raw.workspaceFilter.enforced === true, dropped: num(raw.workspaceFilter.dropped) }
              : { enforced: false, dropped: 0 },
            cards: asArray(raw.cards).filter(isObject).map((card) => ({
              ...card,
              progress: isObject(card.progress) ? { total: num(card.progress.total), done: num(card.progress.done), text: firstString(card.progress.text) ?? `${num(card.progress.done)}/${num(card.progress.total)}` } : { total: 0, done: 0, text: '0/0' },
              ready: asArray(card.ready).filter(isObject),
              blocked: asArray(card.blocked).filter(isObject),
              needsUser: asArray(card.needsUser).filter(isObject),
              deferred: asArray(card.deferred).filter(isObject),
              failed: asArray(card.failed).filter(isObject),
              running: asArray(card.running).filter(isObject),
              dependencyTree: asArray(card.dependencyTree).filter(isObject),
              closure: isObject(card.closure) ? card.closure : null,
              closureReady: card.closureReady === true,
              needsReviewCount: num(card.needsReviewCount),
            })),
          }
        })(),
        pendingApprovals: collectionOf(data.pendingApprovals ?? memory.pendingApprovals ?? memoryStatus.pendingApprovals),
        drift: collectionOf(data.drift ?? memory.drift ?? memoryStatus.drift),
        // 早期版本：项目参考文档链接元数据 + cost（只总 token/不可得如实标）。
        // 早期版本 R2 [H3]：行带 group/groupLabel/groupOrder/pinned/kind/exists（缺失行 exists:false；E 组 pointer:true）。
        referenceDocs: asArray(data.referenceDocs).filter(isObject),
        // 早期版本 R2 [H4]：面板底部只读「设置」区投影（数据来自 board 快照 `settingsReadonly`；派生自 R1 schema）。
        // 旧服务端无该字段 ⇒ undefined ⇒ 面板展开时显示不可用（⛔ 不伪造键值）；rows 只做形状归一，不做写操作。
        settingsReadonly: (() => {
          const raw = isObject(data.settingsReadonly) ? data.settingsReadonly : undefined
          if (raw === undefined) return undefined
          const rows = asArray(raw.rows).filter(isObject).map((row) => ({
            key: firstString(row.key) ?? '',
            label: firstString(row.label) ?? firstString(row.key) ?? '',
            currentText: firstString(row.currentText) ?? '',
            defaultText: firstString(row.defaultText) ?? '',
            range: firstString(row.range) ?? '',
            impact: firstString(row.impact) ?? '',
            change: firstString(row.change) ?? '',
            risk: firstString(row.risk) ?? 'low',
            riskLabel: firstString(row.riskLabel),
            highRisk: row.highRisk === true,
            userOnly: row.userOnly === true,
            valueSource: firstString(row.valueSource),
          }))
          return {
            ok: raw.ok === true,
            readonly: raw.readonly === true,
            count: Number.isFinite(raw.count) ? raw.count : rows.length,
            doc: firstString(raw.doc),
            rows,
          }
        })(),
        // 早期版本 Ring3 C2：panel.tidy 显示侧忽略集合（「需要你做什么」过滤；数据层原样保留）。
        panelTidy: (() => {
          const raw = isObject(data.panelTidy) ? data.panelTidy : {}
          return {
            hidden: isObject(raw.hidden) ? raw.hidden : {},
            count: Number.isFinite(raw.count) ? raw.count : 0,
            lastAt: firstString(raw.lastAt),
            defaultStaleDays: Number.isFinite(raw.defaultStaleDays) ? raw.defaultStaleDays : 3,
          }
        })(),
        cost: isObject(data.cost) ? data.cost : undefined,
        settings,
        settingsRevision: Number.isFinite(data.settingsRevision) ? data.settingsRevision : Number.isFinite(root.revision) ? root.revision : undefined,
        compression: isObject(data.compression) ? data.compression : null,
        workflow: isObject(data.workflow) ? data.workflow : null,
        // 早期版本：项目公告文件快照（path/exists/bytes/sha16/updatedAt + injection 注入证据）。
        announcement: isObject(data.announcement) ? data.announcement : null,
        // 早期版本：备注收件箱只读视图（pending 计数 + 最近已读）。
        notes: isObject(data.notes) ? data.notes : { ok: true, pending: 0, total: 0, exists: false, error: null, recentConsumed: [], pendingItems: [] },
        // 通告便签只读视图（缺失/旧服务端 ⇒ 空；不伪造条目）。
        notices: isObject(data.notices) ? data.notices : { ok: true, total: 0, items: [], exists: false, error: null },
        raw: root,
      }
    }

    /** 置顶必读组顺序（与 host `reference-docs.js#REQUIRED_REFERENCE_GROUP_ORDER` 同序；⛔ 文件清单不在此重复）。 */
    const REFERENCE_PINNED_GROUPS = Object.freeze(['A', 'C', 'D', 'E'])
    /** 既有扫描组顺序（与 host `REQUIRED_REFERENCE_LEGACY_ORDER` 同序）。 */
    const REFERENCE_LEGACY_GROUPS = Object.freeze(['root', 'convention', 'docs', 'archive'])

    /**
     * 早期版本 R2 [H3]：按组切分参考文档行并稳定排序（置顶 A→C→D→E 在前，其后 root→convention→docs→archive；
     * 组内保持快照顺序）。组标签用行内 `groupLabel`（host 单一来源），缺省回落 group 名。
     * @param {Array<object>} docs
     * @returns {Array<{group:string,label:string,pinned:boolean,items:Array<object>}>}
     */
    function groupReferenceDocsOf(docs) {
      const list = asArray(docs).filter(isObject)
      const buckets = new Map()
      for (const row of list) {
        const group = typeof row.group === 'string' && row.group !== '' ? row.group : 'root'
        const bucket = buckets.get(group) ?? { group, label: typeof row.groupLabel === 'string' && row.groupLabel !== '' ? row.groupLabel : group, pinned: row.pinned === true, items: [] }
        bucket.items.push(row)
        buckets.set(group, bucket)
      }
      const orderIndex = (group) => {
        const pinnedIndex = REFERENCE_PINNED_GROUPS.indexOf(group)
        if (pinnedIndex >= 0) return pinnedIndex
        const legacyIndex = REFERENCE_LEGACY_GROUPS.indexOf(group)
        return legacyIndex >= 0 ? REFERENCE_PINNED_GROUPS.length + legacyIndex : 99
      }
      return [...buckets.values()]
        .map((bucket, index) => ({ bucket, index }))
        .sort((left, right) => (orderIndex(left.bucket.group) - orderIndex(right.bucket.group)) || (left.index - right.index))
        .map((item) => item.bucket)
    }

    /**
     * 早期版本 C9 「待你裁定 / 需要你做什么」只渲染**短标题**
     * （≤24 字符/汉字；首句优先；长文截断加 …）。长文仍保留在 `detail`（面板可见）与账本/工具查询。
     * 与 host `watchdog-runner.js#shortAlertText` 同口径（一处实现原则：host 侧注入文本、client 侧面板）。
     */
    const SHORT_TITLE_MAX = 24
    function shortTitleOf(value) {
      const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
      if (raw === '') return undefined
      const firstClause = raw.split(/[。！？；;!?\n]/)[0]?.trim() ?? ''
      const base = firstClause !== '' ? firstClause : raw
      return base.length > SHORT_TITLE_MAX ? `${base.slice(0, SHORT_TITLE_MAX - 1)}…` : base
    }

    /**
     * G4-R2b 三类映射**单点函数**（D2：info=告知 / decision=待裁 / action=待操作）。
     * 由 host 聚合行的 `source` 单点派生（只增字段；⛔ 不改 host 判据/计数）。
     * @param {string} source host 行来源
     */
    const attentionKindOf = (source) => (source === 'notices' || source === 'watchdog' || source === 'reviewPending'
      ? 'info'
      : (source === 'installGate' || source === 'holds' ? 'action' : 'decision'))

    /**
     * 安装门行的「链 id · 版本」短标题（C9b-2 口径；≤24 字符由 attentionRowsOf 统一截断）。
     * 版本只从 board 链行 `installGate`（只读既有字段）取；无链行/无门字段 ⇒ 用 host 行 title（不伪造版本）。
     * @param {string} id host 行 id（门票号）
     * @param {string} hostTitle host 汇总行 title
     * @param {string|undefined} version 链行 installGate.version
     */
    function installGateShortTitleOf(id, hostTitle, version) {
      if (version === undefined) return hostTitle
      return [id, version].filter((value) => typeof value === 'string' && value !== '').join(' · ')
    }

    /**
     * 从 board 链行取安装门版本（只读；链不存在/门字段缺失 ⇒ undefined）。
     * @param {object} board 归一化快照
     * @param {string|undefined} chainId host 行 chainId
     */
    function installGateVersionOf(board, chainId) {
      if (chainId === undefined) return undefined
      const chain = asArray(board?.chains).filter(isObject).find((row) => firstString(row.id) === chainId)
      const gate = isObject(chain?.installGate) ? chain.installGate : undefined
      return firstString(gate?.version)
    }

    /**
     * G4-R2b（用户原话「client 收敛到 host 口径（删 client 派生）」）：
     * **「需要你做什么」行 = host 聚合行的渲染投影**（⛔ 不再自己扫 chain/ticket 状态算行）。
     *
     * 数据源：`board.counts.needsAttention.items`（单一来源 `host/needs-attention.js#needsAttentionOf`，
     * 与 `board.counts.needsAttention.total`（徽标）**同一返回值** ⇒ 行数与徽标天然同源）。
     * 客户端**只做渲染装配**：label / i18n / tone / priority / 动作按钮映射（UI 资产，按 `source` 分发）。
     *
     * 口径（写死）：
     *  - **host 没给的字段不得 client 自造**：`source` 不认识 / 无 `id` 或 `title` ⇒ 该行不渲染（fail-soft）；
     *    `items` 缺失（旧服务端）⇒ 返回 `[]` ⇒ 整块不渲染（⛔ 不伪造 0、⛔ 不回落本地派生第二套）；
     *  - **tidy 不再在客户端二次过滤**：host 已在聚合侧按 `panelTidy.hidden` 扣除（E5 同口径）；
     *  - **subject 归并沿用 host**：host `items` 已是「同对象 1 行」的权威行（`attention-holds.js` 内部按票>链
     *    归并；总账 `subjects` 视图只作诊断）⇒ 客户端 ⛔ 不写第二套 subject 键；
     *  - 动作按钮 = 既有面板动作（`ticket.retry/stop`、`chain.start/stop`、`watchdog.dismiss`、`notice.clear`），
     *    ⛔ 不新增动作、不改按钮语义；
     *  - i18n：zh/en 成对（缺 key 回退 key；⛔ 只补单语）。
     *
     * @param {object} board 归一化后的看板快照
     * @returns {Array<object>} 渲染行（label/title/detail/recommend/requiredAction/tone/actions/priority/attentionKind/key）
     */
    function attentionRowsOf(board) {
      const hostItems = Array.isArray(board?.counts?.needsAttention?.items) ? board.counts.needsAttention.items : []
      const rows = []
      const seen = new Set()
      for (const item of hostItems) {
        if (!isObject(item)) continue
        const source = firstString(item.source) ?? ''
        const id = firstString(item.id)
        // fail-soft：host 没给 source/id/title ⇒ 不渲染该行（⛔ 不伪造占位行）。
        if (source === '' || id === undefined || firstString(item.title) === undefined) continue
        const row = attentionRowOfSource(board, item, source, id)
        if (row === undefined) continue
        // 行键：优先 host hold 的 tidy 键族语义（source+id 单键），保证同一对象只 1 行。
        const key = row.key
        if (seen.has(key)) continue
        seen.add(key)
        rows.push(row)
      }
      // 排序：安装审批门(0) > 待裁定/escalated(1) > 其它(2)；同优先级保持 host 顺序（稳定）。
      return rows
        .map((row, index) => ({ row, index }))
        .sort((left, right) => (left.row.priority - right.row.priority) || (left.index - right.index))
        .map((entry) => {
          const full = typeof entry.row.title === 'string' ? entry.row.title.trim() : ''
          const short = shortTitleOf(full)
          return short === undefined || short === full
            ? { ...entry.row, titleFull: full !== '' ? full : undefined }
            : { ...entry.row, title: short, titleFull: full, detail: entry.row.detail === '' || entry.row.detail === undefined ? full : `${entry.row.detail}｜${full}` }
        })
    }

    /**
     * 单个 host 聚合行 → 渲染行（**只做映射**：source ⇒ label/推荐/动作/优先级）。
     * ⛔ 不在此处判定"是否需要人"（那是 host 的判据）；未登记的 source ⇒ undefined（不渲染）。
     *
     * @param {object} item host `needsAttentionOf().items[]` 行
     * @param {string} source 行来源（escalations/reviewPending/installGate/watchdog/notices/holds）
     * @param {string} id 行 id（票号/链号/告警 key/通告 id/hold id）
     */
    function attentionRowOfSource(board, item, source, id) {
      // G4-R2b：行装配需要 board（只读取链行既有字段，如安装门版本）——由 attentionRowsOf 传入。
      const title = firstString(item.title) ?? ''
      const chainId = firstString(item.chainId)
      switch (source) {
        // ① 分层升级（L1–L3 待裁）——priority 1（待裁）。
        case 'escalations': {
          const layer = firstString(item.layer) ?? 'L?'
          return {
            key: `escalation-${id}`,
            kind: 'needsYou',
            label: t('attention.escalation'),
            title,
            detail: `${layer}${firstString(item.severity) !== undefined ? ` · ${firstString(item.severity)}` : ''}`,
            detailHidden: true,
            recommend: t('needsYou.escalation.recommend'),
            requiredAction: t('needsYou.escalation.action'),
            tone: C.warning,
            actions: [],
            priority: 1,
            attentionKind: attentionKindOf(source),
          }
        }
        // ② 待总管审阅（needs_you + review.pending）——内部等待口径由 host 决定；按待裁渲染。
        case 'reviewPending':
          return {
            key: `review-pending-${id}`,
            kind: 'needsYou',
            label: t('attention.awaitingReview'),
            title,
            detail: t('attention.awaitingReview'),
            detailHidden: true,
            recommend: t('needsYou.awaitingReview.recommend'),
            requiredAction: t('needsYou.awaitingReview.action'),
            tone: C.info,
            actions: [],
            priority: 2,
            attentionKind: attentionKindOf(source),
          }
        // ③ 安装审批门——priority 0（最高）。
        //    G4-R2b 等强度补回：host 汇总行的 `title` 已是「安装门待批」短串（`needs-attention.js` 定值），
        //    而 C9b-2 口径要求门行**短标题含版本号**（链 id · 版本）⇒ 版本从 board 链行 `installGate`（只读）取，
        //    ⛔ 不在 client 猜（链行无门字段 ⇒ 只渲染 host title；不伪造版本）。五要素长文仍不进渲染路径。
        case 'installGate':
          return {
            key: `chain-install-gate-${chainId ?? id}`,
            kind: 'installGate',
            label: t('needsYou.installGate'),
            title: installGateShortTitleOf(id, title, installGateVersionOf(board, chainId)),
            detail: t('needsYou.installGate.detailPlain'),
            detailHidden: true,
            recommend: t('needsYou.installGate.recommend'),
            requiredAction: t('needsYou.installGate.action'),
            tone: C.warning,
            actions: [],
            priority: 0,
            attentionKind: attentionKindOf(source),
          }
        // ④ watchdog 告警（默认不计；仅 settings.watchdogPanelAlerts='shown' 时 host 才给行）——可 dismiss。
        case 'watchdog': {
          const alertKey = id
          return {
            key: `watchdog-${alertKey}`,
            kind: 'watchdog',
            label: t('attention.watchdog'),
            title,
            detail: '',
            detailHidden: true,
            recommend: t('needsYou.watchdog.recommend'),
            requiredAction: t('needsYou.watchdog.action'),
            tone: firstString(item.severity) === 'critical' ? C.error : C.warning,
            actions: alertKey !== '' ? [{ action: 'watchdog.dismiss', payload: { key: alertKey }, label: t('action.dismiss'), kind: 'default' }] : [],
            priority: firstString(item.severity) === 'critical' ? 1 : 2,
            attentionKind: attentionKindOf(source),
          }
        }
        // ⑤ 通告/暂停原因/链结算（info 告知）——「知道了」走 notice.clear（既有动作）。
        case 'notices': {
          const noticeId = firstString(item.noticeId) ?? id
          const createdAt = firstString(item.createdAt)
          return {
            key: `notice-${noticeId}`,
            kind: 'info',
            attentionKind: attentionKindOf(source),
            label: t('attention.notice'),
            title,
            detail: createdAt !== undefined ? t('needsYou.info.time', { time: formatClock(createdAt) }) : '',
            recommend: '—',
            requiredAction: t('needsYou.info.action'),
            tone: C.info,
            actions: [{ action: 'notice.clear', payload: { id: noticeId }, label: t('action.known'), kind: 'default' }],
            priority: 2,
          }
        }
        // ⑥ hold 家族（G4-R2a 并入聚合）：holdNextRing / rotateHold / 秘书 hold。
        //    文案与动作 = 与"链暂停/hold"同一套既有语义（放行=chain.start、停止=chain.stop），⛔ 不新增按钮。
        case 'holds': {
          const holdKind = firstString(item.holdKind) ?? ''
          const scopeChainId = chainId ?? (holdKind === 'secretaryHold' ? firstString(item.holdScope) === 'chain' ? id : undefined : undefined)
          const kindLabel = holdKind === 'holdNextRing'
            ? t('attention.holdNextRing')
            : (holdKind === 'rotateHold' ? t('attention.rotateHold') : t('attention.secretaryHold'))
          const isChainScoped = scopeChainId !== undefined
          return {
            key: `attention-hold-${holdKind}-${id}`,
            kind: 'pausedChain',
            label: kindLabel,
            title,
            detail: holdKind === 'holdNextRing'
              ? t('needsYou.holdNextRing.detail')
              : (holdKind === 'rotateHold' ? t('needsYou.rotateHold.detail') : t('needsYou.secretaryHold.detail')),
            detailHidden: true,
            recommend: t('needsYou.pausedChain.recommend'),
            requiredAction: t('needsYou.pausedChain.action'),
            tone: C.warning,
            actions: isChainScoped
              ? [
                { action: 'chain.start', payload: { chainId: scopeChainId }, label: t('action.resume'), kind: 'primary' },
                { action: 'chain.stop', payload: { chainId: scopeChainId }, label: t('action.stopChain'), kind: 'danger', confirm: t('action.confirm.stopChain') },
              ]
              : [],
            priority: 2,
            attentionKind: attentionKindOf(source),
          }
        }
        // 未登记的 source（未来 host 新增源）⇒ 不渲染（fail-soft；⛔ 不猜字段、⛔ 不伪造）。
        default:
          return undefined
      }
    }

    function progressText(chain) {
      // 早期环4（R3 附注①）：优先计划环数（progress.total），lazy 建票时 ticketIds 只到当前环。
      const progress = isObject(chain?.progress) ? chain.progress : undefined
      const cursor = Number.isFinite(chain?.cursor) ? chain.cursor : 0
      if (progress !== undefined && Number.isFinite(progress.total) && progress.total > 0) {
        return t('chains.progress', { cursor, total: progress.total })
      }
      const ids = asArray(chain.ticketIds ?? chain.tickets)
      const total = Math.max(ids.length, asArray(chain.tasks).length)
      return total > 0 ? t('chains.progress', { cursor, total }) : ''
    }

    /** 工单状态 → 中文标签（未知状态原样显示；早期环2：兼容 `needs_you(failed)` 组合串）。 */
    function statusLabel(status) {
      const raw = firstString(status) ?? '?'
      const match = /^([a-z_]+)\(([a-z-]+)\)$/.exec(raw)
      if (match !== null) return `${statusLabel(match[1])}（${reasonLabelOf(match[2])}）`
      const key = `status.${raw}`
      const label = t(key)
      return label === key ? String(status ?? '?') : label
    }

    /** 早期环2：needs_you reason → 中文标签（未知原样）。 */
    function reasonLabelOf(reason) {
      const raw = firstString(reason)
      if (raw === undefined) return ''
      const key = `needsYou.reason.${raw}`
      const label = t(key)
      return label === key ? raw : label
    }

    /**
     * 早期版本  + 早期环2：review.state='pending' 是"待总管审阅"（正常进行），
     * 不是"需要你"；只有确需用户的 needs_you（失败/中断/提问/未知）才算 attention。
     */
    function isReviewPending(ticket) {
      return firstString(ticket?.reviewState, ticket?.review?.state) === 'pending'
    }

    /** 早期环2：need-you reason（后端行带 needsYouReason；旧行无 ⇒ ''）。 */
    function needsYouReasonOf(row) {
      return firstString(row?.needsYouReason, row?.needsYou?.reason) ?? ''
    }

    /** 工单状态标签：内部等待优先「等待xx完成中」；审阅 pending ⇒「待总管审阅」；needs_you ⇒ 状态 + reason。 */
    function ticketStatusLabel(ticket) {
      const waitText = waitTextOf(firstString(ticket?.waitKind))
      if (waitText !== undefined) return waitText
      const status = firstString(ticket?.status) ?? '?'
      if (isReviewPending(ticket)) return t('status.reviewPending')
      // 早期环3 [design-card §C.8]：统一暂停展示 —— paused 显示「已暂停（原状态 X）」；
      // 在飞执行者已收到暂停请求（pauseRequestedAt，尚未冻结）⇒「暂停中（等当前步完成）」。
      if (status === 'paused') {
        const from = firstString(ticket?.pausedFrom)
        return from !== undefined ? `${t('board.row.paused')}（${t('status.paused')} · ${statusLabel(from)}）` : t('board.row.paused')
      }
      if (status === 'running' && firstString(ticket?.pauseRequestedAt) !== undefined) {
        return `${t('status.running')}（${t('status.pausing')}）`
      }
      if (status === 'needs_you') {
        const reason = needsYouReasonOf(ticket)
        if (reason !== '') return `${t('status.needs_you')}（${reasonLabelOf(reason)}）`
      }
      return statusLabel(status)
    }

    /** 链状态标签：内部等待（总管处理中）⇒「等待总管处理完成中」；paused 带原因；needs_you 带 reason。 */
    function chainStatusText(chain) {
      const waitText = waitTextOf(firstString(chain?.waitKind))
      if (waitText !== undefined) return waitText
      const status = firstString(chain?.status) ?? '?'
      if (status === 'paused') {
        const pauseReason = firstString(chain?.pauseReason)
        if (pauseReason !== undefined) {
          const key = `chain.pause.${pauseReason}`
          const label = t(key)
          return `${chainLabel('paused')}（${label === key ? pauseReason : label}）`
        }
      }
      if (status === 'needs_you') {
        const reason = needsYouReasonOf(chain)
        if (reason !== '') return `${chainLabel('needs_you')}（${reasonLabelOf(reason)}）`
      }
      return chainLabel(status)
    }

    /** 工单过滤键：review_pending 单列（与「需要你」区分），其余=status。 */
    function ticketFilterKey(ticket) {
      return isReviewPending(ticket) ? 'review_pending' : (firstString(ticket?.status) ?? 'unknown')
    }
    function chainLabel(status) {
      const key = `chain.${status}`
      const label = t(key)
      return label === key ? String(status ?? '?') : label
    }
    function routeLabel(route) {
      if (route === undefined || route === null || route === '') return '—'
      const key = `route.${route}`
      const label = t(key)
      return label === key ? String(route) : label
    }

    // 早期版本 / F9-E E2：followups「推荐待办」版块退役（只读文案表/渲染函数一并删除）。
    /** token 数字显示（有限数 ⇒ 千分位；否则 0，绝不显示 NaN）。 */
    function tokenText(value) {
      return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0'
    }

    /**
     * 早期版本 / 0.6.30：面板「总 token」显示口径（cost 快照 → 文本行数组）。
     *
     * 用户样例 5 项：`总 Token 用量 X tok / 缓存命中 Y% / 未缓存输入 Z tok / 缓存读取 W tok / 输出 V tok`；
     * 可选第二行：`工作区合计：X tok（N 个会话）`；取不到 ⇒ `总 token：不可得（reason）`（不估算、不造假）。
     * 「部分成功」= 会话用量有但工作区合计 partial，或反之 ⇒ 显示可用的部分 + 如实 note。
     */
    function costLinesOf(costView) {
      if (!isObject(costView)) return []
      const lines = []
      const usage = isObject(costView.sessionUsage) ? costView.sessionUsage : undefined
      const totals = isObject(usage?.totals) ? usage.totals : undefined
      if (usage?.available === true && isObject(totals)) {
        const parts = [
          t('cost.totalUsage', { tokens: tokenText(totals.totalTokens) }),
          Number.isFinite(usage.cacheHitPercent) ? t('cost.cacheHit', { percent: usage.cacheHitPercent }) : undefined,
          t('cost.uncachedInput', { tokens: tokenText(totals.uncachedInputTokens) }),
          t('cost.cacheRead', { tokens: tokenText(totals.cacheReadTokens) }),
          t('cost.output', { tokens: tokenText(totals.outputTokens) }),
        ].filter((part) => typeof part === 'string' && part !== '')
        lines.push(parts.join(' / '))
      } else if (costView.available === true) {
        // 旧 state.tickets 兜底口径（兼容旧 host/旧 state；只如实显示总数）。
        lines.push(t('cost.total', { tokens: tokenText(costView.totalTokens) }))
        if (typeof costView.note === 'string' && costView.note !== '') lines.push(costView.note)
      } else {
        lines.push(t('cost.unavailable', { reason: firstString(costView.reason) ?? 'session-usage-unavailable' }))
      }
      const workspaceTotals = isObject(costView.workspaceTotals) ? costView.workspaceTotals : undefined
      if (workspaceTotals !== undefined
        && (workspaceTotals.available === true || workspaceTotals.ok === true)
        && Number.isFinite(workspaceTotals.totalTokens)) {
        lines.push(t('cost.workspaceTotal', {
          tokens: tokenText(workspaceTotals.totalTokens),
          sessions: Number.isFinite(workspaceTotals.sessionCount) ? workspaceTotals.sessionCount : 0,
        }))
      } else if (isObject(workspaceTotals) && workspaceTotals.partial === true && typeof workspaceTotals.note === 'string' && workspaceTotals.note !== '') {
        lines.push(workspaceTotals.note)
      }
      return lines
    }


    // -----------------------------------------------------------------------
    // HTTP 层（同源 fetch；错误一律转成 {ok:false,...}，不抛）
    // -----------------------------------------------------------------------
    const jsonHeaders = { accept: 'application/json', 'content-type': 'application/json' }

    async function request(url, options) {
      try {
        if (typeof fetch !== 'function') return { ok: false, code: 'no-fetch', message: '当前环境没有 fetch（DSH Web 客户端应提供）' }
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        const timer = controller !== undefined ? setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, REQUEST_TIMEOUT_MS) : undefined
        let response
        try {
          response = await fetch(url, {
            credentials: 'same-origin',
            ...options,
            ...(controller !== undefined ? { signal: controller.signal } : {}),
          })
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        const text = await response.text()
        let data = null
        if (text !== '') {
          try { data = JSON.parse(text) } catch { data = { raw: text.slice(0, 2000) } }
        }
        const message = firstString(isObject(data) ? data.message : undefined, isObject(data) ? data.error : undefined)
        if (!response.ok) {
          return { ok: false, code: `http-${response.status}`, status: response.status, message: message ?? `HTTP ${response.status}`, data }
        }
        return { ok: true, status: response.status, data }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? 'network error')
        return { ok: false, code: 'network', message }
      }
    }

    /**
     * 早期版本：把当前会话 id 带进看板 API —— 看板数据必须与
     * "发起请求的会话"的工作区绑定（按用户要求）
 * 拿不到会话 id 就不带 ⇒ 后端回退旧全局行为（兼容脚本）。
     */
    function withSessionQuery(url, sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (id === '') return url
      return `${url}${url.includes('?') ? '&' : '?'}sessionId=${encodeURIComponent(id)}`
    }

    /** 依次尝试候选前缀；返回成功时的 base（其他调用复用）。 */
    async function resolveBase(sessionId) {
      for (const base of FALLBACK_BASES) {
        const result = await request(withSessionQuery(`${base}/board`, sessionId), { method: 'GET', headers: { accept: 'application/json' } })
        if (result.ok) return { base, board: result.data, result }
        // 只有 404/405 才换个前缀再试；其它错误（500/网络）说明后端已在那里，直接返回
        if (result.code !== 'http-404' && result.code !== 'http-405' && result.code !== 'http-501') return { base, board: undefined, result }
      }
      return { base: FALLBACK_BASES[0], board: undefined, result: { ok: false, code: 'backend-unavailable', message: '后端未就绪（GET /superagent/api/board 无响应）' } }
    }

    async function fetchBoard(base, sessionId) {
      const result = await request(withSessionQuery(`${base}/board`, sessionId), { method: 'GET', headers: { accept: 'application/json' } })
      return result.ok ? { ok: true, board: normalizeBoard(result.data) } : result
    }

    // 早期版本：设置 UI 已移除（设置段不再渲染）；GET/POST /settings 的
    // 客户端调用一并删除，后端 API 保留（loadSettings/saveSettings 仍可被脚本/其它客户端使用）。
    // 早期版本 [任务单 A]：若其它客户端/脚本要写设置，POST body 同样带 `sessionId`（后端按会话解析工作区）。

    async function postAction(base, action, payload, sessionId) {
      const safePayload = isObject(payload) ? payload : {}
      const body = { action, payload: safePayload, ...safePayload, ...(typeof sessionId === 'string' && sessionId.trim() !== '' ? { sessionId: sessionId.trim() } : {}) }
      const result = await request(`${base}/action`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) })
      if (!result.ok) return result
      const data = isObject(result.data) ? result.data : {}
      return { ok: true, message: firstString(data.message), data }
    }

    // 早期版本 R2 [H4]：R3 引入的 `postSettings`（面板 /settings 写路径）已**移除** —— 面板只读，不调用 settings POST；
    // 后端 `POST /superagent/api/settings` API 保留给脚本/其它客户端（早期版本口径不变，见 board.js loadSettings/saveSettings）。

    // -----------------------------------------------------------------------
    // 小部件（无状态）
    // -----------------------------------------------------------------------
    function Tag({ text, tone }) {
      return h('span', { style: { ...S.tag, ...(tone !== undefined ? { color: tone, borderColor: tone } : {}) } }, text)
    }

    function Button({ label, onClick, disabled, kind }) {
      const style = kind === 'danger' ? S.btnDanger : kind === 'primary' ? S.btnPrimary : S.btn
      return h('button', {
        type: 'button',
        style: { ...style, opacity: disabled ? 0.5 : 1, cursor: disabled ? 'default' : 'pointer' },
        disabled: disabled === true,
        onClick: disabled === true ? undefined : onClick,
      }, label)
    }

    function SectionHead({ title, note, extra }) {
      return h('div', { style: S.sectionHead },
        h('h3', { style: S.sectionTitle }, title),
        note !== undefined ? h('span', { style: S.muted }, note) : null,
        extra !== undefined ? h('span', { style: S.grow }) : null,
        extra ?? null,
      )
    }

    /**
     * 早期版本 「需要你做什么」区（表格 + 默认折叠 + 只显前 3 条 + 手动展开记忆）。
     *
     * 列 = # / 待确认 / 我的推荐 / 所需操作；排序优先级（安装审批门 > 待裁定 > 其它 needsUser）由
     * attentionRowsOf（host 聚合行投影）产出顺序保证。**无事项时整块隐藏**（Board 不渲染）；纯展示，操作仍走对话/既有按钮。
     */
    function NeedsYouPanel({ items, expanded, onToggle, doneCount, busy, onAction }) {
      const all = asArray(items).filter(isObject)
      if (all.length === 0) return null
      const shown = expanded === true ? all : all.slice(0, 3)
      const cell = S.tdMuted
      // 2026-12-02 用户看板 D2：三类条目类标（info=告知 / decision=待裁 / action=待操作）。
      const kindOfItem = (item) => (item.attentionKind === 'info' || item.attentionKind === 'decision' || item.attentionKind === 'action'
        ? item.attentionKind
        : 'decision')
      const kindToneOf = (kind) => (kind === 'info' ? C.info : (kind === 'decision' ? C.warning : C.success))
      const rows = shown.map((item, index) => h('tr', { key: item.key ?? `needs-you-${index}` },
        h('td', { style: cell }, String(index + 1)),
        h('td', { style: S.td },
          h('div', { style: S.row },
            h(Tag, { text: t(`needsYou.kind.${kindOfItem(item)}`), tone: kindToneOf(kindOfItem(item)) }),
            h(Tag, { text: item.label ?? '?', tone: item.tone }),
            // 早期版本 C9b-2：极短来源徽标（≤12；如 早期版本 / C-012），**不拼接完整链标题**。
            typeof item.badge === 'string' && item.badge !== '' ? h(Tag, { text: item.badge }) : null,
            // 早期版本 C9：短标题 + `title` 悬浮全文（长文留 detail；不展开刷屏）。
            h('p', { style: { ...S.itemTitle, ...S.grow, margin: 0 }, ...(item.titleFull !== undefined ? { title: item.titleFull } : {}) }, item.title ?? '—'),
          ),
          // 早期版本 C9b：告警/attention/escalation 行只渲染短标题；带 `detailHidden` 的长文
          // （message/建议/key 原文）默认隐藏、不进入渲染节点 —— 原文仍在 attentionRowsOf 产出的 item.detail 里供工具/接口查询。
          item.detail !== undefined && item.detail !== '' && item.detailHidden !== true
            ? h('p', { style: { ...S.itemMeta, margin: '2px 0 0 0' } }, item.detail)
            : null,
        ),
        h('td', { style: cell }, item.recommend ?? '—'),
        h('td', { style: cell },
          item.requiredAction ?? '—',
          // 早期版本 C10 ⑳：可操作条目（如 watchdog 告警 dismiss）在看板直接给按钮。
          Array.isArray(item.actions) && item.actions.length > 0 && typeof onAction === 'function'
            ? h('div', { style: { ...S.row, marginTop: 3 } },
              ...item.actions.slice(0, 3).map((action) => h(Button, {
                key: `${item.key ?? index}-${action.action}`,
                label: action.label,
                kind: action.kind,
                disabled: busy !== undefined,
                onClick: () => onAction(action),
              })))
            : null,
        ),
      ))
      return h('div', { style: S.section, 'data-superagent-needs-you': 'm30' },
        h(SectionHead, {
          title: t('needsYou.title'),
          note: expanded === true ? t('needsYou.count', { n: all.length }) : t('needsYou.more', { n: all.length, shown: Math.min(3, all.length) }),
          // 2026-12-02 用户：「need you 右上角有个整理按钮，把那个按钮做成清空所有告知。现在时间长了告知有点刷屏。」
          // ⇒ 原「整理」（panel.tidy，移出 stale/已办结）替换为「清空告知」（notice.clear 无 id = 全清，只动 notices.json）。
          // ⛔ 不动 panel.tidy 的后端 action（仍可用），只是面板入口改为用户要的那个。
          extra: typeof onAction === 'function'
            ? h(Button, {
              label: t('needsYou.clearNotices'),
              kind: 'default',
              disabled: busy !== undefined,
              onClick: () => onAction({ action: 'notice.clear', label: t('needsYou.clearNotices') }),
            })
            : null,
        }),
        // 2026-12-02 用户截图反馈：4 列均分宽度 ⇒ 「项」列被挤成每行 1–2 字的竖条、右侧大片留白。
        // 修法：tableLayout fixed + 前三列定宽、**「项」列吃掉剩余宽度**（widthMin 保证长文有地儿折行）。
        h('table', { style: { ...S.table, tableLayout: 'fixed' } },
          h('colgroup', null,
            h('col', { style: { width: '2.5em' } }),
            h('col', null),
            h('col', { style: { width: '12em' } }),
            h('col', { style: { width: '10em' } }),
          ),
          h('thead', null, h('tr', null,
            h('th', { style: S.th }, t('needsYou.col.index')),
            h('th', { style: S.th }, t('needsYou.col.item')),
            h('th', { style: S.th }, t('needsYou.col.recommend')),
            h('th', { style: S.th }, t('needsYou.col.action')),
          )),
          h('tbody', null, ...rows),
        ),
        all.length > 3
          ? h('div', { style: S.row },
            h(Button, {
              label: expanded === true ? t('needsYou.collapse') : t('needsYou.expand'),
              onClick: () => onToggle(expanded !== true),
            }),
          )
          : null,
      )
    }

    // 早期版本 C9b-2：**死代码最小删除**——原 `AttentionCard`
    // （旧 早期版本版卡片渲染器）全仓 grep 零引用（仅定义处），且渲染路径**不认** `detailHidden`
    // （会把长文 detail 直接渲染），与「待你裁定/面板只短标题、长文不进渲染」口径冲突 ⇒ 删除；
    // 唯一在用的渲染器是上方 `NeedsYouPanel`（已同步短标题 + badge + detailHidden）。删前 grep 0 引用、
    // 删后全量测试绿（m42 有零引用断言）。

    /**
     * 工单表格（窄侧栏：四列 + 标题换行；按状态筛选；>10 条放进滚动区）。
     *
     * 早期版本：`showDone` 默认 false ⇒ 只显示非终态工单
     * （queued/running/needs_you），状态 chip 也只列这些；打开后显示全部（含 done/stopped/failed/interrupted）。
     */
    function TicketTable({ tickets, busy, onAction, statusFilter, onStatusFilter, showDone, onOpenSession, abandonedExpanded, onToggleAbandoned }) {
      if (tickets.length === 0) return h('p', { style: S.note }, t('tickets.empty'))
      // 早期版本 / F9-C R2：**废弃（abandoned）默认折叠区（可展开）+ 筛选**——
      // 废弃行从常规列表拆出（默认只显示折叠标题）；状态 chip 增「已废弃 N」可筛。非废弃行渲染逐字不变。
      const { abandoned: abandonedRows, base: baseRows } = splitAbandonedRows(tickets)
      const visible = showDone === true
        ? baseRows
        : baseRows.filter(ticket => TICKET_OPEN_STATUSES.includes(firstString(ticket.status) ?? 'unknown'))
      // 全部终态且无废弃行：回退既有 hiddenDone 小字（既有语义逐字不变；有废弃行时保留下方折叠区入口）。
      if (visible.length === 0 && abandonedRows.length === 0) return h('p', { style: S.note }, t('tickets.hiddenDone'))
      // chip 过滤可能指向"已被隐藏的终态" ⇒ 回落 all，避免空表假象；`abandoned` chip 只指向折叠区行。
      const filterFallback = statusFilter === ABANDONED_STATUS
        ? (abandonedRows.length > 0 ? ABANDONED_STATUS : 'all')
        : statusFilter
      const effectiveFilter = filterFallback === 'all' || filterFallback === ABANDONED_STATUS || visible.some(ticket => (firstString(ticket.status) ?? 'unknown') === filterFallback)
        ? filterFallback
        : 'all'
      const counts = new Map()
      const order = []
      for (const ticket of visible) {
        const status = ticketFilterKey(ticket)
        if (!counts.has(status)) {
          counts.set(status, 0)
          order.push(status)
        }
        counts.set(status, counts.get(status) + 1)
      }
      const filtered = effectiveFilter === ABANDONED_STATUS
        ? abandonedRows
        : (effectiveFilter === 'all' ? visible : visible.filter((ticket) => ticketFilterKey(ticket) === effectiveFilter))
      const renderRow = (ticket, index) => {
        const id = ticketIdOf(ticket)
        const status = firstString(ticket.status) ?? '?'
        const title = firstString(ticket.title, id) ?? '—'
        const created = firstString(ticket.createdAt, ticket.startedAt)
        const updated = firstString(ticket.updatedAt, ticket.endedAt, created)
        // 与后端 tickets.RETRYABLE_STATUS 对齐：done/needs_you（旧失败族读时归一为 needs_you；
        // R2：stopped 已删，paused 走 resume 不走 retry）；
        // 废弃（abandoned）⛔ 不可 retry/stop（误废只能走 abandon 工具 action=restore）。
        const canRetry = ['done', 'needs_you'].includes(status)
        // 早期版本：待总管审阅期间不给"停止"（避免误停审阅中的工单）；审阅 pending 只读展示。
        const canStop = ['queued', 'running', 'paused', 'needs_you'].includes(status) && !isReviewPending(ticket)
        return h('tr', { key: id ?? `row-${index}` },
          h('td', { style: S.td },
            h('p', { style: { ...S.itemTitle, margin: 0 } }, title),
            h('p', { style: { ...S.itemMeta, margin: 0 } }, `${id ?? '?'}${ticket.route ? ` · ${routeLabel(ticket.route)}` : ''}`),
            // 早期版本 chainA-r2 / A2：触发态行内标记（服务端 board 行投影；建票=已触发 / running=进行中 /
            // 排队=已触发·排队中；⛔ client 不二次派生）。
            ticketTriggerLine(ticket),
            // 早期版本 [任务单 B]：行内活动徽标（运行中 9m · 执行者 [worker-…] / 待总管审阅 / 排队中）。
            ticketActivityLine(ticket, onOpenSession),
            (canRetry || canStop) ? h('div', { style: { ...S.row, marginTop: 3 } },
              canRetry ? h(Button, { label: t('action.retry'), kind: 'primary', disabled: busy !== undefined, onClick: () => onAction({ action: 'ticket.retry', payload: { ticketId: id } }) }) : null,
              canStop ? h(Button, { label: t('action.stop'), kind: 'danger', disabled: busy !== undefined, onClick: () => onAction({ action: 'ticket.stop', payload: { ticketId: id }, confirm: t('action.confirm.stop') }) }) : null,
            ) : null,
          ),
          h('td', { style: S.tdMuted }, h(Tag, { text: ticketStatusLabel(ticket), tone: statusTone(isReviewPending(ticket) ? 'scheduled' : status) })),
          h('td', { style: S.tdMuted }, routeLabel(ticket.route)),
          h('td', { style: S.tdMuted }, ['done', 'needs_you', ABANDONED_STATUS].includes(status) ? formatClock(ticket.endedAt ?? ticket.lastEndedAt ?? updated) : elapsedSince(created)),
        )
      }
      const renderTable = (list) => h('div', { style: list.length > TICKET_SCROLL_LIMIT ? S.scrollArea : null },
        h('table', { style: S.table },
          h('thead', null, h('tr', null,
            h('th', { style: S.th }, t('tickets.title.col')),
            h('th', { style: S.th }, t('tickets.status.col')),
            h('th', { style: S.th }, t('tickets.route.col')),
            h('th', { style: S.th }, t('tickets.elapsed.col')),
          )),
          h('tbody', null, ...list.map(renderRow)),
        ))
      const tabs = [
        ['all', t('tickets.filter.all'), visible.length],
        ...order.map((status) => [status, status === 'review_pending' ? t('status.reviewPending') : statusLabel(status), counts.get(status)]),
        // 早期版本 / F9-C R2：废弃筛选项（点击=只看折叠区内废弃行；计数=全部废弃行）。
        ...(abandonedRows.length > 0 ? [[ABANDONED_STATUS, statusLabel(ABANDONED_STATUS), abandonedRows.length]] : []),
      ]
      // 「已废弃」折叠区（默认收起；localStorage 记忆）。筛选到 abandoned 时由主表呈现，不再重复折叠区。
      const abandonedSection = abandonedRows.length > 0 && effectiveFilter !== ABANDONED_STATUS
        ? h('div', { key: 'abandoned-tickets', style: { marginTop: 8, paddingTop: 6, borderTop: `1px solid ${C.border}` }, 'data-superagent-abandoned-section': 'tickets' },
          h('button', {
            key: 'abandoned-toggle',
            type: 'button',
            style: S.link,
            'aria-expanded': abandonedExpanded === true ? 'true' : 'false',
            onClick: () => { if (typeof onToggleAbandoned === 'function') onToggleAbandoned() },
          }, t(abandonedExpanded === true ? 'abandoned.collapse' : 'abandoned.expand', { n: abandonedRows.length })),
          abandonedExpanded === true ? h('div', { style: { marginTop: 4 }, 'data-superagent-abandoned-list': 'tickets' }, renderTable(abandonedRows)) : null,
        )
        : null
      return h('div', null,
        h('div', { style: S.filterRow },
          h('span', { style: S.filterLabel }, t('tickets.filter.label')),
          ...tabs.map(([key, label, count]) => h('button', {
            key,
            type: 'button',
            style: { ...S.filterChip, ...(effectiveFilter === key ? S.filterChipActive : null) },
            onClick: () => onStatusFilter(key),
          }, `${label} ${count}`)),
        ),
        filtered.length === 0
          ? h('p', { style: S.note }, t('tickets.filter.none'))
          : renderTable(filtered),
        abandonedSection,
      )
    }

    /** 早期版本：读/写链展开状态（localStorage 记忆；不可用 ⇒ 仅内存）。 */
    function readChainExpandState() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return []
        const raw = window.localStorage.getItem(CHAIN_EXPAND_STORAGE_KEY)
        if (typeof raw !== 'string' || raw === '') return []
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []
      } catch {
        return []
      }
    }
    function writeChainExpandState(ids) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return
        window.localStorage.setItem(CHAIN_EXPAND_STORAGE_KEY, JSON.stringify((Array.isArray(ids) ? ids : []).slice(0, 200)))
      } catch {
        /* localStorage 不可用 ⇒ 仅本会话内存记忆 */
      }
    }

    /**
     * 早期版本：
     * 链列表 —— 默认收起（只保留标题/状态/进度/活动行/操作）；点「▸ 展开」显示逐环明细。
     * 展开状态 localStorage 记忆；进度用**计划环数**（`progress.cursor/total`，如 0/2、1/2）。
     */
    function ChainList({ chains, busy, onAction, showDone, onOpenSession, expandedIds, onToggleExpand, abandonedExpanded, onToggleAbandoned, ticketList }) {
      // 早期版本：展开状态由 Board 持有（localStorage 记忆）；本组件保持无 hooks
      // （m14 渲染 shim 只支持顶层 Board 的 hooks，嵌套组件必须无 hooks）。
      const expandedList = Array.isArray(expandedIds) ? expandedIds : []
      const toggleExpanded = (chainId) => {
        if (typeof chainId !== 'string' || chainId === '') return
        if (typeof onToggleExpand === 'function') onToggleExpand(chainId)
      }
      if (chains.length === 0) return h('p', { style: S.note }, t('chains.empty'))
      // 早期版本 / F9-C R2：废弃（abandoned）链默认折叠区（可展开）；非废弃链过滤/渲染逐字不变。
      const { abandoned: abandonedRows, base: baseRows } = splitAbandonedRows(chains)
      const visible = showDone === true
        ? baseRows
        : baseRows.filter(chain => CHAIN_OPEN_STATUSES.includes(firstString(chain.status) ?? 'unknown'))
      // 早期版本：不再渲染「已隐藏 N 条」空态提示；全部终态时列表正常为空（废弃区仍可展开查看）。
      if (visible.length === 0 && abandonedRows.length === 0) return h('p', { style: S.note }, t('chains.hiddenDone'))
      // R5 / G3a（任务链父单折叠）：折叠段读父单票面状态 ⇒ 从 board 快照票表行取（只读；缺行 ⇒ 不显示状态，不伪造）。
      const ticketRows = asArray(ticketList).filter(isObject)
      const renderRound = (chainId, task, total) => {
        const gate = isObject(task.gate) ? task.gate : undefined
        const workerId = firstString(task.workerSessionId)
        const started = firstString(task.startedAt)
        const ended = firstString(task.endedAt)
        const timing = ended !== undefined
          ? `${formatClock(started)} → ${formatClock(ended)}`
          : (started !== undefined ? `${formatClock(started)} · ${t('running.elapsed', { elapsed: formatDuration(Math.max(0, Date.now() - (Date.parse(started) || Date.now()))) })}` : '—')
        const gateText = gate !== undefined
          ? `${t('chains.round.gate')}：${gate.state === 'pending' ? t('chains.gate.pending') : t('chains.gate.approved')}${firstString(gate.version) !== undefined ? ` · ${gate.version}` : ''}`
          : undefined
        return h('div', { key: `round-${chainId}-${task.index}`, style: S.item },
          h('div', { style: S.row },
            h('p', { style: { ...S.itemTitle, ...S.grow } }, `${t('chains.round', { index: task.index, total })}${task.title !== undefined && task.title !== null ? ` · ${task.title}` : ''}`),
            h(Tag, { text: roundStatusLabel(task.status), tone: statusTone(String(task.status ?? '')) }),
          ),
          h('p', { style: S.itemMeta }, `${t('chains.round.ticket')}：${firstString(task.ticketId) ?? '—'}${workerId !== undefined ? ` · ${t('chains.round.worker')}：` : ''}`),
          workerId !== undefined ? h('p', { style: S.activityLine, margin: 0 }, sessionLink(workerId, onOpenSession, `round-worker-${chainId}-${task.index}`)) : null,
          h('p', { style: S.itemMeta }, `${t('chains.round.timing')}：${timing}`),
          firstString(task.deliverySummary) !== undefined
            ? h('p', { style: S.itemMeta }, `${t('chains.round.delivery')}：${String(task.deliverySummary).slice(0, 200)}`)
            : null,
          gateText !== undefined ? h('p', { style: S.itemMeta }, gateText) : null,
        )
      }
      /**
       * R5 / G3a（概念收敛 · 任务链父单折叠）：展开区顶部只读「链入口」段。
       *
       * 数据源 = board 链行 `parent`（`{ticketId, fold:'chain', listed:false, badge, display}`，
       * 由 `host/display-terms.js#chainParentFoldOf` 派生；⛔ 不是新账本字段）。
       * - 父单**不单列为任务**（工单模块只列顶层执行单元，见 `isTaskTicketRow`），这里只留历史入口；
       * - 旧服务端无 `parent` ⇒ 返回 null（渲染树逐字不变）；
       * - 只读：无按钮、不改账本、不改计数。
       */
      const renderChainParent = (chain, chainId, ticketRows) => {
        const parent = isObject(chain.parent) ? chain.parent : undefined
        const ticketId = parent === undefined ? undefined : firstString(parent.ticketId)
        if (ticketId === undefined) return null
        // 状态以票表行为准（父单已转化 ⇒ 读视图 done）；票行缺失（旧服务端只给链行）⇒ 不伪造状态。
        const parentRow = asArray(ticketRows).find((row) => isObject(row) && ticketIdOf(row) === ticketId)
        const status = parentRow === undefined ? undefined : firstString(parentRow.status)
        return h('div', { key: `parent-${chainId ?? '?'}`, 'data-superagent-chain-parent': 'r5', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          h('div', { style: S.row },
            h(Tag, { text: t('chains.parents') }),
            h('p', { style: { ...S.itemMeta, ...S.grow } }, firstString(parent.display) ?? t('chains.parent.note')),
            status !== undefined ? h(Tag, { text: ticketStatusLabel({ status }), tone: statusTone(status) }) : null,
          ),
          h('p', { style: S.itemMeta }, `${t('chains.parent.ticket')}：${ticketId} · ${t('chains.parent.history')}`),
        )
      }
      const renderDetail = (chain, chainId, ticketRows) => {
        const tasks = asArray(chain.tasks).filter(isObject)
        const progress = isObject(chain.progress) ? chain.progress : undefined
        const gate = isObject(chain.installGate) ? chain.installGate : undefined
        const cleanup = isObject(chain.cleanupLite) ? chain.cleanupLite : undefined
        const parentBlock = renderChainParent(chain, chainId, ticketRows)
        return h('div', { key: `detail-${chainId ?? '?'}`, style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, paddingTop: 6, borderTop: `1px solid ${C.border}` } },
          parentBlock,
          progress !== undefined && Number.isFinite(progress.total) && progress.total > 0
            ? h('p', { style: S.muted }, t('chains.progress.planned', {
              total: progress.total,
              // R2（进度口径）：文案改「已做 {done} / 共有 {total}」⇒ `done` 用 board `progress.done`
              // （`board.js` doneRounds，票状态已 done 的环数）；旧服务端无 done ⇒ 回退 cursor-1 口径（下限 0）。
              done: Number.isFinite(progress.done) ? progress.done : Math.max(0, (Number.isFinite(progress.cursor) ? progress.cursor : 1) - 1),
              remaining: Number.isFinite(progress.remaining) ? progress.remaining : Math.max(0, progress.total - (progress.cursor ?? 1)),
            }))
            : null,
          ...tasks.map((task) => renderRound(chainId, task, tasks.length)),
          tasks.length === 0 ? h('p', { style: S.note }, t('chains.units.empty')) : null,
          gate !== undefined
            ? h('p', { style: S.itemMeta }, `${t('chains.round.gate')}：${gate.state === 'pending' ? t('chains.gate.pending') : t('chains.gate.approved')}${firstString(gate.version) !== undefined ? ` · ${gate.version}` : ''}${firstString(gate.sha16) !== undefined ? ` · sha16=${gate.sha16}` : ''}${firstString(gate.requestedAt) !== undefined ? ` · ${formatClock(gate.requestedAt)}` : ''}`)
            : null,
          cleanup !== undefined
            ? h('p', { style: S.muted }, `清理：${formatClock(cleanup.at)}${cleanup.compression !== null && cleanup.compression !== undefined ? ` · 压缩 ${cleanup.compression}` : ''}`)
            : null,
        )
      }
      const renderChain = (chain, index, ticketRows) => {
        const id = chainIdOf(chain)
        const status = firstString(chain.status) ?? '?'
        const title = firstString(chain.title, id) ?? '—'
        const plan = isObject(chain.plan) ? chain.plan : undefined
        const planFile = plan !== undefined && typeof plan.file === 'string' ? plan.file.split(/[\\/]/).pop() : undefined
        const step = isObject(chain.currentStep) ? chain.currentStep : undefined
        const planLabel = planFile !== undefined
          ? `计划：${planFile}${step !== undefined ? ` · 第 ${step.index}/${step.total} 步` : ''}`
          : undefined
        const expanded = typeof id === 'string' && expandedList.includes(id)
        const progress = isObject(chain.progress) ? chain.progress : undefined
        const progressLabel = progress !== undefined && Number.isFinite(progress.total) && progress.total > 0
          ? t('chains.progress.planned', {
            total: progress.total,
            // R2（进度口径）：已做 = `progress.done`（board doneRounds）；缺该字段（旧服务端）⇒ cursor-1 回退。
            done: Number.isFinite(progress.done) ? progress.done : Math.max(0, (Number.isFinite(progress.cursor) ? progress.cursor : 1) - 1),
            remaining: Number.isFinite(progress.remaining) ? progress.remaining : Math.max(0, progress.total - (progress.cursor ?? 1)),
          })
          : progressText(chain)
        const pausedReason = firstString(chain.pausedReason)
        // 早期版本 / 0.6.35 Ring1 A②：host 给出短标签时优先渲染
        // （hold-next-ring ⇒「待 lead 放行」）；无标签回退 pausedReason 原文（其它原因行为不变）。
        const pausedReasonLabel = firstString(chain.pausedReasonLabel) ?? pausedReason
        // R3（展示层收口）：链卡**标题行**也带纯 `x/N`（复用既有 `board.row.chainStep` 文案，⛔ 不造新名词）。
        // 数字与 `progressLabel`（`chains.progress.planned`，逐字不变）**同源同值**：total/cursor 用同一判据
        // （`progress.total > 0` 优先，回退 `currentStep`/`ticketCount`；cursor 缺省 1）；判据不可得 ⇒ 不渲染。
        const chainStepTagText = (() => {
          const stepTotal = (() => {
            if (progress !== undefined && Number.isFinite(progress.total) && progress.total > 0) return progress.total
            if (step !== undefined && Number.isFinite(step.total) && step.total > 0) return step.total
            return Number.isFinite(chain.ticketCount) ? chain.ticketCount : undefined
          })()
          if (stepTotal === undefined || !(stepTotal > 0)) return undefined
          const cursor = Number.isFinite(chain.cursor) ? chain.cursor : (Number.isFinite(progress?.cursor) ? progress.cursor : 0)
          return t('board.row.chainStep', { index: Math.min(cursor + 1, stepTotal), total: stepTotal })
        })()
        // R5 / G3a（任务链父单折叠）：父单不单列 ⇒ 链行标「链入口」徽标（收起态也可见，历史入口有据）。
        // 文案取 i18n `chains.parents`（词表单一来源片段；host 侧 parent 字段只作**存在性**判据）。
        // 无父单 / 旧服务端无 `parent` ⇒ 不渲染徽标（逐字回退）。
        const hasParentEntry = isObject(chain.parent) && firstString(chain.parent.ticketId) !== undefined
        return h('div', { key: id ?? index, style: index === 0 ? S.itemFirst : S.item },
          h('div', { style: S.row },
            h('button', {
              key: `toggle-${id ?? index}`,
              type: 'button',
              style: S.link,
              title: expanded ? t('chains.collapse') : t('chains.expand'),
              onClick: (event) => {
                try { event?.stopPropagation?.() } catch { /* ignore */ }
                toggleExpanded(id)
              },
            }, expanded ? t('chains.collapse') : t('chains.expand')),
            h('p', { style: { ...S.itemTitle, ...S.grow } }, title),
            hasParentEntry ? h(Tag, { text: t('chains.parents') }) : null,
            chainStepTagText !== undefined ? h(Tag, { text: chainStepTagText }) : null,
            h(Tag, { text: chainStatusText(chain), tone: statusTone(status) }),
          ),
          h('p', { style: S.itemMeta }, `${id ?? '?'}${progressLabel ? ` · ${progressLabel}` : ''} · ${formatClock(chain.updatedAt)}`),
          // 暂停原因在收起/展开都可见（安装门/中断/待总管处理等）。
          pausedReason !== undefined ? h('p', { style: { ...S.itemMeta, color: C.warning } }, t('chains.pausedReason', { reason: pausedReasonLabel })) : null,
          // 早期版本 [任务单 B]：链行内活动行（环 n/N · 执行者 … 已运行 … + 总管/执行者可点击跳转）。
          chainActivityLine(chain, onOpenSession),
          // 链行元数据漂移提示（服务端投影；环票与环任务不一致时提示以任务正文为准）。
          chainMetaDriftLine(chain),
          planLabel !== undefined
            ? h('p', { style: S.itemMeta }, `${planLabel}${step?.title ? ` · ${step.title}` : ''}`)
            : null,
          h('div', { style: S.row },
            status === 'paused' ? h(Button, { label: t('action.resume'), kind: 'primary', disabled: busy !== undefined, onClick: () => onAction({ action: 'chain.start', payload: { chainId: id } }) }) : null,
            status === 'running' ? h(Button, { label: t('action.pause'), disabled: busy !== undefined, onClick: () => onAction({ action: 'chain.pause', payload: { chainId: id } }) }) : null,
            ['queued', 'running', 'paused', 'needs_you'].includes(status) ? h(Button, { label: t('action.stopChain'), kind: 'danger', disabled: busy !== undefined, onClick: () => onAction({ action: 'chain.stop', payload: { chainId: id }, confirm: t('action.confirm.stopChain') }) }) : null,
          ),
          expanded ? renderDetail(chain, id, ticketRows) : null,
        )
      }
      const items = visible.map((chain, index) => renderChain(chain, index, ticketRows))
      // 早期版本 / F9-C R2：「已废弃」折叠区（默认收起；localStorage 记忆；筛选入口=票表 chip）。
      const abandonedSection = abandonedRows.length > 0
        ? h('div', { key: 'abandoned-chains', style: { marginTop: 8, paddingTop: 6, borderTop: `1px solid ${C.border}` }, 'data-superagent-abandoned-section': 'chains' },
          h('button', {
            key: 'abandoned-toggle',
            type: 'button',
            style: S.link,
            'aria-expanded': abandonedExpanded === true ? 'true' : 'false',
            onClick: () => { if (typeof onToggleAbandoned === 'function') onToggleAbandoned() },
          }, t(abandonedExpanded === true ? 'abandoned.collapse' : 'abandoned.expand', { n: abandonedRows.length })),
          abandonedExpanded === true
            ? h('div', { style: { marginTop: 4 }, 'data-superagent-abandoned-list': 'chains' }, ...abandonedRows.map((chain, index) => renderChain(chain, index, ticketRows)))
            : null,
        )
        : null
      return h('div', { style: visible.length > TICKET_SCROLL_LIMIT ? S.chainScrollArea : null }, ...items, abandonedSection)
    }

    // 早期版本 / F9-E E2：推荐待办版块（FollowupList）已随 followups 机制退役删除（面板不再渲染）。
    // 旧账本数据仍可由工具只读兼容，前端不显示。

    // 早期版本 C9b-2：**死代码最小删除**——原 `NeedsUserList`
    // （旧 早期版本版「待你裁定」列表渲染器）全仓 grep 零引用（仅定义处），且直接渲染 `row.content`
    // 全文 + `来源 {chainTitle}` 长文，与 C9b-2「只短标题、长文/来源不进渲染」口径冲突 ⇒ 删除；
    // 该区现统一由 `NeedsYouPanel`（attentionRowsOf 产出的 needsYou 行）渲染。

    /**
     * 早期版本 / 0.6.40 环2：**独立「授权范围」面板区**（只读零写入）。
     *
     * 数据 = board 快照顶层 `scopes`（host/scopes.js 全派生视图 + host/scope-closure.js 收口记录只读）；
     * 不嵌现有工单/链/待裁/安装门区（独立 S.section 区）。每 scope 卡：done/total 进度 +
     * **扁平项列表**（每行 `key · 标题`，行尾 muted 小字 = 原因/状态词）+ 依赖树箭头文本 +
     * 收口门读取 + 「可收口」提示；不含任何写操作按钮（⛔ 只读）。
     *
     * 早期版本b / 0.6.41 环2
 *
     *   - 删按状态分组渲染（旧分组标题 i18n 一并删除）⇒ 每卡只出一张扁平列表；
     *   - 删 blocked 文案/徽标：状态词经 `scopes.state.*` 映射为中性词（blocked ⇒ 「待依赖/pending deps」），
     * 面板渲染文本不出现 blocked；
     *   - 列表容器 `S.scrollArea`（maxHeight 340 + overflowY auto）——项多时出滚动条，不再截断分组。
     */
    function ScopesPanel({ scopesView, abandonedExpanded, onToggleAbandoned }) {
      if (!isObject(scopesView)) return null
      const total = Number.isFinite(scopesView.total) ? scopesView.total : 0
      if (total <= 0) return null
      const cards = sectionRowsOf(scopesView.cards, 'scopes')
      const counts = isObject(scopesView.counts) ? scopesView.counts : {}
      const readings = isObject(scopesView.readings) ? scopesView.readings : {}
      const badgeTone = (state) => {
        switch (state) {
          case 'done':
          case 'source-done':
          case 'ready':
            return C.success
          case 'failed':
            return C.error
          case 'blocked':
          case 'needsUser':
            return C.warning
          case 'running':
            return C.info
          default:
            return C.secondary
        }
      }
      /** 状态词（R2：blocked 映射为中性词，⛔ 面板不出现 blocked 文案/徽标）。 */
      const stateWordOf = (state) => {
        const key = `scopes.state.${String(state ?? 'unknown')}`
        const translated = t(key)
        return translated === key ? t('scopes.state.unknown') : translated
      }
      /**
       * C4 / 2026-12-01（scope 三件套）：面板只读摘要文案（**纯展示**；数据来自 board 快照的摘要投影，
       * 完整值走 scope_list 同源账本；⛔ 无写操作/⛔ 不二次派生状态）。
       */
      const ACCEPTANCE_FIELD_ORDER = ['deliverableTypes', 'evidenceTypes', 'reviewChecklist', 'verification']
      const acceptanceTextOf = (acceptance) => {
        if (!isObject(acceptance)) return ''
        const parts = []
        for (const field of ACCEPTANCE_FIELD_ORDER) {
          const list = asArray(acceptance[field]).filter((row) => typeof row === 'string' && row.trim() !== '')
          if (list.length === 0) continue
          const labelKey = `scopes.acceptance.field.${field}`
          const label = t(labelKey)
          parts.push(`${label === labelKey ? field : label}＝${list.join('、')}`)
        }
        const deliveryFormat = firstString(acceptance.deliveryFormat)
        if (deliveryFormat !== undefined) parts.push(`${t('scopes.acceptance.field.deliveryFormat')}＝${deliveryFormat}`)
        return parts.join('｜')
      }
      const deliverableTextOf = (deliverable) => {
        if (!isObject(deliverable)) return ''
        const path = firstString(deliverable.path)
        if (path === undefined) return ''
        const sha = firstString(deliverable.sha256)
        const bytes = Number.isFinite(deliverable.bytes) ? deliverable.bytes : undefined
        return `${path}${sha !== undefined ? ` · sha16 ${sha.slice(0, 16)}` : ''}${bytes !== undefined ? ` · ${bytes}B` : ''}`
      }
      const verdictToneOf = (verdict) => (verdict === 'pass' ? C.success : (verdict === 'fail' ? C.error : C.warning))
      const reviewTextOf = (review) => {
        if (!isObject(review)) return ''
        const claims = asArray(review.claims).filter(isObject)
        const claimsOk = claims.filter((row) => row.ok === true).length
        const verdictKey = `scopes.verdict.${String(review.verdict ?? 'conditional')}`
        const verdictLabel = t(verdictKey)
        return t('scopes.review', {
          verdict: verdictLabel === verdictKey ? String(review.verdict ?? '—') : verdictLabel,
          ok: claimsOk,
          total: claims.length,
          unimplemented: asArray(review.unimplemented).length,
          deviations: asArray(review.deviations).length,
          risks: asArray(review.risks).length,
        })
      }
      /**
       * 扁平列表（R2）：把状态分组的项合并为一张列表；同 key 项去重。
       * 顺序沿用旧分组顺序（ready→blocked→needsUser→deferred→failed→running）；
       * planned/done 从未在面板项列表渲染（进度已体现），此处不变。
       * 早期版本 S 环：scope hold 机制已彻底删除（无 hold 组/无 hold 徽标）。
       */
      const flatRowsOf = (card) => {
        const pooled = [
          ...asArray(card.ready).filter(isObject),
          ...asArray(card.blocked).filter(isObject),
          ...asArray(card.needsUser).filter(isObject),
          ...asArray(card.deferred).filter(isObject),
          ...asArray(card.failed).filter(isObject),
          ...asArray(card.running).filter(isObject),
          // 早期环 V [Q14 ③]：软删（excluded）项也列出（面板灰显；不勾销/可回捞/30 天后真删）。
          ...asArray(card.excluded).filter(isObject),
        ]
        const rows = []
        const seen = new Set()
        for (const item of pooled) {
          const key = firstString(item.key)
          const dedupeKey = key !== undefined ? `key:${key}` : `row:${rows.length}:${firstString(item.title) ?? ''}:${firstString(item.state) ?? ''}`
          if (seen.has(dedupeKey)) continue
          seen.add(dedupeKey)
          rows.push(item)
        }
        return rows
      }
      const flatLine = (item, index, prefix) => {
        const isExcluded = item?.excluded === true
        const isAbandoned = item?.abandoned === true
        // 早期版本 / F9-C R2：废弃项徽标=已废弃（catalog `scopeItem.abandoned` 单一来源）；
        // reason='abandoned' 不再裸显英文；软删（excluded）优先口径不变。
        const stateText = isAbandoned
          ? stateWordOf('abandoned')
          : (firstString(item?.reason) ?? stateWordOf(item?.badge ?? item?.state))
        return h('div', {
          key: `${prefix}-${firstString(item?.key) ?? index}`,
          style: { ...S.row, ...(isExcluded || isAbandoned ? { opacity: 0.7 } : {}) },
          ...(isExcluded ? { 'data-superagent-scope-excluded': 'true' } : {}),
          ...(isAbandoned ? { 'data-superagent-scope-abandoned': 'true' } : {}),
        },
          h('p', { style: { ...S.itemMeta, ...S.grow, margin: 0 } }, `${firstString(item?.key) ?? '?'}${firstString(item?.title) !== undefined ? ` · ${item.title}` : ''}${firstString(item?.ring) !== undefined ? `（${item.ring}）` : ''}`),
          h('span', { style: S.muted }, isExcluded
            ? `${stateWordOf('excluded')}${firstString(item?.droppedReason) !== undefined ? ` · ${item.droppedReason}` : ''}`
            : stateText),
        )
      }
      const scopeCard = (card) => {
        const closure = isObject(card.closure) ? card.closure : null
        const flatRows = flatRowsOf(card)
        // 早期版本 / F9-C R2：已废弃分区数据源＝board `buildScopeCard.abandoned`（F9-B R3 只读单列；
        // 非 excluded 的显式废弃项；默认折叠、可展开；非阻断/不可放行）。
        const abandonedRows = asArray(card.abandoned).filter(isObject)
        return h('div', { key: `scope-${firstString(card.id) ?? 'x'}`, style: S.card, 'data-superagent-scope-card': firstString(card.id) ?? 'unknown' },
          h('div', { style: S.row },
            h(Tag, { text: isObject(card.progress) ? card.progress.text : '—', tone: card.closureReady === true ? C.success : C.info }),
            h('p', { style: { ...S.itemTitle, ...S.grow, margin: 0 } }, firstString(card.title, card.id) ?? '—'),
            card.archived === true ? h(Tag, { text: t('scopes.archived') }) : null,
            card.closureReady === true ? h(Tag, { text: t('scopes.closureReady'), tone: C.success }) : null,
          ),
          firstString(card.sourcePath) !== undefined
            ? h('p', { style: S.itemMeta }, `${card.sourcePath}${firstString(card.sourceSha256) !== undefined ? ` · sha16 ${String(card.sourceSha256).slice(0, 16)}` : ''}`)
            : null,
          // C4 / 2026-12-01（scope 三件套）：scope 摘要 / 验收契约 / 交付物指针 / Q12 收口裁决（只读摘要；
          // 旧服务端/旧账本无这些字段 ⇒ 不渲染 ⇒ 面板字节/布局不回归；完整值走 scope_list）。
          firstString(card.summary) !== undefined
            ? h('p', { style: S.note, 'data-superagent-scope-summary': 'true' }, card.summary)
            : null,
          isObject(card.acceptance) && acceptanceTextOf(card.acceptance) !== ''
            ? h('p', { style: S.muted, 'data-superagent-scope-acceptance': 'true' }, t(card.acceptance.frozenAt !== undefined ? 'scopes.acceptanceFrozen' : 'scopes.acceptance', { text: acceptanceTextOf(card.acceptance) }))
            : null,
          isObject(card.deliverable) && deliverableTextOf(card.deliverable) !== ''
            ? h('p', { style: S.muted, 'data-superagent-scope-deliverable': 'true' }, t('scopes.deliverable', { text: deliverableTextOf(card.deliverable) }))
            : null,
          isObject(card.review) && reviewTextOf(card.review) !== ''
            ? h('div', { style: { ...S.row, flexWrap: 'wrap', gap: 6 }, 'data-superagent-scope-review': String(card.review.verdict ?? '') },
              h(Tag, { text: t('scopes.reviewLabel'), tone: verdictToneOf(card.review.verdict) }),
              h('span', { key: 'review-text', style: S.muted }, reviewTextOf(card.review)),
              ...(firstString(card.review.reason) !== undefined
                ? [h('p', { key: 'review-reason', style: S.note }, t('scopes.reviewReason', { reason: card.review.reason }))]
                : []),
            )
            : null,
          // N-4 R2：scope 负责会话行（只读；短号复用 shortSessionId，title 带完整 id；旧服务端无该字段 ⇒ 不渲染）。
          firstString(card.leadSessionId) !== undefined
            ? h('p', { style: S.itemMeta, title: card.leadSessionId }, t('scopes.lead', { session: shortSessionId(card.leadSessionId) }))
            : null,
          // 依赖树箭头文本（`A4 → A5 → A6 → {A7, B3 → B4, C3}`；纯文本只读，无状态徽标）
          firstString(card.dependencyText) !== undefined
            ? h('pre', { style: { margin: 0, fontSize: 11, fontFamily: 'inherit', color: C.secondary, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, card.dependencyText)
            : null,
          // R2 扁平项列表（用户：直接列出来 + 长了放滚动条；⛔ 无分组标题/blocked 文案/状态徽标）
          flatRows.length > 0
            ? h('div', { style: S.scrollArea, 'data-superagent-scope-list': 'm70' },
              ...flatRows.map((item, index) => flatLine(item, index, `flat-${firstString(card.id) ?? 'x'}`)))
            : null,
          // 早期版本 / F9-C R2：**scope 面板已废弃分区**（默认折叠、可展开；只读；非阻断收口/不可放行）。
          abandonedRows.length > 0
            ? h('div', { key: `abandoned-${firstString(card.id) ?? 'x'}`, style: { marginTop: 2 }, 'data-superagent-abandoned-section': 'scopes' },
              h('button', {
                key: 'abandoned-toggle',
                type: 'button',
                style: S.link,
                'aria-expanded': abandonedExpanded === true ? 'true' : 'false',
                onClick: () => { if (typeof onToggleAbandoned === 'function') onToggleAbandoned() },
              }, t(abandonedExpanded === true ? 'abandoned.collapse' : 'abandoned.expand', { n: abandonedRows.length })),
              abandonedExpanded === true
                ? h('div', { style: S.scrollArea, 'data-superagent-scope-abandoned-list': 'm101' },
                  ...abandonedRows.map((item, index) => flatLine(item, index, `abandoned-${firstString(card.id) ?? 'x'}`)))
                : null,
            )
            : null,
          card.needsReviewCount > 0 ? h('p', { style: S.note }, t('scopes.needsReviewHint', { n: card.needsReviewCount })) : null,
          // 早期版本 R4：done 但缺证据 ⇒ 只读提示行（不新增按钮/写路径/不改布局；
          // 服务端 board.js buildScopeCard 仅在命中时给该字段 ⇒ 旧服务端/无命中零变化）。
          asArray(card.evidenceMissing).length > 0
            ? h('p', { style: S.note }, t('scopes.evidenceMissing', { keys: asArray(card.evidenceMissing).join(', ') }))
            : null,
          closure !== null
            ? h('p', { style: S.muted }, t('scopes.closure.checked', {
              by: firstString(closure.checkedBy) ?? '—',
              at: formatClock(firstString(closure.checkedAt)),
              n: Number.isFinite(closure.itemsLeftCount) ? closure.itemsLeftCount : 0,
              signature: firstString(closure.signature) ?? '—',
            }))
            : h('p', { style: S.muted }, t('scopes.closure.none')),
          closure !== null && Number.isFinite(closure.itemsLeftCount) && closure.itemsLeftCount > 0 && isObject(closure.notified)
            ? h('p', { style: closure.notified.ok === true ? S.muted : S.note }, closure.notified.ok === true
              ? t('scopes.closure.injected', { session: firstString(closure.notified.sessionId) !== undefined ? shortSessionId(closure.notified.sessionId) : '—' })
              : t('scopes.closure.injectFailed', { code: firstString(closure.notified.code) ?? '—' }))
            : null,
          closure !== null && closure.closureReady === true ? h('p', { style: S.note }, t('scopes.closure.prompt')) : null,
        )
      }
      return h('div', { style: S.section, 'data-superagent-scopes': 'm64' },
        h(SectionHead, {
          title: t('scopes.title'),
          note: t('scopes.count', {
            scopes: Number.isFinite(counts.scopes) ? counts.scopes : cards.length,
            done: Number.isFinite(counts.done) ? counts.done : 0,
            items: Number.isFinite(counts.items) ? counts.items : 0,
          }),
          extra: Number.isFinite(counts.closureReady) && counts.closureReady > 0
            ? h(Tag, { text: t('scopes.closureReadyCount', { n: counts.closureReady }), tone: C.success })
            : undefined,
        }),
        h('p', { style: S.muted }, t('scopes.readings', {
          running: Number.isFinite(readings.runningWorkers) ? readings.runningWorkers : 0,
          slot: Number.isFinite(readings.maxConcurrentWorkers) ? readings.maxConcurrentWorkers : '—',
          paused: readings.paused === true ? t('scopes.yes') : t('scopes.no'),
          silent: readings.silent === true ? t('scopes.yes') : t('scopes.no'),
        })),
        // 早期版本 A2：并发读数 —「每会话已用/上限 · 全局 running/平台容量」。
        // 缺失（旧服务端/无绑定会话/平台容量不可得）⇒「—」，⛔ 不伪造 0/上限（只读，无写操作）。
        (() => {
          const perSession = isObject(readings.perSession) ? readings.perSession : null
          const globalReading = isObject(readings.global) ? readings.global : null
          const used = perSession !== null && Number.isFinite(perSession.running) ? perSession.running : '—'
          const limit = perSession !== null && Number.isFinite(perSession.limit) ? perSession.limit : '—'
          const total = globalReading !== null && Number.isFinite(globalReading.running)
            ? globalReading.running
            : (Number.isFinite(readings.runningWorkers) ? readings.runningWorkers : '—')
          const capacity = globalReading !== null && Number.isFinite(globalReading.capacity) ? globalReading.capacity : '—'
          return h('p', { style: S.muted, 'data-superagent-concurrency': 'a2' }, t('scopes.concurrency', { used, limit, total, capacity }))
        })(),
        ...cards.map(scopeCard),
      )
    }

    // -----------------------------------------------------------------------
    // 看板主组件
    // -----------------------------------------------------------------------
    // [pause-audit-panel:start]
    // 早期环4 attempt2：**暂停审核只读区** —
    // 数据源=host 快照 view.pauseAudit（pauseAuditViewOf 单一来源：pending/recent/counts）；
    // 无 pending 且无最近记录 ⇒ 整段隐藏；⛔ 零写操作（只读呈现，不出现任何操作入口）。
    function PauseAuditPanel({ pauseAudit }) {
      if (!isObject(pauseAudit)) return null
      const pending = isObject(pauseAudit.pending) ? pauseAudit.pending : null
      const recent = asArray(pauseAudit.recent).filter(isObject)
      if (pending === null && recent.length === 0) return null
      const counts = isObject(pauseAudit.counts) ? pauseAudit.counts : {}
      const stateLabelOf = (state) => {
        const key = `pauseAudit.state.${String(state ?? 'unknown')}`
        const translated = t(key)
        return translated === key ? t('pauseAudit.state.other', { state: String(state ?? 'unknown') }) : translated
      }
      const stateToneOf = (state) => {
        switch (state) {
          case 'pending': return C.warning
          case 'applied': return C.success
          case 'rejected': return C.error
          case 'timeout':
          case 'unavailable': return C.warning
          default: return C.secondary
        }
      }
      const scopeLabelOf = (scope) => {
        const key = `pauseAudit.scope.${String(scope ?? '')}`
        const translated = t(key)
        return translated === key ? String(scope ?? '—') : translated
      }
      const rowOf = (row, index) => {
        const auditId = firstString(row.auditId) ?? `row-${index}`
        const target = firstString(row.targetId)
        const reason = firstString(row.reason)
        const decisionReason = firstString(row.decisionReason)
        const requestedAt = firstString(row.requestedAt)
        const meta = [`${scopeLabelOf(row.scope)}${target !== undefined ? ` ${target}` : ''}`]
        if (reason !== undefined) meta.push(`${t('pauseAudit.reason')}：${reason}`)
        if (decisionReason !== undefined) meta.push(`${t('pauseAudit.decisionReason')}：${decisionReason}`)
        return h('div', { key: `pause-audit-${auditId}`, style: S.row, 'data-superagent-pause-audit': firstString(row.state) ?? 'unknown' },
          h(Tag, { text: stateLabelOf(row.state), tone: stateToneOf(row.state) }),
          h('p', { style: { ...S.itemMeta, ...S.grow, margin: 0 } }, meta.join(' · ')),
          requestedAt !== undefined ? h('span', { style: S.muted }, formatClock(requestedAt)) : null,
        )
      }
      return h('div', { style: S.section, 'data-superagent-pause-audit-panel': 'dev79r4' },
        h(SectionHead, {
          title: t('pauseAudit.title'),
          note: t('pauseAudit.counts', {
            pending: Number.isFinite(counts.pending) ? counts.pending : (pending === null ? 0 : 1),
            rejected: Number.isFinite(counts.rejected) ? counts.rejected : 0,
            timeout: Number.isFinite(counts.timeout) ? counts.timeout : 0,
          }),
        }),
        pending !== null ? rowOf(pending, 0) : null,
        ...recent.slice(0, 5).map((row, index) => rowOf(row, index + 1)),
      )
    }
    // [pause-audit-panel:end]
    // 早期版本：设置表单整段删除（SettingsPanel / SETTINGS_FIELDS /
    // readSettings / toSettingsPatch / fetchSettings / postSettings / saveSettings 全部移除）。
    // 后端 `/superagent/api/settings` 保留（board.js loadSettings/saveSettings 未动），只是 UI 不再展示。
    function Board({ sessionIdOf, openSession }) {
      const baseRef = useRef(FALLBACK_BASES[0])
      const hasBoardRef = useRef(false)
      const inFlight = useRef(false)
      const mountedRef = useRef(true)
      // 早期版本 / 0.6.30：watch 只在「sessionId 由无→有」触发一次重载；
      // 已处理过的 sessionId 记在这里，持续 409 不再每秒重发（旧实现每秒 load ⇒ 后端压力）。
      const watchSessionRef = useRef(undefined)
      const [board, setBoard] = useState(undefined)
      const [error, setError] = useState(undefined)
      const [loading, setLoading] = useState(true)
      const [refreshing, setRefreshing] = useState(false)
      const [busyAction, setBusyAction] = useState(undefined)
      const [actionNotice, setActionNotice] = useState(undefined)
      const [ticketFilter, setTicketFilter] = useState('all')
      const [updatedAt, setUpdatedAt] = useState(undefined)
      // 早期版本 「显示已完成」按模块拆（工单/任务链各一个，独立 localStorage 记忆）；
      // 移除顶部全局开关（按用户要求）。
      const [showDoneTickets, setShowDoneTickets] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.showDoneTickets, false))
      const [showDoneChains, setShowDoneChains] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.showDoneChains, false))
      // 早期版本 「需要你做什么」展开状态（默认折叠、只显前 3 条；localStorage 记忆）。
      const [needsYouExpanded, setNeedsYouExpanded] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.needsYouExpanded, false))
      const toggleDoneTickets = useCallback(() => {
        setShowDoneTickets((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.showDoneTickets, next)
          return next
        })
      }, [])
      const toggleDoneChains = useCallback(() => {
        setShowDoneChains((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.showDoneChains, next)
          return next
        })
      }, [])
      const toggleNeedsYou = useCallback((next) => {
        setNeedsYouExpanded(() => {
          const value = next === true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.needsYouExpanded, value)
          return value
        })
      }, [])

      /** 早期版本 [任务单 A]：当前会话 id（mountSeat 注入；拿不到 ⇒ undefined ⇒ 后端回退旧全局行为）。 */
      const readSessionId = useCallback(() => {
        try {
          const value = typeof sessionIdOf === 'function' ? sessionIdOf() : undefined
          return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
        } catch {
          return undefined
        }
      }, [sessionIdOf])

      /**
       * 早期版本 [任务单 B]：点击行内会话标识 —— 优先真跳转（`ctx.uiWorkspace.openSession`）；
       * 不可用/失败 ⇒ 降级复制 sessionId + Toast 提示（明确告知"已复制"，不假装跳转）。
       */
      const openSessionOrCopy = useCallback(async (sessionId) => {
        const id = firstString(sessionId)
        if (id === undefined) {
          setActionNotice({ kind: 'error', text: t('board.session.jumpFailed', { code: 'no-session-id', detail: '', id: '?' }) })
          return
        }
        const jumped = typeof openSession === 'function' ? openSession(id) : { ok: false, code: 'no-open-session' }
        if (jumped?.ok === true) {
          setActionNotice({ kind: 'ok', text: t('board.session.jumped', { id: shortSessionId(id) }) })
          return
        }
        // 早期版本 [热修]：失败不再静默复制 —— 显示具体 code/message（便于用户回传），复制仍作兜底。
        const code = firstString(jumped?.code) ?? 'jump-failed'
        const detail = firstString(jumped?.message) !== undefined ? `: ${jumped.message}` : ''
        let copied = false
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(id)
            copied = true
          }
        } catch {
          copied = false
        }
        setActionNotice({
          kind: 'error',
          text: copied
            ? t('board.session.jumpFailedCopied', { code, detail, id: shortSessionId(id) })
            : t('board.session.jumpFailed', { code, detail, id: shortSessionId(id) }),
        })
      }, [openSession])

      useEffect(() => () => { mountedRef.current = false }, [])

      const load = useCallback(async (options = {}) => {
        if (inFlight.current) return
        // 早期版本：看板只跟随当前挂载会话的
        // 工作区（方案 A）。**未绑定会话 ⇒ 不发任何 board/settings 数据请求、不回落全局 active workspace**，
        // 显示空态；mounted 会话出现后（watch 定时器）自动重载。
        const sessionId = readSessionId()
        if (sessionId === undefined) {
          unboundRef.current = true
          watchSessionRef.current = undefined
          setUnbound(true)
          setError(undefined)
          setLoading(false)
          setRefreshing(false)
          inFlight.current = false
          return
        }
        unboundRef.current = false
        // 早期版本：记录本会话已处理 ⇒ watch 定时器不再对同一 sessionId 重复触发。
        watchSessionRef.current = sessionId
        setUnbound(false)
        inFlight.current = true
        if (options.silent !== true) setRefreshing(true)
        try {
          // 首次解析前缀；之后沿用（用 ref 判断，避免闭包拿到旧 board 导致每轮都重解析）
          let base = baseRef.current
          let boardResult
          if (options.resolveBase === true || hasBoardRef.current !== true) {
            const resolved = await resolveBase(sessionId)
            base = resolved.base
            baseRef.current = base
            if (resolved.board !== undefined) boardResult = { ok: true, board: normalizeBoard(resolved.board) }
            else boardResult = { ok: false, code: resolved.result.code, message: resolved.result.message, status: resolved.result.status }
          } else {
            boardResult = await fetchBoard(base, sessionId)
          }
          if (!mountedRef.current) return
          if (boardResult.ok === true) {
            hasBoardRef.current = true
            // 早期版本 / F9-A R2：缓存本快照的 catalog uiLabels（渲染时按 locale 读取；缺省 {} ⇒ i18n 回退）。
            catalogUiLabels = isObject(boardResult.board?.uiLabels) ? boardResult.board.uiLabels : {}
            setBoard(boardResult.board)
            setError(undefined)
            setUpdatedAt(new Date().toISOString())
            // 早期版本：设置 UI 已移除 ⇒ 不再单独 GET /settings（后端 API 保留供脚本/其它客户端）。
          } else if (boardResult.code === 'http-409') {
            // 生产路径无 sessionId ⇒ 409 board/no-session（不回落全局）⇒ 空态，不显示红错误。
            unboundRef.current = true
            setUnbound(true)
            setBoard(undefined)
            setError(undefined)
          } else {
            setError({ code: boardResult.code, message: boardResult.message ?? '' })
          }
        } catch (unexpected) {
          if (mountedRef.current) setError({ code: 'client', message: unexpected instanceof Error ? unexpected.message : String(unexpected) })
        } finally {
          inFlight.current = false
          if (mountedRef.current) { setLoading(false); setRefreshing(false) }
        }
      }, [readSessionId])

      // 进入即加载 + 8s 轮询（静默）；未绑定时每 1s 探测挂载会话，出现后自动重载；页面卸载清理。
      // 早期版本 / 0.6.30：旧实现「unboundRef=true 且 sessionId 存在」
      // 就每秒 load —— 当会话已挂载但工作区解析持续 409 时，会每秒重发一次后端请求（且每次 resolveBase）。
      // 新口径：**只在 sessionId 由无→有时触发一次重载**；同一 sessionId 后续重试交给 8s 静默轮询。
      useEffect(() => {
        void load({ resolveBase: true })
        const timer = setInterval(() => { void load({ silent: true }) }, POLL_MS)
        const watch = setInterval(() => {
          if (mountedRef.current !== true) return
          const current = readSessionId()
          if (current === undefined) {
            watchSessionRef.current = undefined
            return
          }
          if (watchSessionRef.current === current) return
          watchSessionRef.current = current
          if (unboundRef.current === true) void load({ resolveBase: true })
        }, 1000)
        return () => { clearInterval(timer); clearInterval(watch) }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      const runAction = useCallback(async (item) => {
        if (busyAction !== undefined) return
        // 早期版本：未绑定会话工作区 ⇒ 不发写 action（不回落全局）。
        if (readSessionId() === undefined) {
          setActionNotice({ kind: 'error', text: t('board.binding.none') })
          return
        }
        if (item.confirm !== undefined && typeof window !== 'undefined' && typeof window.confirm === 'function') {
          let confirmed = false
          try { confirmed = window.confirm(item.confirm) } catch { confirmed = false }
          if (!confirmed) return
        }
        setBusyAction(item.action)
        setActionNotice(undefined)
        try {
          const result = await postAction(baseRef.current, item.action, item.payload, readSessionId())
          if (!mountedRef.current) return
          if (result.ok === true) {
            // 早期版本 Ring3 C2：panel.tidy 等 action 用 `notice` 回执（比照 message；长文仍留数据层）。
            const detail = firstString(result.message, result.notice)
            setActionNotice({ kind: 'ok', text: `${t('action.ok')}: ${item.action}${detail !== undefined ? ` · ${detail}` : ''}` })
          } else setActionNotice({ kind: 'error', text: `${t('action.failed')}: ${result.message ?? result.code ?? ''}` })
        } finally {
          if (mountedRef.current) setBusyAction(undefined)
          void load({ silent: true })
        }
      }, [busyAction, load, readSessionId])

      // -------------------------------------------------------------------
      // 早期版本 R6：**日报功能整体下线**（按用户要求）
      // ⇒ 面板日报 callback / 后端日报 action / i18n 全部删除（历史 `.superagent/reports/*.md`
      // 只移不删：本批默认原位保留、面板不再读取/生成）。

      // -------------------------------------------------------------------
      // 早期版本：项目公告链接 + User 备注收件箱
      // -------------------------------------------------------------------
      const [announcementOpen, setAnnouncementOpen] = useState(false)
      const [announcementData, setAnnouncementData] = useState(undefined)
      const [announcementBusy, setAnnouncementBusy] = useState(false)
      const [noteText, setNoteText] = useState('')
      const [noteBusy, setNoteBusy] = useState(false)
      const [noteNotice, setNoteNotice] = useState(undefined)
      // 早期版本 R2 [H4]：面板最下方只读「设置」折叠区（默认收起；localStorage 记忆展开状态可选）。
      // ⛔ 无任何可写控件：展开内容全部是只读行（当前值/默认/范围/影响/改法/风险）+ 固定提示语。
      const [readonlySettingsExpanded, setReadonlySettingsExpanded] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.readonlySettingsExpanded, false))
      // 早期版本：链展开状态（localStorage 记忆；默认全部收起）。
      const [expandedChains, setExpandedChains] = useState(() => readChainExpandState())
      // 早期版本：未绑定会话工作区 ⇒ 空态（不请求数据、不发写 action、不回落全局工作区）。
      const [unbound, setUnbound] = useState(false)
      const unboundRef = useRef(false)
      // 早期版本 A1 / E7：preview 模式的**面板内只读预览**数据
      // （只读文本 + 截断标记；undefined=不渲染）。追加在 Board hooks 末尾 ⇒ 旧 hooks 索引不变。
      const [referencePreview, setReferencePreview] = useState(undefined)
      // 早期版本 R2：参考文档「打开」**区内可见状态**（正在打开/成功/降级/失败）。
      // 追加在 Board hooks 末尾 ⇒ 旧 hooks 索引不变；渲染在参考文档区（紧邻点击处）——参考文档区在面板底部，
      // 旧实现只写顶部 actionNotice，提示落在视口外 = 按用户要求的根因之一。
      const [referenceOpenStatus, setReferenceOpenStatus] = useState(undefined)
      // 早期版本 / F9-C R2：三处「已废弃」折叠区展开状态（默认收起=false；localStorage 记忆）。
      // 追加在 Board hooks 末尾 ⇒ 旧 hooks 索引不变（与 referencePreview/referenceOpenStatus 同约定）。
      const [abandonedTicketsExpanded, setAbandonedTicketsExpanded] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.abandonedTickets, false))
      const [abandonedChainsExpanded, setAbandonedChainsExpanded] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.abandonedChains, false))
      const [abandonedScopesExpanded, setAbandonedScopesExpanded] = useState(() => readUiFlag(UI_FLAG_STORAGE_KEYS.abandonedScopes, false))
      const toggleAbandonedTickets = useCallback(() => {
        setAbandonedTicketsExpanded((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.abandonedTickets, next)
          return next
        })
      }, [])
      const toggleAbandonedChains = useCallback(() => {
        setAbandonedChainsExpanded((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.abandonedChains, next)
          return next
        })
      }, [])
      const toggleAbandonedScopes = useCallback(() => {
        setAbandonedScopesExpanded((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.abandonedScopes, next)
          return next
        })
      }, [])
      /** 当前挂载会话 id（render 期同步读；未绑定 ⇒ undefined）。 */
      const mountedSessionId = readSessionId()
      const toggleChainExpanded = useCallback((chainId) => {
        setExpandedChains((previous) => {
          const list = Array.isArray(previous) ? previous : []
          const next = list.includes(chainId) ? list.filter((id) => id !== chainId) : [...list, chainId]
          writeChainExpandState(next)
          return next
        })
      }, [])

      /** 早期版本 R2 [H4]：只读「设置」区展开/收起（默认收起；展开状态 localStorage 记忆，失败静默）。 */
      const toggleReadonlySettings = useCallback(() => {
        setReadonlySettingsExpanded((previous) => {
          const next = previous !== true
          writeUiFlag(UI_FLAG_STORAGE_KEYS.readonlySettingsExpanded, next)
          return next
        })
      }, [])

      /**
       * 拉取公告正文（GET /announcement）。
       * - 每次调用都真实 GET（不缓存早退；打开弹层/元数据变化时调用）；
       * - 失败 **fail-soft**：保留上次成功数据并标 stale（不把"取不到"当"没有公告"）。
       * @param {{force?: boolean, silent?: boolean}} [options]
       */
      const fetchAnnouncement = useCallback(async (options = {}) => {
        if (announcementBusy === true) return undefined
        setAnnouncementBusy(true)
        try {
          const result = await request(withSessionQuery(`${baseRef.current}/announcement`, readSessionId()), { method: 'GET', headers: { accept: 'application/json' } })
          if (!mountedRef.current) return undefined
          const fresh = result.ok === true
            ? { ok: true, ...(isObject(result.data) ? result.data : {}) }
            : { ok: false, code: result.code ?? 'failed', message: result.message ?? '', status: result.status }
          setAnnouncementData((previous) => {
            if (fresh.ok !== true && isObject(previous) && previous.ok === true) {
              return { ...previous, stale: true, staleCode: fresh.code ?? 'failed', staleMessage: fresh.message ?? '' }
            }
            return fresh
          })
          return fresh
        } finally {
          if (mountedRef.current) setAnnouncementBusy(false)
        }
      }, [announcementBusy, readSessionId])

      /** 公告点击：每次打开都重新 GET（修复「关闭再打开/轮询不刷新」缓存 bug）。 */
      const openAnnouncement = useCallback(async () => {
        setAnnouncementOpen(true)
        await fetchAnnouncement({ force: true })
      }, [fetchAnnouncement])

      /** 关闭公告弹层（不清缓存：下次打开仍会重新 GET）。 */
      const closeAnnouncement = useCallback(() => setAnnouncementOpen(false), [])

      const copyAnnouncementPath = useCallback(async (pathValue) => {
        const target = firstString(pathValue)
        if (target === undefined) return
        const copied = await copyText(target)
        if (!mountedRef.current) return
        setActionNotice({ kind: copied ? 'ok' : 'error', text: copied ? t('announcement.copied', { path: target }) : `${t('announcement.title')}：${target}` })
      }, [])

      /** 早期版本：参考文档路径复制（失败也如实提示「请手动复制」，不谎报已复制）。 */
      const copyReferencePath = useCallback(async (pathValue) => {
        const target = firstString(pathValue)
        if (target === undefined) return
        const copied = await copyText(target)
        if (!mountedRef.current) return
        setActionNotice({ kind: copied ? 'ok' : 'error', text: copied ? t('referenceDocs.copied', { path: target }) : t('referenceDocs.copyFailed', { path: target }) })
      }, [])

      /**
       * 早期版本 A1 / E7：`referenceOpenMode='preview'` 的面板内只读预览：
       * 同源 `GET /file-preview` 取文本（≤200000 字符截断）；图片/PDF 不算文本预览 ⇒ 可见说明 + 复制路径；
       * 4xx/5xx ⇒ 可见错误（不渲染半截内容）。⛔ 不写任何文件/账本。
       */
      const fetchReferencePreview = useCallback(async (url) => {
        try {
          if (typeof fetch !== 'function') return { ok: false, code: 'preview-no-fetch', message: '当前环境没有 fetch' }
          const response = await fetch(url, { method: 'GET', credentials: 'same-origin', headers: { accept: 'text/plain' } })
          const contentType = typeof response?.headers?.get === 'function' ? String(response.headers.get('content-type') ?? '') : ''
          if (response.ok !== true) {
            let detail = `http-${response.status}`
            try {
              const data = JSON.parse(await response.text())
              const code = firstString(data?.code) ?? detail
              const message = firstString(data?.message) ?? ''
              detail = message !== '' ? `${code}: ${message}` : code
            } catch {
              /* 非 JSON 错误体：保留 http-N */
            }
            return { ok: false, code: 'preview-http', message: detail }
          }
          if (contentType.startsWith('image/') || contentType === 'application/pdf') {
            return { ok: false, code: 'preview-unsupported', message: contentType }
          }
          const text = await response.text()
          const limit = 200000
          return { ok: true, text: text.length > limit ? text.slice(0, limit) : text, truncated: text.length > limit }
        } catch (error) {
          return { ok: false, code: 'preview-network', message: error instanceof Error ? error.message : String(error ?? 'network error') }
        }
      }, [])

      /**
       * 早期版本 A1 / E7：`referenceOpenMode='browser-tab'`（早期版本 R2 旧行为，兼容保留）——
       * `window.open` 同源只读预览 + 端点失败可见性探针 + popup-blocked 可见失败。
       */
      const openReferenceDocViaBrowserTab = useCallback(async (target, failVisible) => {
        const sessionId = readSessionId()
        if (sessionId === undefined) return await failVisible('no-session', 'preview')
        const url = referencePreviewUrl(baseRef.current, sessionId, target)
        if (url === '') return await failVisible('no-url', 'preview')
        let opened
        try {
          opened = typeof window !== 'undefined' && typeof window.open === 'function' ? window.open(url, '_blank') : undefined
        } catch {
          opened = undefined
        }
        if (opened === null || opened === undefined) return await failVisible('popup-blocked', 'preview')
        // 端点失败的可见性探针（新窗口里的 JSON 错误不足以让面板"有反应"）。
        try {
          const probe = await request(url, { method: 'GET', headers: { accept: 'application/json' } })
          if (!mountedRef.current) return
          if (probe.ok !== true) {
            const data = isObject(probe.data) ? probe.data : {}
            const code = firstString(data.code, probe.code) ?? 'unknown'
            const message = firstString(data.message, probe.message) ?? ''
            await failVisible(message !== '' ? `${code}: ${message}` : code, 'preview')
          }
        } catch {
          /* 探针只是可见性补充：打开窗口本身已给出结果，探针异常不重复提示。 */
        }
      }, [readSessionId])

      /**
       * 早期版本 R2：打开动作的**即时日志**（console.log 带客户端构建标识）。
       * 宿主窗口可开 devtools 时直接看到请求/结果；⛔ 不新增端点/工具/事件 kind。
       */
      const logReferenceOpen = useCallback((event, detail) => {
        try {
          const payload = isObject(detail) ? detail : {}
          console.log(`[superagent][reference-open] ${event}`, JSON.stringify({ build: CLIENT_BUILD, ...payload }))
        } catch { /* console 不可用/序列化异常不阻断打开流程 */ }
      }, [])

      /**
       * 早期版本 T7：参考文档「打开」按设置 `referenceOpenMode` 分支：
       *  - **system（默认）**：`POST {base}/open-file` ⇒ 宿主按 **Windows 系统默认关联** 打开（无默认关联
       *    ⇒ OS 原生「打开方式」选择器；⛔ 不硬编码任何应用）。按用户要求
 * ⇒ 点击**不显示** pending 文案、成功**不显示**任何成功提示
       *    （顶部 actionNotice / 区内内联都不写；仅保留按钮禁用忙态防重复点击、无文字）；
       *    **失败仍必须可见**（顶部 + 区内内联 error + 复制路径兜底）；平台无系统 opener ⇒ 保留可见降级只读预览；
       *  - **preview**：同源只读预览文本渲染在面板内（≤200000 字符截断；非文本/4xx 可见说明 + 复制路径）；
       *  - **browser-tab**：早期版本旧行为（window.open 同源 /file-preview + 端点失败探针 + popup-blocked 可见）。
       */
      const openReferenceDoc = useCallback(async (pathValue) => {
        const target = firstString(pathValue)
        /**
         * 参考文档区内联状态（点击处可见）。早期版本 T7：只用于「失败/降级必须可见」与按钮忙态
         * （status='pending' 时按钮禁用、**不渲染文字**；成功清空状态、⛔ 不显示成功文案）。
         */
        const setOpenStatus = (status, text) => {
          if (!mountedRef.current) return
          setReferenceOpenStatus({ status, path: target ?? '', text })
        }
        const clearOpenStatus = () => {
          if (!mountedRef.current) return
          setReferenceOpenStatus(undefined)
        }
        // 失败可见 + 复制路径兜底；kind='preview' 沿用 早期版本预览文案，否则用 早期版本「无法打开」文案。
        const failVisible = async (detail, kind) => {
          let copied = false
          try {
            copied = target !== undefined ? await copyText(target) : false
          } catch {
            copied = false
          }
          if (!mountedRef.current) return
          const values = { detail: typeof detail === 'string' && detail !== '' ? detail : 'unknown', path: target ?? '—' }
          const preview = kind === 'preview'
          const text = copied
            ? t(preview ? 'referenceDocs.previewFailedCopied' : 'referenceDocs.openFailedCopied', values)
            : t(preview ? 'referenceDocs.previewFailed' : 'referenceDocs.openFailed', values)
          setActionNotice({ kind: 'error', text })
          // 判据②：失败也在参考文档区**内联**可见（顶部 actionNotice 在长面板里可能落在视口外）。
          setOpenStatus('error', text)
        }
        if (target === undefined) return await failVisible('no-path', 'open')
        const sessionId = readSessionId()
        if (sessionId === undefined) return await failVisible('no-session', 'open')
        const mode = referenceOpenModeOf(board?.settingsReadonly)
        if (mode === 'browser-tab') return await openReferenceDocViaBrowserTab(target, failVisible)
        const previewUrl = referencePreviewUrl(baseRef.current, sessionId, target)
        if (mode === 'preview') {
          if (previewUrl === '') return await failVisible('no-url', 'preview')
          const loaded = await fetchReferencePreview(previewUrl)
          if (!mountedRef.current) return
          if (loaded.ok !== true) {
            if (loaded.code === 'preview-unsupported') {
              let copied = false
              try {
                copied = await copyText(target)
              } catch {
                copied = false
              }
              if (!mountedRef.current) return
              const copiedText = copied ? t('referenceDocs.copied', { path: target }) : t('referenceDocs.copyFailed', { path: target })
              const text = `${t('referenceDocs.previewUnsupported', { detail: loaded.message })} ${copiedText}`
              setActionNotice({ kind: 'error', text })
              setOpenStatus('error', text)
              return
            }
            await failVisible(loaded.message, 'preview')
            return
          }
          setReferencePreview({ path: target, text: loaded.text, truncated: loaded.truncated === true })
          setActionNotice(undefined)
          clearOpenStatus()
          return
        }
        // system（默认）：宿主按 **Windows 系统默认关联** 打开（无关联 ⇒ OS 原生「打开方式」选择器）。
        // 用户 19:10：⇒ 点击**不写 pending 文案**，
        // 只置忙态（按钮禁用防重复点击、不显示文字）；随后发打开请求。
        setOpenStatus('pending')
        logReferenceOpen('request', { path: target, mode })
        const result = await request(referenceOpenUrl(baseRef.current), {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ sessionId, path: target }),
        })
        if (!mountedRef.current) return
        // 成功（200）：用户 19:10 ⇒ **零成功提示**（顶部 actionNotice 与区内内联都不写）；
        // 清掉忙态即可（按钮恢复可点）。code/opener 只进诊断日志（console），不进可见文案。
        if (result.ok === true) {
          clearOpenStatus()
          const data = isObject(result.data) ? result.data : {}
          logReferenceOpen('result', {
            path: target,
            code: firstString(data.code) ?? undefined,
            opener: firstString(data.opener) ?? firstString(data.mode) ?? undefined,
          })
          return
        }
        const data = isObject(result.data) ? result.data : {}
        const code = firstString(data.code, result.code) ?? 'unknown'
        const message = firstString(data.message, result.message) ?? ''
        // （「含平台不支持降级」） 宿主平台无系统默认程序 opener ⇒ **可见**降级为只读预览
        // （复用 browser-tab 兼容路径；⛔ 不静默 —— 先给可见提示，popup 被拦时其失败分支再覆盖为可见错误）。
        if (code === 'open-file/platform-unsupported') {
          const text = t('referenceDocs.degradedToBrowserTab', { path: target, detail: firstString(data.platform) ?? code })
          setActionNotice({ kind: 'error', text })
          setOpenStatus('degraded', text)
          logReferenceOpen('degraded', { path: target, code })
          await openReferenceDocViaBrowserTab(target, failVisible)
          return
        }
        logReferenceOpen('failed', { path: target, code, message })
        // 失败**必须可见**（顶部 + 区内内联 + 复制路径兜底）；结构化失败的可执行提示（如
        // `open-file/no-association` 的 data.hint：Windows 设置→默认应用）一并展示，不丢可操作信息。
        const hint = firstString(data.hint)
        const detail = message !== '' ? `${code}: ${message}` : code
        await failVisible(hint !== undefined && hint !== '' ? `${detail} — ${hint}` : detail, 'open')
      }, [openReferenceDocViaBrowserTab, readSessionId, board, logReferenceOpen])

      /** 面板「给秘书留言」提交：POST action note.add（写入即持久；秘书下次激活读取清空）。 */
      const submitNote = useCallback(async () => {
        if (noteBusy) return
        // 早期版本：未绑定会话工作区 ⇒ 不写备注（避免落到错误工作区）。
        if (readSessionId() === undefined) {
          setNoteNotice({ kind: 'error', text: t('board.binding.none') })
          return
        }
        const text = typeof noteText === 'string' ? noteText.trim() : ''
        if (text === '') return
        if (text.length > 4096 || (typeof TextEncoder === 'function' && new TextEncoder().encode(text).length > 4096)) {
          setNoteNotice({ kind: 'error', text: t('notes.tooLong') })
          return
        }
        setNoteBusy(true)
        setNoteNotice(undefined)
        try {
          // 2026-12-02 用户口径：留言固定投奔**本会话**（不再提供目标会话下拉）。
          // POST body 由 postAction 带 `sessionId` ⇒ 同时记 origin；`targetSessionId` 显式等于本会话，
          // 使消费侧只被本会话读取（不再落到「通用」）。
          const selfSessionId = readSessionId()
          const result = await postAction(baseRef.current, 'note.add', {
            text,
            ...(selfSessionId === undefined ? {} : { targetSessionId: selfSessionId }),
          }, selfSessionId)
          if (!mountedRef.current) return
          if (result.ok === true) {
            setNoteText('')
            setNoteNotice({ kind: 'ok', text: t('notes.saved') })
            void load({ silent: true })
          } else {
            setNoteNotice({ kind: 'error', text: `${t('action.failed')}: ${result.message ?? result.code ?? ''}` })
          }
        } finally {
          if (mountedRef.current) setNoteBusy(false)
        }
      }, [load, noteBusy, noteText, readSessionId])

      const view = board
      // 公告弹层缓存失效（用户报障修复）：看板 8s 轮询更新后 `view.announcement` 的
      // updatedAt/sha16/bytes 变化 ⇒ 弹层开着时立即重取（fail-soft 保留旧数据标 stale）；
      // 弹层关闭时只记指纹，下次打开仍会无条件重取。
      const announcementIdentity = isObject(view?.announcement)
        ? `${firstString(view.announcement.updatedAt) ?? ''}|${firstString(view.announcement.sha16) ?? ''}|${Number.isFinite(view.announcement.bytes) ? view.announcement.bytes : ''}`
        : ''
      const announcementIdentityRef = useRef('')
      useEffect(() => {
        const previous = announcementIdentityRef.current
        announcementIdentityRef.current = announcementIdentity
        if (previous === '' || previous === announcementIdentity) return
        if (announcementOpen !== true) return
        if (shouldRefetchAnnouncement(announcementData, view?.announcement) !== true) return
        void fetchAnnouncement({ force: true })
      }, [announcementIdentity, announcementOpen, announcementData, fetchAnnouncement, view?.announcement])
      // 早期版本 / F9-A R2：按快照 `panelSection` 分组渲染（board 行由 state-catalog 分区派生；
      // 旧服务端行缺该字段 ⇒ sectionRowsOf 原样返回 ⇒ 渲染逐字不变）。
      const tickets = sectionRowsOf(view?.tickets, 'tickets')
      const chains = sectionRowsOf(view?.chains, 'chains')
      const visibleChains = showDoneChains === true ? chains : chains.filter(chain => CHAIN_OPEN_STATUSES.includes(firstString(chain.status) ?? 'unknown'))
      // S-233237b7e4 / P2-R1：任务链区标题优先读 host `tasks.chains` + `tasks.folded.executionUnits`
      // （单一来源；缺失 ⇒ 逐字回退既有文案）。
      const chainsHeadingNote = chainsHeadingNoteOf(
        isObject(view?.tasks) ? view.tasks.chains : undefined,
        isObject(view?.tasks) ? view.tasks.folded : undefined,
        visibleChains.length,
      )
      // 顶层执行单元已取消（2026-12-02 用户明话「其余，尤其面板可以删了」）：原工单模块整区
      // （标题/计数/空态/截断说明 + `topLevelPlan` 口径函数 + `TicketTable` 列表）已整段删除；
      // `taskTickets` / `activeTopTickets` / `topLevelPlanView` / `topLevelTruncatedNote` 随之失去唯一消费方，
      // 一并删除（防复活由 m173 反向断言守护）。任务链区（ChainList）保留，链内执行单元在链行展开可见。
      // 顶层执行单元已取消（2026-12-02）：原 `activeTasksDetail`（看板标题明细「运行 X · 暂停 Y · 待你 Z」）
      // 与 `deliveryView`（父单交付行「已交付 = done − 已交接/已转化链父单」）唯一消费方都是已删除的工单区 ⇒
      // 连同 `activeTasksView` 一并删除；host 侧 `counts.delivery` 字段本身保留（⛔ 改数据契约）。
      // 早期版本 「需要你做什么」条目（无事项 ⇒ attention 空 ⇒ 整块不渲染）。
      // G4-R2b：行 = host 聚合行（`attentionRowsOf` 只做渲染投影；⛔ 不再本地派生）。
      const attention = useMemo(() => (view === undefined ? [] : attentionRowsOf(view)), [view])
      // 早期版本 R7-B2 / R4-01：顶部徽标计数接 host 单源（board `counts.needsAttention.total` =
      // host needs-attention.js#needsAttentionOf，与 superagent_status.needsAttention / 周期自检同一读数）。
      // G4-R2b（徽标=行数）：**徽标优先取渲染行数 `attention.length`**——行来自同一 host 聚合，二者
      // 恒等（`badge === panelRows.length` 可断言）；仅当 items 缺失（旧服务端只给 total）时回退 total，
      // 二者都缺 ⇒ 0（不渲染徽标，⛔ 不伪造）。
      const badgeAttentionCount = (() => {
        const countsView = isObject(view?.counts) ? view.counts : {}
        const needsAttentionCounts = isObject(countsView.needsAttention) ? countsView.needsAttention : {}
        if (Array.isArray(needsAttentionCounts.items)) return attention.length
        return Number.isFinite(needsAttentionCounts.total) ? needsAttentionCounts.total : attention.length
      })()
      const costView = isObject(view?.cost) ? view.cost : undefined
      const referenceDocs = asArray(view?.referenceDocs).filter(isObject)
      // 早期版本 R2 [H4]：面板底部只读「设置」区（只读行来自 board 快照；无写控件/不调 settings POST）。
      const settingsReadonlyView = isObject(view?.settingsReadonly) ? view.settingsReadonly : undefined
      const settingsReadonlyRows = settingsReadonlyView !== undefined ? asArray(settingsReadonlyView.rows).filter(isObject) : []
      const settingsReadonlyAvailable = settingsReadonlyView !== undefined && settingsReadonlyView.ok === true
      // 早期版本 [任务单 A]：活动心跳状态条（运行中/空闲 + 链进度 + 执行者 + 最后活动；8s 轮询刷新）。
      const activity = activityViewOf(view?.activity)
      const showsEmptyBackend = error !== undefined && board === undefined
      // 早期版本：项目公告快照 / 备注收件箱视图。
      const announcement = isObject(view?.announcement) ? view.announcement : undefined
      const notesView = isObject(view?.notes) ? view.notes : { ok: true, pending: 0, total: 0, exists: false, error: null, recentConsumed: [], pendingItems: [] }
      // 2026-12-02 用户看板：通告不再独立成区——由 host 聚合 notices 行（attentionRowsOf source=notices）生成 info 行
      // （「需要你做什么」内渲染 + 「知道了」清除）；数据源 notices 字段保留（旧客户端/工具只读兼容）。
      // 早期版本：运行中会话汇总（worker/manager/preparing + 一键跳转；无在跑 ⇒ 整段隐藏）。
      const runningRows = (() => {
        const raw = isObject(view?.activity) ? view.activity : {}
        const rows = []
        const seen = new Set()
        const push = (row) => {
          if (row === undefined) return
          const key = `${row.kind}:${row.sessionId ?? row.ticketId ?? row.key ?? ''}`
          if (seen.has(key)) return
          seen.add(key)
          rows.push({ key, ...row })
        }
        for (const worker of asArray(raw?.workers?.rows).filter(isObject)) {
          push({ kind: 'worker', sessionId: firstString(worker.sessionId), ticketId: firstString(worker.ticketId), startedAt: firstString(worker.startedAt, worker.lastEventAt) })
        }
        for (const chain of asArray(view?.chains).filter(isObject)) {
          if (!CHAIN_OPEN_STATUSES.includes(firstString(chain.status) ?? '')) continue
          push({ kind: 'manager', sessionId: firstString(chain.managerSessionId), ticketId: firstString(chain.currentTicketId), startedAt: firstString(chain.currentWorkerStartedAt, chain.updatedAt) })
        }
        for (const preparing of asArray(raw?.managers?.rows).filter(isObject)) {
          // 早期版本：陈旧「总管准备中」行（>10min 无进展）不显示（后端已标 stale）。
          if (preparing.stale === true) continue
          push({ kind: 'preparing', sessionId: undefined, ticketId: firstString(preparing.ticketId, preparing.id), startedAt: firstString(preparing.createdAt) })
        }
        // 长跑可见性 R1：把「有执行证据的在跑长跑」并入既有「运行中会话」汇总（后端 board.activity.longRuns
        // 只在有在跑执行证据时出现；旧服务端无该字段 ⇒ 行为逐字不变）。会话=claimedBy||injectedTo。
        for (const longrun of asArray(raw?.longRuns?.rows).filter(isObject)) {
          push({
            kind: 'longrun',
            sessionId: firstString(longrun.claimedBy, longrun.injectedTo),
            ticketId: undefined,
            startedAt: firstString(longrun.startedAt, longrun.lastProofAt),
          })
        }
        return rows.filter((row) => row.kind === 'preparing' || row.sessionId !== undefined)
      })()

      // 早期版本 A1 / E7：参考文档「打开」方式（数据源=面板已有只读设置投影；缺失/非法 ⇒ 默认 system）。
      const referenceOpenMode = referenceOpenModeOf(view?.settingsReadonly)

      return h('div', { style: S.root, 'data-superagent-board': 'm3' },
        // header
        h('div', { style: S.head },
          h('h2', { style: S.title }, t('board.title')),
          // 早期版本：header 显著显示「当前绑定会话/工作区」；未绑定显示「未绑定」。
          h(Tag, {
            text: mountedSessionId === undefined
              ? t('board.binding.none')
              : t('board.binding', {
                workspace: firstString(view?.workspace) ?? '…',
                session: shortSessionId(mountedSessionId),
              }),
            tone: mountedSessionId === undefined ? C.warning : C.info,
          }),
          h(Tag, { text: error === undefined ? t('board.badge.live') : t('board.badge.offline'), tone: error === undefined ? C.success : C.error }),
          badgeAttentionCount > 0 ? h(Tag, { text: t('board.badge.attention', { n: badgeAttentionCount }), tone: C.warning }) : null,
          // 早期版本：项目公告入口（有文件 ⇒ 显示 path/bytes/更新；未配置 ⇒ 说明如何创建）。
          h(Button, {
            label: announcement !== undefined && announcement.exists === true ? t('announcement.title') : t('announcement.missing'),
            onClick: () => void openAnnouncement(),
          }),
          notesView.pending > 0 ? h(Tag, { text: t('notes.pending', { n: notesView.pending }), tone: C.warning }) : null,
        ),
        // 早期版本：公告详情（弹层等价的内联只读区；点击后展开，Markdown 纯文本渲染不执行 HTML）。
        announcementOpen
          ? h('div', { style: S.section },
            h(SectionHead, {
              title: t('announcement.title'),
              extra: h(Button, { label: t('announcement.close'), onClick: () => closeAnnouncement() }),
            }),
            announcementBusy
              ? h('p', { style: S.note }, t('board.loading'))
              : (announcementData !== undefined
                ? (announcementData.ok === true
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                    h('p', { style: S.itemMeta }, t('announcement.meta', {
                      path: firstString(announcementData.path) ?? '—',
                      bytes: Number.isFinite(announcementData.bytes) ? announcementData.bytes : 0,
                      updatedAt: firstString(announcementData.updatedAt) !== undefined ? formatClock(announcementData.updatedAt) : '—',
                    })),
                    announcementData.stale === true ? h('p', { style: { ...S.itemMeta, color: C.warning } }, t('announcement.stale')) : null,
                    h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 300, overflowY: 'auto', margin: 0, fontSize: 11.5, fontFamily: 'inherit', color: C.secondary } }, firstString(announcementData.text) ?? ''),
                    h('div', { style: S.row }, h(Button, { label: t('announcement.copyPath'), onClick: () => void copyAnnouncementPath(announcementData.path) })),
                  )
                  : (announcementData.code === 'http-404'
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                      h('p', { style: S.note }, t('announcement.missing')),
                      h('p', { style: S.itemMeta }, t('announcement.missingHint', { path: firstString(announcementData?.announcement?.configuredPath) ?? '.superagent/公告.md' })),
                      announcement !== undefined && firstString(announcement.path) !== undefined
                        ? h('div', { style: S.row }, h(Button, { label: t('announcement.copyPath'), onClick: () => void copyAnnouncementPath(announcement.path) }))
                        : null,
                    )
                    : h('p', { style: S.banner }, t('announcement.openFailed', { code: `${announcementData.code ?? '?'} ${announcementData.message ?? ''}`.trim() }))))
                : (announcement === undefined || announcement.exists !== true
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                    h('p', { style: S.note }, t('announcement.missing')),
                    h('p', { style: S.itemMeta }, t('announcement.missingHint', { path: firstString(announcement?.configuredPath, announcement?.path) ?? '.superagent/公告.md' })),
                  )
                  : null)),
          )
          : null,
        // 早期版本 [任务单 A]：活动心跳条（"运行中：链 C-xxx 第 n/N 环 · 执行者 T-xxx 已运行 Xm · 最后活动 Ys 前"）。
        activity !== null
          ? h('div', { style: S.row }, h(Tag, { text: activity.text, tone: activity.tone }))
          : null,
        // O5-R2（D3）：子代理区**只显示四数**
        // `在册 N · 活跃 n · 待命 n · 已删除 N`（分母=DSH 子代理目录总数）；
        // **移除**「已归档/隐藏保留/可退役/跳过」显示行（API 内部字段保留）；note 更新为口径说明；
        // 读不全/不可用 ⇒ 显示 partial/不可用（⛔ 不伪造数字）。旧服务端（无 agentsPanel）⇒ 回退三数旧字段。
        (() => {
          const panel = view?.agentsPanel
          if (panel !== undefined && panel !== null) {
            const statsLine = panel.available === true
              ? `${t('agents.stats', {
                onDuty: panel.onDuty,
                active: panel.active,
                standby: panel.standby,
                purged: panel.purged,
              })}${panel.partial === true ? ` ${t('agents.partial')}` : ''}`
              : t('agents.unavailable', { reason: panel.reason ?? 'catalog-unavailable' })
            return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 }, 'data-superagent-agents-stats': 'r6' },
              h('p', { style: S.muted }, statsLine),
              h('p', { style: S.muted }, t('agents.note')),
            )
          }
          // 旧服务端兼容（早期版本 R4）：只给三数（在册/活跃/待命）；trashed/purged
          // 旧字段缺失 ⇒ 显示「—（旧服务端不可用）」占位（⛔ 不把未知当 0 伪造；三数缺失同样占位）。
          if (view?.agents === undefined || view?.agents === null) return null
          if (!(view.agents.onDuty > 0 || view.agents.total > 0)) return null
          const numOrDash = value => (Number.isFinite(value) ? value : '—')
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 }, 'data-superagent-agents-stats': 'legacy' },
            h('p', { style: S.muted }, t('agents.statsLegacy', {
              onDuty: numOrDash(view.agents.onDuty),
              active: numOrDash(Number.isFinite(view.agents.activeOnDuty) ? view.agents.activeOnDuty : view.agents.active),
              standby: numOrDash(view.agents.standby),
            })),
          )
        })(),
        // 早期版本 / 0.6.30：面板「总 token」真实会话用量 —— 5 项明细 + 可选工作区合计第二行；
        // 取不到如实标 reason（不估算）。
        costView !== undefined
          ? (() => {
            const lines = costLinesOf(costView)
            if (lines.length === 0) return null
            return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              ...lines.map((line, index) => h('p', { key: `cost-line-${index}`, style: S.muted }, line)))
          })()
          : null,
        // 早期版本 「需要你做什么」区（显著位置；无事项整块隐藏；默认折叠前 3 条）。
        h(NeedsYouPanel, { items: attention, expanded: needsYouExpanded, onToggle: toggleNeedsYou, busy: busyAction, onAction: item => void runAction(item) }),
        h('div', { style: S.toolbar },
          h(Button, { label: refreshing ? t('board.refreshing') : t('board.refresh'), disabled: refreshing, onClick: () => void load({}) }),
          // 早期版本 R6：日报下线 ⇒ 删除旧日报按钮（后端日报 action 同步删除）。
          h('span', { style: S.muted }, updatedAt !== undefined ? t('board.updatedAt', { time: formatClock(updatedAt) }) : t('board.never')),
          view?.workspace ? h('span', { style: S.muted }, `· ${view.workspace}`) : null,
          // 早期版本 R2 [判据③]：客户端构建标识（面板顶部常驻；刷新后面板显示 早期版本-r2 即新 bundle 生效）。
          h('span', { style: S.muted, 'data-superagent-client-build': CLIENT_BUILD }, t('board.clientBuild', { build: CLIENT_BUILD })),
        ),
        actionNotice !== undefined ? h('p', { style: actionNotice.kind === 'error' ? S.banner : S.ok }, actionNotice.text) : null,
        error !== undefined
          ? h('div', { style: S.banner },
            h('strong', null, `${t('board.error.title')}${error.code ? ` (${error.code})` : ''}`),
            '\n', error.message !== '' ? error.message : t('board.error.hint'),
            showsEmptyBackend ? `\n${t('empty.backend')}` : null,
          )
          : null,
        loading && view === undefined ? h('p', { style: S.note }, t('board.loading')) : null,
        // 早期版本：未绑定会话工作区 ⇒ 空态（不请求数据、不回落全局 active workspace）。
        unbound && view === undefined
          ? h('div', { style: S.section },
            h(SectionHead, { title: t('board.unbound.title') }),
            h('p', { style: S.note }, t('board.unbound.hint')),
          )
          : null,

        // 早期版本：运行中会话（worker/manager/preparing + 一键跳转；active=0 时整段隐藏）。
        runningRows.length > 0
          ? h('div', { style: S.section },
            h(SectionHead, { title: t('running.title'), note: `${runningRows.length}` }),
            ...runningRows.slice(0, 12).map((row) => h('div', { key: row.key, style: S.row },
              h(Tag, { text: row.kind === 'worker' ? '执行者' : (row.kind === 'manager' ? '总管' : (row.kind === 'longrun' ? '长跑' : '总管准备中')), tone: (row.kind === 'worker' || row.kind === 'longrun') ? C.info : C.warning }),
              h('p', { style: { ...S.itemMeta, ...S.grow } }, `${t('chains.round.ticket')}：${firstString(row.ticketId) ?? '—'}${row.startedAt !== undefined ? ` · ${t('running.elapsed', { elapsed: elapsedSince(row.startedAt) })}` : ''}`),
              row.sessionId !== undefined
                ? sessionLink(row.sessionId, (sessionId) => void openSessionOrCopy(sessionId), `running-${row.key}`)
                : null,
            )),
          )
          : null,

        // ① 任务链
        // 用户原话「面板里面执行单元是什么玩意？和任务链合并了。」⇒ 主区先列任务链（块内容逐字不变，只前置）。
        h('div', { style: S.section },
          h(SectionHead, {
            title: t('chains.title'),
            note: chainsHeadingNote,
            // 早期版本：任务链模块自己的「显示已完成」。
            extra: h(Button, {
              label: showDoneChains === true ? t('board.hideDoneChains') : t('board.showDoneChains'),
              kind: showDoneChains === true ? 'primary' : undefined,
              onClick: toggleDoneChains,
            }),
          }),
          h(ChainList, { chains, busy: busyAction, onAction: item => void runAction(item), showDone: showDoneChains, onOpenSession: sessionId => void openSessionOrCopy(sessionId), expandedIds: expandedChains, onToggleExpand: toggleChainExpanded, abandonedExpanded: abandonedChainsExpanded, onToggleAbandoned: toggleAbandonedChains, ticketList: view?.tickets }),
        ),

        // ② 顶层执行单元 —— **整区已删除**（2026-12-02 用户明话「其余，尤其面板可以删了」；
        // 口径「顶层执行单元已取消」）。原区 = 标题/计数/空态/截断说明 + `TicketTable` 列表 + `delivery` 交付行。
        // 删除后顶层票在面板不再有任何入口（数据侧由 T5 清理；`chain-required.js` 软警告判据按用户明话保留）。
        // 两态安全：本区不存在 ⇒ 无任何读路径（旧快照多给的 `topTickets`/`topLevel` 仅在归一化时被丢弃/不投影）

        // ②b 早期环4 attempt2 [REVIEW 阻断3 修复]：暂停审核（只读；无 pending/最近记录整段隐藏）。
        h(PauseAuditPanel, { pauseAudit: view?.pauseAudit }),

        // ③ 授权范围（独立面板区；只读零写入：scope 全派生视图 + 收口门 closure 读取；无 scope 时整段不渲染）。
        // 区块顺序：任务链 → **授权范围** → 项目参考文档（F9-E E2 起推荐待办区已移除）。
        h(ScopesPanel, { scopesView: view?.scopes, abandonedExpanded: abandonedScopesExpanded, onToggleAbandoned: toggleAbandonedScopes }),

        // 早期版本：项目参考文档（只给链接，点击打开文件；不做全量渲染）。
        // 早期版本 R2 [H3]：**置顶必读区** —— A 公告/env/habits → C 档案七槽位 → D 暂停/交接/授权范围 → E 用户级 pointer；
        // 组序/组标签来自 host 快照（`reference-docs.js` 单一来源）；存在列链接、「缺失」如实标、E 组只列路径不读内容。
        // 早期版本 R2 D1 「打开」改为**同源只读预览端点**
        // （`/superagent/api/file-preview?sessionId&path`）新窗口打开；⛔ 不再用裸 `file:///`（http 页面被拦且静默）；
        // 端点失败/popup 被拦 ⇒ 面板可见错误提示 + 复制路径（见 `openReferenceDoc`）。
        // 早期版本 A1 / E7：**默认改系统默认程序**（桌面应用下 window.open
        // 静默失效）⇒「打开」按设置 `referenceOpenMode` 渲染：system/preview=button（无 href/target，
        // 点后走 host `POST /open-file` 或面板内只读预览）；browser-tab=旧 `<a href=/file-preview target=_blank>`。
        // 早期版本 T7：打开 = Windows 系统默认关联 / 原生「打开方式」选择器，
        // ⛔ 不硬编码应用（按用户要求原话）；点击/成功均**不显示文案**，失败仍可见。
        // 早期版本 Ring3 F1：列表容器高度受限 + 内部垂直滚动（`S.docScroll`），不拉长面板。
        h('div', { style: S.section, 'data-superagent-reference-docs': 'dev77r2' },
          h(SectionHead, { title: t('referenceDocs.title'), note: `${referenceDocs.length}` }),
          // 早期版本 T7：区内内联状态**只渲染失败/降级**（成功零提示；pending 仅用于按钮忙态、不渲染）。
          referenceOpenStatus !== undefined
            && (referenceOpenStatus.status === 'error' || referenceOpenStatus.status === 'degraded')
            ? h('p', {
              style: referenceOpenStatus.status === 'error' ? S.banner : { ...S.note, color: C.warning },
              'data-superagent-doc-open-notice': 'true',
              'data-superagent-doc-open-status': referenceOpenStatus.status,
            }, typeof referenceOpenStatus.text === 'string' ? referenceOpenStatus.text : '')
            : null,
          referenceDocs.length === 0
            ? h('p', { style: S.note }, t('referenceDocs.none'))
            : h('div', { style: S.docScroll, 'data-superagent-doc-scroll': 'm46' },
              ...groupReferenceDocsOf(referenceDocs).flatMap((group) => {
                const groupHead = h('p', {
                  key: `ref-group-${group.group}`,
                  style: S.docGroupHead,
                  'data-superagent-doc-group': group.group,
                }, `${group.label}${group.pinned === true ? ` · ${t('referenceDocs.pinnedNote')}` : ''}（${group.items.length}）`)
                const itemRows = group.items.map((doc) => {
                  const docPath = firstString(doc.path)
                  const path = docPath ?? '—'
                  const label = firstString(doc.label) ?? path
                  const pointer = doc.pointer === true
                  const missing = doc.exists === false
                  // 仅有路径且非 pointer/缺失行才可「打开」；URL 由纯函数生成（Node 侧单测同一份源码）。
                  const previewUrl = pointer === false && missing === false && docPath !== undefined && mountedSessionId !== undefined
                    ? referencePreviewUrl(baseRef.current, mountedSessionId, docPath)
                    : ''
                  return h('div', {
                    key: firstString(doc.id) ?? `${group.group}:${path}`,
                    style: S.row,
                    'data-superagent-doc-row': pointer === true ? 'pointer' : (missing === true ? 'missing' : 'exists'),
                    ...(missing === true ? { 'data-superagent-doc-missing': 'true' } : {}),
                  },
                  h('p', { style: { ...S.itemMeta, ...S.grow, margin: 0 } },
                    `${label} · ${path}`,
                    missing === true ? ` · ${t('referenceDocs.missing')}` : null,
                    pointer === true ? ` · ${t('referenceDocs.pointer')}` : null),
                  previewUrl !== ''
                    ? referenceOpenMode === 'browser-tab'
                      // 兼容模式（早期版本旧行为）：旧 `<a href=/file-preview target=_blank>` 契约保留。
                      ? h('a', {
                        href: previewUrl,
                        target: '_blank',
                        rel: 'noreferrer',
                        style: S.link,
                        'data-superagent-doc-open': 'browser-tab',
                        onClick: (event) => {
                          try { event.preventDefault() } catch { /* ignore */ }
                          void openReferenceDoc(docPath)
                        },
                      }, t('referenceDocs.open'))
                      // 默认（system）/面板预览（preview）：button，无 href/target ⇒ 不依赖浏览器导航能力。
                      : h('button', {
                        type: 'button',
                        style: S.link,
                        'data-superagent-doc-open': referenceOpenMode,
                        // 早期版本 T7：正在打开该路径时按钮禁用（仅忙态、不显示文字；成功即恢复可点）。
                        disabled: referenceOpenStatus !== undefined
                          && referenceOpenStatus.status === 'pending'
                          && referenceOpenStatus.path === docPath,
                        onClick: () => void openReferenceDoc(docPath),
                      }, t('referenceDocs.open'))
                    : null,
                  // E 组只列路径 pointer（不读跨区内容）⇒ 不提供打开/复制按钮；其余行保留复制路径。
                  pointer === true
                    ? null
                    : h(Button, { label: t('referenceDocs.copy'), onClick: () => void copyReferencePath(path) }),
                  )
                })
                return [groupHead, ...itemRows]
              })),

          // 早期版本 A1 / E7：`referenceOpenMode='preview'` 的**面板内只读预览**（文本；截断提示可见；
          // 关闭按钮只清本地状态，无写请求）。
          referencePreview !== undefined
            ? h('div', { style: S.docPreview, 'data-superagent-reference-preview': 'inline' },
              h('div', { style: S.row },
                h('p', { style: { ...S.itemMeta, ...S.grow, margin: 0 } }, t('referenceDocs.previewTitle', { path: referencePreview.path })),
                h(Button, { label: t('referenceDocs.previewClose'), onClick: () => setReferencePreview(undefined) })),
              h('pre', { style: S.docPreviewText, 'data-superagent-reference-preview-text': 'true' }, referencePreview.text ?? ''),
              referencePreview.truncated === true ? h('p', { style: S.muted }, t('referenceDocs.previewTruncated')) : null)
            : null,
        ),

        // 压缩角标（M2 若有记录则显示，无则不显示）→ 早期版本 Ring4 D2 改为「计数口径」一行：
        // 「根会话：成功 N／子会话：待 lead 代压缩 M」。数据源 board 快照 `compression`
        // （与 `superagent_compression_status.summary.line` 同源单点实现）；缺失/旧形状 ⇒ 不渲染
        // （不伪造 0/成功）。链行内的单链压缩结果仍由 chainRow 字段展示。
        view?.compression !== null && view?.compression !== undefined
          && typeof view.compression.summary === 'string' && view.compression.summary !== ''
          ? h('p', { style: S.muted, 'data-superagent-compression-summary': 'm47' }, t('compression.summary', { line: view.compression.summary }))
          : null,

        // 早期版本 R4：里程碑占比门跳过只读显示（早期版本 D11）。
        // 数据源 board 快照 `compression.milestoneSkip`（host 从 events.jsonl 的
        // `milestone/skipped-below-ratio` 审计事件只读投影）；无记录/缺 summary ⇒ 不渲染（不伪造 0）。
        // 显示事件时间（formatClock）：只读投影是「最近一次」快照而非当前状态，时间让陈旧性可见。
        (() => {
          const skip = view?.compression !== null && view?.compression !== undefined
            && isObject(view.compression.milestoneSkip) ? view.compression.milestoneSkip : null
          if (skip === null || typeof skip.summary !== 'string' || skip.summary === '') return null
          const at = firstString(skip.at) !== undefined ? formatClock(skip.at) : '—'
          return h('p', { style: S.muted, 'data-superagent-compression-milestone-skip': 'dev75r4' }, t('compression.milestoneSkip', { line: skip.summary, at }))
        })(),

        // F11/R4：
        // CONTEXT BREAKDOWN 只读显示（board 快照 `compression.breakdown`，与压缩摘要/里程碑行同段）。
        // 数据源=面板既有刷新节奏（⛔ 无新轮询/推送）；旧服务端缺 breakdown / 缺字段 ⇒ **不渲染**（不伪造 0）。
        // 不可得（available:false）⇒ 如实「不可得（reason）」，不显示 0。
        (() => {
          const breakdown = view?.compression !== null && view?.compression !== undefined && isObject(view.compression.breakdown)
            ? view.compression.breakdown
            : null
          if (breakdown === null || breakdown.available !== true) return null
          const rows = []
          // dev98 T2：会话归属行（`breakdown.sessionId` 优先，回退 `view.compression.sessionId`；
          // 旧服务端缺字段 ⇒ **不渲染该行**，⛔ 不伪造归属）。
          const breakdownSessionId = firstString(breakdown.sessionId) ?? firstString(view?.compression?.sessionId)
          if (breakdownSessionId !== undefined) {
            rows.push(h('p', {
              key: 'compression-breakdown-session',
              style: S.muted,
              'data-superagent-compression-breakdown': 'session',
            }, t('compression.breakdown.session', { session: shortSessionId(breakdownSessionId) })))
          }
          const tokens = isObject(breakdown.tokens) ? breakdown.tokens : null
          if (tokens !== null && tokens.available === true && isObject(tokens.categories)) {
            const numOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(Math.max(0, Math.round(value))) : '—')
            const pctOf = (row) => (isObject(row) && typeof row.share === 'number' && Number.isFinite(row.share) ? String(Math.round(row.share * 100)) : '—')
            const method = tokens.estimated === false
              ? t('compression.breakdown.methodMeasured')
              : t('compression.breakdown.methodEstimated')
            rows.push(h('p', { key: 'compression-breakdown-tokens', style: S.muted, 'data-superagent-compression-breakdown': 'tokens' },
              t('compression.breakdown.tokens', {
                tool: numOf(tokens.categories.tool?.tokens),
                toolPct: pctOf(tokens.categories.tool),
                text: numOf(tokens.categories.text?.tokens),
                textPct: pctOf(tokens.categories.text),
                summaries: numOf(tokens.categories.summaries?.tokens),
                summariesPct: pctOf(tokens.categories.summaries),
                total: numOf(tokens.total),
                method,
              })))
          } else if (tokens !== null && typeof tokens.reason === 'string' && tokens.reason !== '') {
            rows.push(h('p', { key: 'compression-breakdown-tokens', style: S.muted, 'data-superagent-compression-breakdown': 'tokens-unavailable' },
              t('compression.breakdown.tokensUnavailable', { reason: tokens.reason })))
          }
          const blocks = isObject(breakdown.blocks) ? breakdown.blocks : null
          if (blocks !== null && blocks.available === true && Number.isInteger(blocks.total)) {
            const itemText = Array.isArray(blocks.items)
              ? blocks.items.slice(-3).map((row) => {
                if (!isObject(row)) return '?'
                const bn = typeof row.bn === 'string' && row.bn !== '' ? row.bn : null
                const id = typeof row.compactionId === 'string' && row.compactionId !== '' ? row.compactionId : null
                if (bn !== null) {
                  return Number.isInteger(row.startSeq) && Number.isInteger(row.endSeq) ? `${bn}(seq ${row.startSeq}–${row.endSeq})` : `${bn}(seq ?)`
                }
                return id ?? '?'
              }).join(' · ')
              : ''
            rows.push(h('p', { key: 'compression-breakdown-blocks', style: S.muted, 'data-superagent-compression-breakdown': 'blocks' },
              itemText === ''
                ? t('compression.breakdown.blocksState', { count: blocks.total })
                : t('compression.breakdown.blocks', { count: blocks.total, items: itemText })))
          } else if (blocks !== null && typeof blocks.reason === 'string' && blocks.reason !== '') {
            rows.push(h('p', { key: 'compression-breakdown-blocks', style: S.muted, 'data-superagent-compression-breakdown': 'blocks-unavailable' },
              t('compression.breakdown.blocksUnavailable', { reason: blocks.reason })))
          }
          const decision = isObject(breakdown.lastDecision) && typeof breakdown.lastDecision.line === 'string' && breakdown.lastDecision.line !== ''
            ? breakdown.lastDecision
            : null
          if (decision !== null) {
            const at = firstString(decision.at) !== undefined ? formatClock(decision.at) : '—'
            // dev98 T2：决策行后缀只增会话归属（字段缺/旧快照 ⇒ 不拼，兼容）：
            //  `sessionUnknown:true` ⇒ 「历史/未知会话」；真实 `sessionId` ⇒ 「会话 <short>」。
            const attribution = decision.sessionUnknown === true
              ? t('compression.breakdown.decisionSessionUnknown')
              : (() => {
                const decisionSessionId = firstString(decision.sessionId)
                return decisionSessionId === undefined ? '' : t('compression.breakdown.decisionSession', { session: shortSessionId(decisionSessionId) })
              })()
            const decisionText = t('compression.breakdown.decision', { at, line: decision.line }) + (attribution === '' ? '' : ` · ${attribution}`)
            rows.push(h('p', { key: 'compression-breakdown-decision', style: S.muted, 'data-superagent-compression-breakdown': 'decision' }, decisionText))
          }
          return rows.length === 0 ? null : rows
        })(),

        // 早期版本 「给秘书留言」输入栏移到面板最下面（功能不动）。
        // 2026-12-02 用户口径（「按上下文分布那样，也搞成会话级的，给本会话秘书留言即可，
        // 去掉选择会话那栏，视觉上和上下文分布放同一版块」）：
        // 留言固定投奔**本会话**（targetSessionId=mountedSessionId），不再提供目标会话下拉。
        // 与「上下文分布」同段渲染（紧随其 breakdown 行之后 ⇒ 同一版块视觉归组）。
        (() => {
          if (mountedSessionId === undefined) return null
          return h('div', { style: S.section, 'data-superagent-notes-position': 'm30-bottom', 'data-superagent-notes-scope': 'this-session' },
            h(SectionHead, { title: t('notes.title'), note: t('notes.pending', { n: notesView.pending }) }),
            h('p', { style: S.itemMeta, 'data-superagent-notes-target-label': 'this-session' }, t('notes.target.thisSession', { session: shortSessionId(mountedSessionId) })),
            h('textarea', {
              value: noteText,
              placeholder: t('notes.placeholder'),
              rows: 3,
              style: { width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit', fontSize: 12, lineHeight: 1.4, padding: '6px 8px', borderRadius: 6, border: `1px solid ${C.border}`, background: 'transparent', color: C.label },
              onChange: (event) => setNoteText(event?.target?.value ?? ''),
            }),
            h('div', { style: S.row },
              h(Button, { label: t('notes.submit'), kind: 'primary', disabled: noteBusy || unbound || (typeof noteText === 'string' && noteText.trim() === ''), onClick: () => void submitNote() }),
              noteNotice !== undefined ? h('span', { style: noteNotice.kind === 'error' ? { ...S.banner, whiteSpace: 'normal' } : S.ok }, noteNotice.text) : null,
            ),
            asArray(notesView.recentConsumed).filter(isObject).slice(0, 2).map((row) => {
              const targetId = firstString(row.targetSessionId)
              return h('p', { key: `note-consumed-${row.id}`, style: S.muted },
                t('notes.recent', { text: firstString(row.text) ?? '' }),
                ' ',
                h('span', {
                  style: { opacity: 0.85 },
                  'data-superagent-note-attribution': 't2',
                }, targetId === undefined
                  ? t('notes.attribution.none')
                  : t('notes.attribution.target', { session: shortSessionId(targetId) })))
            }),
          )
        })(),

        // 早期版本 R2：面板最下方只读「设置」长按钮（默认收起；localStorage 记忆可选）。
        // 展开 = 只读渲染 R1 schema 全部键：中文名/key/当前值/默认值/范围/影响/改法/风险；
        // 固定提示语「本区只读；如需修改请在对话中告知会话（秘书），由会话按口径执行并回显」+ 每条「改法：对话」
        // + 高风险「需用户明话」。⛔ 无 input/button 写控件、不调用 settings POST；收起 ⇒ 只渲染按钮本身
        // （不占面板空间、不注入提示词；数据层 `settingsReadonly` 仅是 board 快照只读派生，见 board.js/ch）。
        h('div', { style: S.section, 'data-superagent-settings-readonly-position': 'dev77r2' },
          h('button', {
            type: 'button',
            style: S.settingsToggle,
            'data-superagent-settings-toggle': 'dev77r2',
            'aria-expanded': readonlySettingsExpanded === true,
            onClick: () => toggleReadonlySettings(),
          }, readonlySettingsExpanded === true
            ? t('readonlySettings.collapse')
            : t('readonlySettings.expand', { n: settingsReadonlyRows.length })),
          readonlySettingsExpanded === true
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 }, 'data-superagent-settings-readonly': 'dev77r2' },
              h('p', { style: { ...S.itemMeta, color: C.warning } }, t('readonlySettings.hint')),
              settingsReadonlyAvailable !== true
                ? h('p', { style: S.note }, t('readonlySettings.unavailable'))
                : h('div', { style: S.settingsScroll, 'data-superagent-settings-rows': String(settingsReadonlyRows.length) },
                  ...settingsReadonlyRows.map((row) => h('div', {
                    key: row.key,
                    style: S.settingRow,
                    'data-superagent-setting': row.key,
                    'data-superagent-setting-risk': row.highRisk === true ? 'high' : row.risk,
                  },
                  h('p', { style: { ...S.settingHead, ...S.row } },
                    h('strong', null, row.label),
                    h('span', { style: S.muted }, ` ${row.key}`),
                    row.highRisk === true
                      ? h(Tag, { text: `${t('readonlySettings.highRisk')} · ${t('readonlySettings.userOnly')}`, tone: C.warning })
                      : h(Tag, { text: row.riskLabel ?? row.risk })),
                  h('p', { style: S.itemMeta }, `${t('readonlySettings.current', { value: row.currentText })} · ${t('readonlySettings.default', { value: row.defaultText })}`),
                  h('p', { style: S.itemMeta }, t('readonlySettings.range', { value: row.range })),
                  h('p', { style: S.itemMeta }, t('readonlySettings.impact', { value: row.impact })),
                  h('p', { style: S.itemMeta }, `${t('readonlySettings.change')}${row.highRisk === true ? ` · ${t('readonlySettings.userOnly')}` : ''}`),
                  )))
              )
            : null,
        ),
      )
    }

    // -----------------------------------------------------------------------
    // 右侧栏 tab 类型 + 席位
    // -----------------------------------------------------------------------
    function GuideIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.8 }),
        h('path', { d: 'M2 6h12' }),
        h('circle', { cx: 5, cy: 9.5, r: 1 }),
        h('path', { d: 'M7.5 9.5h4.5M7.5 12h3' }),
      )
    }

    function tabDefinition() {
      return {
        id: PACKAGE,
        kind: KIND,
        priority: 'extension',
        title: () => t('tab.title'),
        guide: [
          {
            id: 'open-superagent-board',
            order: 60,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: GuideIcon,
          },
        ],
      }
    }

    function TabTitle() {
      return h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t('tab.title'))
    }

    /**
     * 早期版本 / 0.6.31 Ring2 ⑰
     *
     * 会话行**递归**运行数徽标（slot: `sidebar.session.row.trailing`）：
     *  - DSH 原生 `StateDot state="ongoing"` 只统计**直接子会话**（runningChildCount）；本徽标显示**递归**运行数
     *    （含下级/孙会话），弥补"总管自行 spawn 的孙会话在跑但父会话空闲 ⇒ 状态点灭"的盲区；
     *  - 视觉**照抄** DSH primitives StateDot ongoing（证据：app.asar 的 dsh-web-frontend bundle
     *    `index-CSAdOBx6.css` + `index-Ciz7DZxv.js`，本轮已提取到 `_tmp/dev58/statedot-css-evidence.log`）：
     *    14×14、viewBox 0 0 24 24、track 不透明度 .25、arc stroke-dasharray 12 150 的 dash 动画 +
     *    1.5s linear 旋转；颜色 `var(--dsw-alias-label-tertiary)`；reduced-motion 降级为静态 18 150；
     *  - 仅当递归运行数 > 0 才渲染；无运行返回 null（**不占位**）；非交互（纯展示，无 onClick/键盘焦点）；
     *  - 根级每 `sessionRowBadgeIntervalSeconds`（默认 5s）轮询 `GET /superagent/api/session-badges?sessionId=`；
     * 后端 `enabled:false`（settings.sessionRowBadge=false）⇒ 停止轮询、不渲染（只本工作区）。
     */
    const BADGE_STORAGE_KEY = 'fw-supreagent.running-badge.v1'
    const BADGE_DEFAULT_INTERVAL_MS = 5000
    /** 徽标样式一次性注入（keyframes/尺寸/主题色照抄 DSH primitives StateDot ongoing）。 */
    function ensureRunningBadgeStyles() {
      try {
        if (typeof document === 'undefined') return
        if (document.querySelector('style[data-superagent-running-badge]') !== null) return
        const style = document.createElement('style')
        style.setAttribute('data-superagent-running-badge', 'true')
        style.textContent = `
.superagent-badge{display:inline-flex;align-items:center;gap:2px;flex:none;margin-inline-start:4px;line-height:1;vertical-align:middle;pointer-events:none}
.superagent-badge-spinner{flex:none;color:var(--dsw-alias-label-tertiary);display:block}
.superagent-badge-spinner-motion{transform-origin:center;animation:superagent-badge-spin 1.5s linear infinite}
.superagent-badge-spinner-track,.superagent-badge-spinner-arc{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
.superagent-badge-spinner-track{opacity:.25}
.superagent-badge-spinner-arc{stroke-dasharray:12 150;animation:superagent-badge-dash 1.5s ease-in-out infinite}
.superagent-badge-count{font-size:10px;line-height:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
@keyframes superagent-badge-spin{to{transform:rotate(360deg)}}
@keyframes superagent-badge-dash{0%{stroke-dasharray:12 150;stroke-dashoffset:0}50%{stroke-dasharray:24 150;stroke-dashoffset:-6}to{stroke-dasharray:12 150;stroke-dashoffset:0}}
@media (prefers-reduced-motion: reduce){.superagent-badge-spinner-motion,.superagent-badge-spinner-arc{animation:none}.superagent-badge-spinner-arc{stroke-dasharray:18 150;stroke-dashoffset:-3}}
`
        document.head.appendChild(style)
      } catch (error) {
        console.warn('[superagent] running badge styles failed:', error)
      }
    }
    /** 徽标轮询 store（跨会话行共享；空/0 不渲染；开关关闭不轮询）。 */
    function createRunningBadgeStore() {
      const states = new Map() // sessionId -> {running,direct,ok}
      const listeners = new Set() // cb()
      const tracked = new Set() // sessionId
      let timer
      let intervalMs = BADGE_DEFAULT_INTERVAL_MS
      let base = FALLBACK_BASES[0]
      let enabled = true
      let inFlight = false
      let disposed = false
      const emit = () => { for (const cb of [...listeners]) { try { cb() } catch { /* ignore */ } } }
      const setState = (sessionId, value) => { states.set(sessionId, value); emit() }
      const stopTimer = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined } }
      const startTimer = () => {
        if (disposed || !enabled) return
        stopTimer()
        timer = setInterval(() => { void poll() }, intervalMs)
      }
      const fetchOne = async (sessionId) => {
        const candidates = [base, ...FALLBACK_BASES.filter((item) => item !== base)]
        for (const candidate of candidates) {
          const result = await request(`${candidate}/session-badges?sessionId=${encodeURIComponent(sessionId)}`, { method: 'GET', headers: { accept: 'application/json' } })
          if (result.ok === true && isObject(result.data)) { base = candidate; return result.data }
          if (result.code !== 'http-404' && result.code !== 'http-405' && result.code !== 'http-501') return result
        }
        return undefined
      }
      const poll = async () => {
        if (inFlight || disposed || !enabled) return
        const ids = [...tracked].filter((id) => typeof id === 'string' && id !== '').slice(0, 20)
        if (ids.length === 0) return
        inFlight = true
        try {
          for (const sessionId of ids) {
            const data = await fetchOne(sessionId)
            if (disposed) return
            if (!isObject(data)) continue
            if (data.enabled === false) {
              // 本工作区关闭徽标 ⇒ 停止轮询、不渲染（只本工作区）。
              enabled = false
              stopTimer()
              for (const id of ids) setState(id, { running: 0, direct: 0, ok: true, disabled: true })
              continue
            }
            if (Number.isFinite(data.intervalSeconds) && data.intervalSeconds >= 3 && data.intervalSeconds <= 30) {
              const next = Math.round(data.intervalSeconds * 1000)
              if (next !== intervalMs) { intervalMs = next; try { localStorage.setItem(BADGE_STORAGE_KEY, String(intervalMs)) } catch { /* ignore */ } startTimer() }
            }
            // 长跑可见性 R1：既有徽标计数纳入「本会话后台 job / 长跑」——
            // running = 递归下级 + 运行中后台 job + 有执行证据的在跑长跑（旧服务端无后两字段 ⇒ 恒 0，文案不变）。
            const descendants = Number.isFinite(data.runningDescendants) ? data.runningDescendants : 0
            const jobs = Number.isFinite(data.runningJobs) ? data.runningJobs : 0
            const longRuns = Number.isFinite(data.runningLongRuns) ? data.runningLongRuns : 0
            const running = descendants + jobs + longRuns
            const direct = Number.isFinite(data.runningDirect) ? data.runningDirect : 0
            setState(sessionId, {
              running,
              direct,
              ok: data.ok !== false,
              // 仅服务端确实下发字段时记录（缺省 ⇒ undefined ⇒ tooltip 与旧版逐字一致）。
              ...(Number.isFinite(data.runningJobs) ? { jobs } : {}),
              ...(Number.isFinite(data.runningLongRuns) ? { longRuns } : {}),
            })
          }
        } catch (error) {
          console.warn('[superagent] running badge poll failed:', error)
        } finally {
          inFlight = false
        }
      }
      /** 会话行挂载时登记（返回取消订阅/解绑函数）。 */
      const track = (sessionId, onChange) => {
        ensureRunningBadgeStyles()
        const id = typeof sessionId === 'string' ? sessionId.trim() : ''
        if (id === '' || disposed) return () => {}
        tracked.add(id)
        if (typeof onChange === 'function') listeners.add(onChange)
        if (!enabled) return () => { listeners.delete(onChange) }
        if (timer === undefined) startTimer()
        void poll()
        return () => {
          try { listeners.delete(onChange) } catch { /* ignore */ }
          const stillUsed = [...listeners].length > 0
          if (!stillUsed) { stopTimer(); tracked.clear() }
        }
      }
      const get = (sessionId) => states.get(typeof sessionId === 'string' ? sessionId.trim() : '') ?? null
      const dispose = () => { disposed = true; stopTimer(); listeners.clear(); tracked.clear() }
      return { track, get, dispose, intervalMs: () => intervalMs }
    }
    const runningBadgeStore = createRunningBadgeStore()
    /** 会话行尾部徽标组件（照抄 DSH StateDot ongoing 旋转圈；0 不渲染）。 */
    function SessionRunningBadge({ sessionId }) {
      const [state, setState] = useState(() => runningBadgeStore.get(sessionId))
      useEffect(() => {
        const unsubscribe = runningBadgeStore.track(sessionId, () => setState(runningBadgeStore.get(sessionId)))
        setState(runningBadgeStore.get(sessionId))
        return unsubscribe
      }, [sessionId])
      const running = isObject(state) && Number.isFinite(state.running) ? state.running : 0
      if (running <= 0) return null
      const direct = Number.isFinite(state.direct) ? state.direct : 0
      // 长跑可见性 R1：服务端下发后台作业/长跑计数时才追加 tooltip 段（旧服务端 ⇒ 文案逐字同旧版）。
      const jobs = Number.isFinite(state.jobs) ? state.jobs : undefined
      const longRuns = Number.isFinite(state.longRuns) ? state.longRuns : undefined
      const title = `含下级 ${running} / 直接 ${direct}`
        + (jobs === undefined ? '' : ` / 后台作业 ${jobs}`)
        + (longRuns === undefined ? '' : ` / 长跑 ${longRuns}`)
      // 动画起点归零（照抄 primitives：animationstart 时把 startTime 设 0，避免挂载时相位跳变）。
      const resetAnimationStart = (node) => {
        try {
          if (node === null || node === undefined || typeof node.addEventListener !== 'function') return
          node.addEventListener('animationstart', () => {
            try {
              for (const animation of node.getAnimations?.({ subtree: true }) ?? []) animation.startTime = 0
            } catch { /* ignore */ }
          })
        } catch { /* ignore */ }
      }
      return h('span', {
        className: 'superagent-badge',
        title,
        'aria-label': title,
        role: 'img',
        'data-superagent-running-badge': 'true',
      }, [
        h('svg', {
          key: 'svg',
          ref: resetAnimationStart,
          className: 'superagent-badge-spinner',
          'data-state': 'ongoing',
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          'aria-hidden': 'true',
          focusable: 'false',
        }, h('g', { className: 'superagent-badge-spinner-motion' }, [
          h('circle', { key: 'track', className: 'superagent-badge-spinner-track', cx: '12', cy: '12', r: '9.5' }),
          h('circle', { key: 'arc', className: 'superagent-badge-spinner-arc', cx: '12', cy: '12', r: '9.5' }),
        ])),
        running > 1 ? h('span', { key: 'count', className: 'superagent-badge-count', 'aria-hidden': 'true' }, String(running)) : null,
      ])
    }
    /** 根级 slot 注册（sidebar.session.row.trailing；非交互图标；order 小值靠前）。 */
    function installSessionRunningBadge(scope) {
      try {
        const slots = scope?.slots
        if (slots === null || slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        // 声明方（dsh-client-ui-workspace）以 `{kind:'list',scope:'root',inline:true}` 声明；
        // 只接收 sessionId；空白行不渲染、空 slot 不占位（见其 README.zh.md / Rows.tsx:743）。
        if (typeof scope.effect === 'function') scope.effect(() => runningBadgeStore.dispose, 'superagent: running badge store')
        // P2-6：徽标样式标签随插件卸载移除（一次性注入时有存在性守卫，此处补反向清理）。
        if (typeof scope.effect === 'function') {
          scope.effect(() => () => {
            try {
              const style = typeof document !== 'undefined' && typeof document.querySelector === 'function'
                ? document.querySelector('style[data-superagent-running-badge]')
                : null
              if (style !== null && style !== undefined && typeof style.remove === 'function') style.remove()
            } catch { /* fail-soft：样式残留无害，不阻断卸载 */ }
          }, 'superagent: running badge styles')
        }
        scope.slots.inject('sidebar.session.row.trailing', () => scope.slots.register({
          name: 'sidebar.session.row.trailing',
          // 任务卡口径：id/key 都带（不同 DSH 版本 list slot 的注册标识字段名不同；多余字段被忽略）。
          key: 'superagent-running-badge',
          id: 'superagent-running-badge',
          order: 10,
        }, SessionRunningBadge))
      } catch (error) {
        console.warn('[superagent] running badge slot failed:', error)
      }
    }

    /**
     * 注册 tab 类型 + 正文/标题席位 + 每会话一次自动打开 + 卸载清理。
     * 结构沿用 M0 已验证样例（profile created-plugins 53c3fec4…/client.js:732-840）。
     */
    function mountSeat(scope) {
      const right = scope.sidebarRight
      const tabs = scope.sidebarRightTabs
      const disposers = []
      // 早期版本 / 0.6.31 Ring2 ⑰：会话行递归运行数徽标（root slot；与右侧栏 tab 独立安装/释放）。
      installSessionRunningBadge(scope)
      const opened = new Set()
      let retryTimer
      let retriesLeft = OPEN_RETRIES
      let unsubscribe

      const clearRetry = () => {
        if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
      }

      const closeOwnTabs = () => {
        let open = []
        try {
          open = right.openTabs.getSnapshot()
        } catch (error) {
          console.warn('[superagent] reading open tabs failed:', error)
          return
        }
        for (const tab of open) {
          if (tab === null || typeof tab !== 'object' || tab.kind !== KIND) continue
          try { right.closeIn(tab.sessionId, tab.tabId) } catch (error) { console.warn('[superagent] closing its own tab failed:', error) }
        }
      }

      const ensureOpen = () => {
        clearRetry()
        let sessionId
        let open
        try {
          sessionId = right.mounted.getSnapshot()
          open = right.openTabs.getSnapshot()
        } catch (error) {
          console.warn('[superagent] reading the sidebar state failed:', error)
          return
        }
        if (sessionId === undefined) return
        if (open.some(tab => tab.kind === KIND && tab.sessionId === sessionId)) { opened.add(sessionId); return }
        if (opened.has(sessionId)) return
        try {
          right.openTab(KIND)
          opened.add(sessionId)
        } catch (error) {
          if (retriesLeft <= 0) { console.warn('[superagent] opening the tab is not available yet:', error); return }
          retriesLeft -= 1
          retryTimer = setTimeout(ensureOpen, 500)
        }
      }

      const teardown = () => {
        clearRetry()
        if (unsubscribe !== undefined) {
          try { unsubscribe() } catch (error) { console.warn('[superagent] unsubscribing from the sidebar failed:', error) }
          unsubscribe = undefined
        }
        closeOwnTabs()
        for (const dispose of disposers.reverse()) {
          try { dispose() } catch (error) { console.warn('[superagent] disposing a registration failed:', error) }
        }
      }

      /**
       * 早期版本：把"当前屏幕上的会话 id"传给看板 —— 看板数据/动作
       * 必须按**该会话的工作区**取（按用户要求）。读不到就返回 undefined，
       * 客户端请求不带 sessionId，行为回退旧全局解析。
       */
      const readMountedSessionId = () => {
        try {
          const value = right.mounted.getSnapshot()
          return typeof value === 'string' && value !== '' ? value : undefined
        } catch {
          return undefined
        }
      }
      /**
       * 早期版本 [任务单 B]：会话跳转 —— 只读调研结论：DSH Web 客户端公开 `ctx.uiWorkspace.openSession(target)`
       * （ui-workspace 包；target=已知 Session id 或持久直接父子 subagent 地址；同步切换主区域 Conversation）。
       * 服务缺失/调用抛错 ⇒ 返回失败，由 Board 降级为"复制 sessionId + 提示"（不假装跳转）。
       */
      const openSessionById = (sessionId) => {
        const id = typeof sessionId === 'string' ? sessionId.trim() : ''
        if (id === '') return { ok: false, code: 'no-session-id', message: 'empty session id' }
        const nav = workspaceNav
        if (nav === undefined || nav === null || typeof nav.openSession !== 'function') {
          return {
            ok: false,
            code: 'jump-unavailable',
            message: nav === undefined || nav === null
              ? 'uiWorkspace service unavailable'
              : 'uiWorkspace.openSession is not a function',
          }
        }
        try {
          nav.openSession(id)
          return { ok: true, mode: 'jump' }
        } catch (error) {
          console.warn('[superagent] uiWorkspace.openSession failed:', error)
          return { ok: false, code: 'jump-failed', message: error instanceof Error ? error.message : String(error) }
        }
      }
      const Body = () => h(Board, { sessionIdOf: readMountedSessionId, openSession: openSessionById })
      disposers.push(tabs.register(tabDefinition()))
      disposers.push(scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({ name: 'sidebar.right.pane.tab', key: PACKAGE }, Body)))
      disposers.push(scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: PACKAGE }, TabTitle)))
      try { unsubscribe = right.mounted.subscribe(ensureOpen) } catch (error) { console.warn('[superagent] subscribing to the on-screen Session failed:', error) }
      ensureOpen()
      scope.effect(() => teardown, 'superagent: board tab, auto-open and teardown')
    }

    /** locale 注册/绑定（失败只用 zh 内置表，不影响面板）。 */
    function installCopy(scope, locale) {
      if (typeof locale?.register !== 'function' || typeof locale?.bind !== 'function') return
      try { translate = locale.bind(NS) } catch (error) { console.warn('[superagent] binding copy failed:', error) }
      scope.effect(() => {
        let dispose
        try { dispose = locale.register(NS, { zh, en }) } catch (error) { console.warn('[superagent] registering copy failed:', error) }
        return () => {
          try { if (typeof dispose === 'function') dispose() } catch (error) { console.warn('[superagent] releasing copy failed:', error) }
        }
      }, 'superagent: board copy')
    }

    /** 客户端插件入口（可选服务 + 右侧栏席位）。 */
    function apply(ctx) {
      ctx.inject(['locale'], localeScope => { installCopy(localeScope, localeScope.locale) })
      // 早期版本/46 [热修]：DSH Web 客户端公开的 Workspace 导航（openSession）；缺失时席位仍要装（降级复制）。
      // 早期版本 [热修根因]：inject 回调参数是 **scope**（与 installCopy 的 localeScope 同理），服务在
      // `scope.uiWorkspace`；早期版本直接把 scope 当服务 ⇒ `typeof nav.openSession !== 'function'` ⇒ 永远
      // jump-unavailable（用户"点了还在本会话"）。这里兼容两种形态。
      ctx.inject(['uiWorkspace'], ws => {
        workspaceNav = ws !== null && typeof ws === 'object' && ws.uiWorkspace !== undefined ? ws.uiWorkspace : ws
      })
      // 兜底：部分组合可直接通过 ctx.get('uiWorkspace') 取到服务。
      try {
        const direct = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
        if (direct !== undefined && direct !== null) workspaceNav = direct
      } catch {
        /* 兜底失败不影响席位安装 */
      }
      ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs'], seat => { mountSeat(seat) })
    }

    return { inject: [], apply }
  },
})
