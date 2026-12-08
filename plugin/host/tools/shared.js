// plugin/host/tools/shared.js — 跨模块模块级单例桥（O3-R1）
//
// O3-R1 技术边界：原 tools-main.js:9363 的 `let ctxClosure` 抽出到本模块，保持**全插件唯一一份**。
// ESM 导入绑定只读（其它模块不能给导入的 let 赋值），故跨模块读写走 setter/getter；
// 桥函数只读写同一模块级变量，调用点/时序与原实现一致（wrap 读取 / registerTicketTools 赋值）。
// [需求外新增｜理由：单例单一来源 + ESM 导入绑定只读，必须 setter/getter 桥]

/** Set by `registerTicketTools` before any wrapping: the host context. */
let ctxClosure = undefined

/** @param {unknown} next 宿主 ctx（registerTicketTools 前写入） */
export function setCtxClosure(next) {
  ctxClosure = next
  return ctxClosure
}

/** @returns {unknown} 当前宿主 ctx（wrap 包装时读取） */
export function getCtxClosure() {
  return ctxClosure
}
