/**
 * m5-compaction-engine.js — preset realm 入口（根级；P4 起仅供包 subpath 兼容）。
 *
 *  `cordis.patch.yml` 的 compaction 隔离组
 * 已改用自 provide provider（`./m5-compaction-provider`）替换 stock 行；旧包装路径
 * （`attachM5Host`/`probeStockEngine`/`apply`）在 C1 **删除**，本模块**不再有默认导出**，
 * 只保留 `host/m5-compaction-engine.js` 纯函数 re-export（provider/bridge/tools 复用面）。
 * 包 `exports["./m5-compaction-engine"]` 保留为模块子路径兼容；⛔ 不得再把它加回组合配置。
 */
export * from './host/m5-compaction-engine.js'
