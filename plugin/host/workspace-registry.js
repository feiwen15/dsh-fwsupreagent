/**
 * workspace-registry.js — 早期版本 R7-B2 / R2-14
 *
 * **`workspaceRegistry.archivedSessionIds` 只读 provider 单一实现**（原三套读取收口）：
 *  - `workspaceRegistryOf(ctx)`：宿主 registry 获取的唯一 seam（旧 session-face 内联读取收口；
 *    `ctx.get` 缺失/抛错 ⇒ undefined，永不抛）；
 *  - `archivedSessionIdsOfRegistry(registry)`：**权威语义** = `undefined` 表示**不可得**
 *    （缺失/服务异常/非法值），`[]` 表示「可得且确实为空」；string ⇒ `[value]`；Iterable ⇒ 数组。
 *    ⛔ 不得把「不可得」当空集（归档会话会被当作未归档 ⇒ 重复归档/在册统计偏高/通知误投）；
 *  - `archivedSessionIdsOfCtx(ctx)`：@deprecated 便利入口（= registry + provider 组合）。
 *
 * 消费方约定：
 *  - 需要「不可得 ⇒ 保守跳过」的解析/命名 helper 直接透传 `undefined`（缺省字段 = 保守）；
 *  - 需要数组本位的旧路径在**调用点**显式 `?? []`（行为与旧「缺失 ⇒ 空集」逐字一致）；
 *  - 已归档判断（`has`/`Set`）应先构造空集：`new Set(provider() ?? [])`。
 *
 * 约束：零 import（leaf）。
 */

/**
 * 获取宿主 workspaceRegistry 服务（`ctx.get('workspaceRegistry')`；缺失/异常 ⇒ undefined）。
 * @param {{get?:Function}|undefined|null} ctx
 * @returns {object|undefined}
 */
export function workspaceRegistryOf(ctx) {
  try {
    if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return undefined
    const registry = ctx.get('workspaceRegistry')
    return registry ?? undefined
  } catch {
    return undefined
  }
}

/**
 * 从 registry 读已归档会话集合（只读）。
 * @param {object|undefined|null} registry
 * @returns {string[]|undefined} `undefined` = 不可得；`[]` = 可得且为空
 */
export function archivedSessionIdsOfRegistry(registry) {
  try {
    if (registry === null || registry === undefined) return undefined
    const value = registry.archivedSessionIds
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string') return [value]
    if (typeof value[Symbol.iterator] === 'function') return [...value]
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 便利入口：`ctx` ⇒ 已归档会话集合（不可得 ⇒ undefined，⛔ 不回落空集）。
 * @param {object|undefined|null} ctx
 * @returns {string[]|undefined}
 */
export function archivedSessionIdsOfCtx(ctx) {
  return archivedSessionIdsOfRegistry(workspaceRegistryOf(ctx))
}
