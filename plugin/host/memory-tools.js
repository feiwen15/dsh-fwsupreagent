/**
 * memory-tools.js — M2.5 主会话"外置档案"工具面（7 个工具）。
 *
 * 合同：`docs/M2.5-接口约定.md §2`
 *   `export function createMemoryTools(service) -> Array<toolDefinition>`
 * 形状与 `tools-worker.js` / `tools-main.js` 一致：`{ name, description, parameters(JSON Schema), output, execute }`，
 * 可直接交给 `ctx.tools.register`（Lead 在 index.js 注册）。
 *
 * 约束（硬性）：
 *  - **零 `@deepseek-ai/*` import**；只 import `node:*` 与本地 `./storage.js`（`resolveWorkspace`）。
 *  - **不 import `./memory.js` 实现**：service 由 Lead 注入（`createMemoryService(ctx)` 的产物），
 * 本模块只按接口约定 duck-typing 调用，缺失方法返回 `{ok:false,code:'missing-api'}`，绝不抛。
 *  - execute 一律：取 ctx → `resolveWorkspace(ctx, exec)` → 调 service → JSON 安全结果；
 * 任何异常转成 `{ok:false, code, message}`。
 *
 * 使用时机（写进工具描述，模型据此选工具）：
 *  - 开工先 `superagent_memory_index` 拿索引；要看漂移/待批准/审计用 `superagent_memory_status`；
 *  - 工单完成自动落档由插件（MemoryService.onTicketEnd）负责，**用户不用手动**；
 *  - `_append` 只允许 history（只追加）；`_update_status` 只能改状态槽位；
 *  - `intro/charter/process/todo` 属"需批准"槽位，只能 `_request_approval` 生成待批准项，用户明确同意后才由调度层 `approve` 落盘；
 * 早期版本 R3：**todo 并入批准集合**（与 intro/charter/process 同级；未批准 append 结构化拒绝）。
 *  - `_archive` 30 天归档只移动不删除，手工归档必须用户批准（`approved:true`）；里程碑自动归档走
 *    MemoryService.autoArchive（按天切片/次日执行/只移不删），**不是本工具面**。
 */

import { objectSchema, resolveWorkspace } from './storage.js'
import { errorMessageOf as errorText, isNonEmptyString } from './status-normalize.js'

/** 7 个工具名（给 Lead/测试/看板用；顺序即注册顺序）。 */
export const MEMORY_TOOL_NAMES = Object.freeze([
  'superagent_memory_index',
  'superagent_memory_read',
  'superagent_memory_status',
  'superagent_memory_append',
  'superagent_memory_update_status',
  'superagent_memory_request_approval',
  'superagent_memory_archive',
])

/**
 * 档案槽位（与 `memory.js` 的 `MEMORY_SLOTS` 保持一致；本模块不 import 实现，故在此固定）。
 * 若 memory.js 的槽位集合变化，这里与 `docs/M2.5-接口约定.md §2` 一起改。
 */
export const MEMORY_SLOTS = Object.freeze(['index', 'intro', 'charter', 'status', 'process', 'history', 'todo'])
/**
 * 可追加槽位（历史只追加；待办 早期版本 R3 [H2] 并入需批准集合 —— 保留枚举以便给出**结构化批准拒绝**，
 * 而不是把调用方打成 invalid-slot）。
 */
export const APPEND_SLOTS = Object.freeze(['history', 'todo'])
/** 需批准槽位（介绍/总纲/流程/**待办**；早期版本 R3  todo 与它们同级）。 */
export const APPROVAL_SLOTS = Object.freeze(['intro', 'charter', 'process', 'todo'])

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (code, message) => ({ ok: false, code, message })

/** JSON 安全副本（工具结果必须是 JSON；render 会 JSON.stringify）。 */
function plain(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return { ok: false, code: 'not-serializable', message: 'result was not JSON-serializable' }
  }
}

/** 共享输出契约：一段文本装 JSON（与 tools-main/tools-worker 相同）。 */
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/** 当前 Host ctx（createMemoryTools 第二参数优先；否则由 setMemoryToolsContext 注入）。 */
let hostCtx

