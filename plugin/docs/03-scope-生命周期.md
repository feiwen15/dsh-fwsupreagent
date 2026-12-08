# 03-scope-生命周期

> 本文件属 `plugin/docs/`（对内功能查询层）。入口见 [`00-索引.md`](./00-索引.md)。

---

## 来自 MAIN_PROMPT：里程碑「更新 scope」（每批/链收口）

> 来源：`plugin/host/prompts.js` F379（原 `MAIN_PROMPT` 秘书面正文；D1 原样迁入，⛔ 未改一字）
> 说明：门禁=派生 `closureReady`（全部项勾销、阻断项=0）；归档＝标记+面板隐藏，⛔ 不删项。

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

- **里程碑「更新 scope」（每批/链收口）**：旧批 scope 用 `superagent_scope({action:"archive"})` 收口归档（门禁=派生 `closureReady` 即**全部项已勾销**、阻断项=0：done + 长期 no-slot 的 deferred(no-slot) + **已废弃 abandoned（过渡期兼容旧 excluded）不阻断**；归档=标记+面板常驻隐藏，⛔ 不删项）；新批范围从授权源文档用 `superagent_scope`（`action:"create"`/`action:"update"`） 登记（`bindChain` 只读投影既有链、不建票；`bindChain` 可带 `ringIndex`（0-based）按环精确投影）。**改范围**：加项用 `superagent_scope({action:"add"})`（幂等/不覆盖；有 sourcePath 优先改源文档+`superagent_scope({action:"sync"})`）、消项用 `superagent_scope({action:"drop"})`（**实现后记为 abandoned（已废弃）**：账本保留/可回捞/不阻断收口/不可 release；过渡期兼容旧 `excluded`；30 天保留期后由里程碑清理管道真删）——**两者都必须过 Q12 审阅通道**（继承秘书上下文的独立审核 AI 复核；不一致交秘书、超时/不可用上报用户）。被消项若仍被其它项 deps 引用先处理依赖；源文档同 key 再现 ⇒ `superagent_scope({action:"sync"})` 解除 abandoned/excluded。

---

## 来自 MAIN_PROMPT：新批 scope 只入账、永不自动建票

> 来源：`plugin/host/prompts.js` F380（原 `MAIN_PROMPT` 秘书面正文；D1 原样迁入，⛔ 未改一字）
> 说明：含 `[auto]` scope 口径与「自动建 scope ≠ 自动放票」。

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

- 新批 scope 只入账、**永不自动建票**（无 auto 放行/hold/冻结）：建账后逐项 `superagent_scope({action:"update"}) bindChain` 纳管既有链；确需单独执行 ⇒ 秘书显式 `superagent_scope({action:"release"})` 手动放行（未绑定链 item 须先写 item 级 `contextRefs` 动工前必读指针，否则拒绝 `scope/context-required`）；⛔ 无自动派单。**「自动建 scope」≠ 自动放票**：本批起建链时若无活跃 scope 且 contextRefs（链级/环级）含 `docs/授权范围-*.md`，会建 `[auto] ` scope（1 个 AUTO 项）并 bindChain——**只表示自动建账+归属，⛔ 不自动建票/release**；无授权文档 ⇒ `scope/required` 零写入（轻量小活直接做不建票；其余任务一律走任务链（1 环亦可），见「无链任务已取消」条）。

---
## 补充：scope 9 工具 / 里程碑 / Q12 的可查 token（⛔ 提示词已删，此处为唯一查处）

> 原 `MAIN_PROMPT` F379-380（「里程碑「更新 scope」」两条）。提示词已删，token 查这里。

| token | 语义 |
|---|---|
| `superagent_scope({action:"archive"})` | 旧批 scope 收口归档 |
| `closureReady` | 归档门禁＝派生：`全部项已勾销`、阻断项=0 |
| `superagent_scope({action:"update"}) bindChain` / `bindChain` / `ringIndex` | 纳管既有链（只读投影、不建票）；`ringIndex` 0-based 按环精确投影 |
| `superagent_scope({action:"add"})` / `add` | 加项（幂等/不覆盖；有 sourcePath 优先改源文档 + sync） |
| `superagent_scope({action:"drop"})` / `drop` | 消项 ⇒ `实现后记为 abandoned（已废弃）`（账本保留/可回捞/不阻断收口/不可 release） |
| `已废弃 abandoned（过渡期兼容旧 excluded）不阻断` / `excluded` | 过渡期兼容旧字段 |
| `superagent_scope({action:"sync"})` / `sync` | 源文档同 key 再现 ⇒ 解除 abandoned/excluded |
| `两者都必须过 Q12 审阅通道` / `Q12` | add/drop 都要过独立审核 AI 复核 |
| `改范围` | add / drop / sync 三件事的统称 |
| `superagent_scope({action:"release"})` / `release` | 唯一建票入口（秘书显式手动放行） |
| `scope/context-required` | 未绑定链的 item 须先写 item 级 `contextRefs` |
| `docs/授权范围-*.md` | 授权文档命名约定 |
| `[auto] ` / `自动建 scope` / `「自动建 scope」≠ 自动放票` / `只表示自动建账+归属，⛔ 不自动建票/release` | 无活跃 scope 且 refs 含授权文档时的自动建账 |
| `scope/required` | 无活跃 scope 且无授权文档 ⇒ 零写入 |
| `里程碑「更新 scope」（每批/链收口）` | 每批/链收口时的标准动作 |
| `永不自动建票` / `无链任务已取消` | 新批 scope 只入账 |
