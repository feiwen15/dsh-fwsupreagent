/**
 * m5-compaction-provider.js — P4 策略② cordis 插件入口（preset `fwsuperagent` 的 compaction 隔离组）。
 *
 * 薄入口（参照 dsh-live-compact `shell.js` 的"入口必须可求值"约束）：
 *  - 只有求值成功，cordis 组合才能继续；因此**基类 import 失败也不抛**——降级为"provider 不注册"，
 *    preset 照常起（fail-closed，⛔ 不因缺压缩后端把整个 preset 拖垮）；
 *  - `@deepseek-ai/dsh-compaction-basic` 的 `BasicCompactionEngine` **只经 `adapter.js#loadCompactionBasic`
 *    动态 import 面取得**（⛔ 不新增静态 `@deepseek-ai/*` import；升级/包名只改 adapter 一处）；
 *  - 组合接线：`cordis.patch.yml` 的 compaction 隔离组用本行**替换** stock `compaction-basic` 行
 *    （同 realm 单 provider 硬约束）；旧 `compaction-m5` 包装行已删除（attachM5Host 包装路径退役）。
 *
 * 实现见 `host/m5-compaction-provider.js`（provider 引擎/Entry/接线；行为层复用
 * `host/m5-compaction-behavior.js`，⛔ 不重写/不复制）。
 */
import { loadCompactionBasic } from './adapter.js'
import { baseEngineClassOf, createProviderEntryClass } from './host/m5-compaction-provider.js'

let compactionBasicModule
try {
  compactionBasicModule = await loadCompactionBasic()
} catch {
  compactionBasicModule = undefined
}
const Base = baseEngineClassOf(compactionBasicModule)
export default createProviderEntryClass(Base)