/**
 * 注入 Host ctx（Lead 在 `apply(ctx)` 里调用一次即可；之后 `createMemoryTools(service)` 不带 ctx 也能工作）。
 * @param {object} ctx
 * @returns {boolean} 是否接受
 */
export function setMemoryToolsContext(ctx) {
  hostCtx = isObject(ctx) ? ctx : undefined
  return hostCtx !== undefined
}

/** 从 ctx 安全取服务（ctx.tools / ctx.get('tools')）。 */
function serviceOf(ctx, name) {
  try {
    if (ctx?.[name] !== undefined) return ctx[name]
    if (typeof ctx?.get === 'function') return ctx.get(name)
  } catch {
    /* 服务缺失或 get 抛错都按不可用处理 */
  }
  return undefined
}

/** 找 service 上第一个可用的方法。 */
function methodOf(service, names) {
  if (!isObject(service)) return undefined
  for (const name of names) {
    if (typeof service[name] === 'function') return { name, fn: service[name] }
  }
  return undefined
}

/**
 * 调一个 service 方法（缺失/抛错都转成失败对象）。
 * @param {object} service 注入的 MemoryService
 * @param {string[]} names 候选方法名（接口演化时的兼容顺序）
 * @param {unknown[]} args 参数
 */
async function invoke(service, names, args) {
  const method = methodOf(service, names)
  if (!method) {
    return fail('missing-api', `MemoryService 缺少方法 ${names.join('/')}（未注入或版本不匹配；见 docs/M2.5-接口约定.md §1）`)
  }
  try {
    const result = await method.fn.apply(service, args)
    return result === undefined ? { ok: true } : result
  } catch (error) {
    return fail('service-error', `${method.name}: ${errorText(error)}`)
  }
}

