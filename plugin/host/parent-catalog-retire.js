/**
 * parent-catalog-retire.js — [O5-R2 · Q6=A 下线后兼容 shim]
 *
 * 原模块（早期版本 / 0.6.36 环6/8）：父会话日志 `session.v4.jsonl.zstd` 的 `subagent/catalog` 行「原位退休」
 * （改写会话日志字节；唯一直接写「会话内容」的路径）。**2026-12-02 用户裁定 Q6=A：退休路径 + settings 键
 * `parentCatalogRetire` 下线**（O5-verdict v2 §一）。本文件不再包含任何退休/改写日志能力与 settings 解析。
 *
 * 保留原因：zstd/sha 三个纯 helper（`splitZstdFrames` / `probeZstdCapability` / `sha256Of`）被 4 个 context
 * 模块与测试复用。实现已迁出到 `plugin/host/context-log-codec.js`（canonical）；本文件仅做**兼容再导出**，
 * 保既有 import 路径不破（4 个 context 模块已改为直接从 context-log-codec.js import）。
 *
 * ⛔ 不新增任何写父会话日志/roster 注册表的能力（工作区外写边界：D5/D6）。
 */
export { probeZstdCapability, sha256Of, splitZstdFrames } from './context-log-codec.js'