/** 把 workspace 并进成功结果；失败结果原样返回（保留 service 的 code/message）。 */
function withWorkspace(workspace, result) {
  if (isObject(result) && result.ok === false) return result
  if (isObject(result)) return { ...result, workspace }
  return { ok: true, workspace, result }
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * 创建 7 个主会话档案工具。
 *
 * @param {object|null} service MemoryService（Lead 用 `createMemoryService(ctx, opts)` 创建后注入；
 * 本模块不 import memory.js。缺失时工具仍可注册，execute 返回 `missing-api`）
 * @param {{ctx?: object}} [options] 可选：直接绑定 Host ctx（否则用 setMemoryToolsContext 注入的）
 * @returns {Array<{name:string, description:string, parameters:object, output:object,
 *   execute:(args:object, exec:object)=>Promise<object>}>}
 */
export function createMemoryTools(service, options = {}) {
  const providedCtx = isObject(options) && isObject(options.ctx) ? options.ctx : undefined
  const ctxOf = () => providedCtx ?? hostCtx

  /** 统一包装：取 ctx → 解析 workspace → 调 handler → JSON 安全返回；任何异常都不抛。 */
  const run = handler => async (rawArgs, exec) => {
    try {
      const ctx = ctxOf()
      if (!ctx) {
        return fail('no-context', '档案工具需要 Host ctx：秘书需在 apply(ctx) 里调用 setMemoryToolsContext(ctx) 或 createMemoryTools(service, { ctx })')
      }
      const workspace = resolveWorkspace(ctx, exec)
      if (!isNonEmptyString(workspace)) return fail('no-workspace', '无法解析当前会话的工作区')
      const args = isObject(rawArgs) ? rawArgs : {}
      const result = await handler({ ctx, workspace, args, exec })
      return plain(result)
    } catch (error) {
      return fail('memory-tool-failed', errorText(error))
    }
  }

  return [
    {
      name: 'superagent_memory_index',
      description:
        '读项目档案索引（开工必读）。使用时机：接到活/会话开始先调用一次，拿到档案槽位概览、状态指针、待办与最近历史；之后再用 superagent_memory_read 读具体槽位。档案由插件维护，你不需要手动初始化。',
      parameters: objectSchema({}),
      output: OUTPUT,
      execute: run(async ({ workspace }) => withWorkspace(workspace, await invoke(service, ['readIndex'], [workspace]))),
    },
    {
      name: 'superagent_memory_read',
      description:
        '读项目档案某个槽位全文（有界：单次读取上限 1MB / 1,048,576 字节；超过 ⇒ memory/too-large fail-closed）。使用时机：需要具体内容而不是索引摘要（例如读 总纲/流程/状态/历史）。slot=index 也可读；history 很长时只读到有界片段。',
      parameters: objectSchema(
        {
          slot: {
            type: 'string',
            enum: [...MEMORY_SLOTS],
            description: '槽位：index/intro/charter/status/process/history/todo',
          },
        },
        ['slot'],
      ),
      output: OUTPUT,
      execute: run(async ({ workspace, args }) => {
        const slot = typeof args.slot === 'string' ? args.slot : ''
        if (!MEMORY_SLOTS.includes(slot)) {
          return fail('invalid-slot', `slot 必须是 ${MEMORY_SLOTS.join('/')} 之一，收到 "${String(args.slot)}"`)
        }
        return withWorkspace(workspace, await invoke(service, ['readSlot'], [workspace, slot]))
      }),
    },
    {
      name: 'superagent_memory_status',
      description:
        '看档案同步状态：每个槽位是否存在/大小/修改时间/sha、是否漂移(stale)、待批准项、审计尾部。使用时机：怀疑档案与项目不一致、完成工单前确认，或用户问"档案同步了吗/有没有待确认的修改"。',
      parameters: objectSchema({}),
      output: OUTPUT,
      execute: run(async ({ workspace }) => withWorkspace(workspace, await invoke(service, ['status'], [workspace]))),
    },
    {
      name: 'superagent_memory_append',
      description:
        '向档案追加一段（只追加，不能改/删）。单次上限 1,000,000 字符；全文档合计 ≤1MB（≈34.9 万字），超总量会被结构化拒绝（memory/too-large，需先 superagent_memory_archive 归档腾空间）。slot 只允许 history（总是追加）；**todo 并入需用户批准集合**，直接写 todo 会被结构化拒绝（code=approval-required）——改用 superagent_memory_request_approval(slot:"todo")。使用时机：用户要求补历史、或主会话直接改文件后补历史。**工单完成时的历史/状态由插件自动写；面板「推荐待办」是 state.followups，不走本槽位。**',
      parameters: objectSchema(
        {
          slot: { type: 'string', enum: [...APPEND_SLOTS], description: 'history=历史（只追加）/ todo=待办（需批准）' },
          text: { type: 'string', minLength: 1, maxLength: 1000000, description: '要追加的内容（单次上限 1,000,000 字符；全文档合计 ≤1MB≈34.9 万字）' },
          meta: {
            type: 'object',
            additionalProperties: true,
            description: '可选元信息（如 {ticketId, kind, reason}）；插件会写审计',
          },
        },
        ['slot', 'text'],
      ),
      output: OUTPUT,
      execute: run(async ({ workspace, args }) => {
        const slot = typeof args.slot === 'string' ? args.slot : ''
        if (!APPEND_SLOTS.includes(slot)) return fail('invalid-slot', `slot 只允许 ${APPEND_SLOTS.join('/')}（历史只追加）`)
        if (slot === 'todo') {
          // 早期版本 R3 [H2]：待办需用户批准 —— 未走 request_approval 的直写一律结构化拒绝（⛔ 不落盘）。
          return fail('approval-required', 'slot "todo" 需用户批准：请改用 superagent_memory_request_approval({slot:"todo",content}) 生成待批准项，用户明确同意后由调度层 approve 落盘')
        }
        if (!isNonEmptyString(args.text)) return fail('invalid-args', 'text 必须是非空字符串')
        const meta = isObject(args.meta) ? args.meta : {}
        return withWorkspace(workspace, await invoke(service, ['append'], [workspace, slot, args.text, meta]))
      }),
    },
    {
      name: 'superagent_memory_update_status',
      description:
        '更新项目"状态"槽位（带日期快照 + 指针；保留旧快照备份）。单次上限 1,000,000 字符；全文档合计 ≤1MB（≈34.9 万字），超总量会被结构化拒绝（memory/too-large，需先 superagent_memory_archive 归档腾空间）。只允许 status；intro/charter/process 请用 superagent_memory_request_approval。使用时机：项目阶段性状态变化、用户要求更新状态。**工单完成时的状态更新由插件自动做。**',
      parameters: objectSchema(
        {
          content: { type: 'string', minLength: 1, maxLength: 1000000, description: '新的状态内容（单次上限 1,000,000 字符；全文档合计 ≤1MB≈34.9 万字；建议：当前阶段/最近完成/下一步，带日期）' },
          reason: { type: 'string', maxLength: 500, description: '可选：为什么更新（写审计）' },
        },
        ['content'],
      ),
      output: OUTPUT,
      execute: run(async ({ workspace, args }) => {
        if (!isNonEmptyString(args.content)) return fail('invalid-args', 'content 必须是非空字符串')
        const reason = isNonEmptyString(args.reason) ? args.reason : undefined
        // 接口约定里 updateSlot 的签名明确（slot/content/reason），updateStatus 为等价整文件替换；
        // 先走 updateSlot，缺失再退 updateStatus（兼容并行实现件的不同落地）。
        const preferred = methodOf(service, ['updateSlot'])
        const result = preferred
          ? await invoke(service, ['updateSlot'], [workspace, 'status', args.content, reason === undefined ? {} : { reason }])
          : await invoke(service, ['updateStatus'], [workspace, args.content])
        return withWorkspace(workspace, result)
      }),
    },
    {
      name: 'superagent_memory_request_approval',
      description:
        '申请修改“需批准”槽位（intro=介绍 / charter=总纲 / process=流程 / todo=待办）。调用后只生成待批准项，**不会立即落盘**；必须用户明确同意，再由调度层批准后才写入。单次上限 1,000,000 字符；全文档合计 ≤1MB（≈34.9 万字），批准落盘后超总量会被结构化拒绝（memory/too-large，需先 superagent_memory_archive 归档腾空间）。todo 与其余同级：批准后**追加**到「待办.md」（不整文件替换）；面板「推荐待办」= state.followups，不走本槽位。使用时机：用户要求改这些档案/调整总纲流程/记待办时。请把待批准项一句话告诉用户并等待确认。',
      parameters: objectSchema(
        {
          slot: { type: 'string', enum: [...APPROVAL_SLOTS], description: 'intro=介绍 / charter=总纲 / process=流程 / todo=待办（批准后追加）' },
          content: { type: 'string', minLength: 1, maxLength: 1000000, description: '拟写入的新内容全文（单次上限 1,000,000 字符；全文档合计 ≤1MB≈34.9 万字；intro/charter/process 批准后整文件落盘；todo 批准后追加落盘）' },
          reason: { type: 'string', maxLength: 500, description: '可选：为什么改（写审计/给用户看）' },
        },
        ['slot', 'content'],
      ),
      output: OUTPUT,
      execute: run(async ({ workspace, args }) => {
        const slot = typeof args.slot === 'string' ? args.slot : ''
        if (!APPROVAL_SLOTS.includes(slot)) return fail('invalid-slot', `slot 只允许 ${APPROVAL_SLOTS.join('/')}（需批准槽位）`)
        if (!isNonEmptyString(args.content)) return fail('invalid-args', 'content 必须是非空字符串')
        const result = await invoke(service, ['requestApproval'], [workspace, slot, args.content])
        const merged = withWorkspace(workspace, result)
        if (isObject(merged) && merged.ok !== false) {
          merged.approvalRequired = true
          merged.next = '等待用户明确同意后，由调度层调用 MemoryService.approve(workspace, pendingId) 才会落盘'
        } else if (isObject(merged)) {
          merged.approvalRequired = true
        }
        return merged
      }),
    },
    {
      name: 'superagent_memory_archive',
      description:
        '申请归档档案里 30 天（或指定日期）之前的旧内容：只移动到 `<workspace>/.superagent/memory/归档/<date>/` 并写 README，**只移不删、可回退**。必须用户批准：先在对话里说明要归档的范围，用户同意后才以 approved:true 重试；未批准会被拒绝。',
      parameters: objectSchema(
        {
          before: { type: 'string', description: '归档该日期之前的旧内容，ISO 日期或 YYYY-MM-DD（缺省按配置的 30 天口径）' },
          approved: { type: 'boolean', description: '用户是否已明确批准本次归档（默认 false=仅试探，会被拒绝）' },
          reason: { type: 'string', maxLength: 500, description: '可选：归档原因（写 README/审计）' },
        },
        ['before'],
      ),
      output: OUTPUT,
      execute: run(async ({ workspace, args }) => {
        if (!isNonEmptyString(args.before)) return fail('invalid-args', 'before 必须是日期字符串（如 2026-10-01）')
        const approved = args.approved === true
        const reason = isNonEmptyString(args.reason) ? args.reason : undefined
        const result = await invoke(service, ['archive'], [workspace, args.before, { approved, ...(reason === undefined ? {} : { reason }) }])
        const merged = withWorkspace(workspace, result)
        // 真实 memory.js 的错误码是 `memory/approval-required`（带前缀）；这里做后缀匹配，兼容并行实现件。
        if (isObject(merged) && merged.ok === false && typeof merged.code === 'string' && merged.code.endsWith('approval-required')) {
          merged.hint = '归档需要用户批准：确认后带上 approved:true 再调用'
        }
        return merged
      }),
    },
  ]
}

/**
 * 可选便捷注册（Lead 也可自己 for + ctx.effect 注册）：
 * 绑定 ctx → 取 `ctx.tools`（或 `ctx.get('tools')`）→ 逐个 `ctx.effect(() => tools.register(tool))`。
 * 失败不抛，返回实际注册数量。
 *
 * 第三个参数向后兼容：历史上是 `toolsService`（显式传 tools 服务）；现在也接受
 * `options = { disposers, only }`（按是否带 `tools.register` 判别）。`disposers` 用于把每个工具
 * 注册的撤销函数交给调用方（session-face 纳入 binding，支持按 preset 反向卸载）。
 * `only`（早期版本）＝工具名白名单：总管会话面只装
 * `MANAGER_MEMORY_TOOL_NAMES`（index/read/status 三个只读工具），不传＝全量 7 个（行为不变）。
 *
 * @param {object} ctx Host ctx
 * @param {object} service MemoryService
 * @param {object} [options] `{ disposers, only }` 或（旧用法）tools 服务
 * @returns {number} 注册成功数
 */
export function registerMemoryTools(ctx, service, options = {}) {
  const legacyToolsService = isObject(options) && typeof options.register === 'function' ? options : undefined
  const settings = legacyToolsService === undefined && isObject(options) ? options : {}
  const disposers = Array.isArray(settings.disposers) ? settings.disposers : undefined
  // 早期版本：`only` 白名单（null/undefined = 全量；空数组 = 一个都不装）。
  const only = Array.isArray(settings.only) ? settings.only.filter(name => typeof name === 'string') : undefined
  try {
    setMemoryToolsContext(ctx)
    const tools = legacyToolsService ?? serviceOf(ctx, 'tools')
    if (!tools || typeof tools.register !== 'function') return 0
    let registered = 0
    for (const tool of createMemoryTools(service, isObject(ctx) ? { ctx } : {})) {
      if (only !== undefined && !only.includes(tool.name)) continue
      try {
        if (typeof ctx?.effect === 'function') {
          const dispose = ctx.effect(() => tools.register(tool), `superagent.${tool.name}`)
          if (typeof dispose === 'function' && disposers) disposers.push(dispose)
        } else tools.register(tool)
        registered += 1
      } catch {
        /* 单个工具注册失败不影响其它工具 */
      }
    }
    return registered
  } catch {
    return 0
  }
}
