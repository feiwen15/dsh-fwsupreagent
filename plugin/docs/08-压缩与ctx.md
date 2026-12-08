# 08-压缩与ctx

> 本文件属 `plugin/docs/`（对内功能查询层）。入口见 [`00-索引.md`](./00-索引.md)。

---

## 来自 README §5.9 压缩失败可见口径

> 来源：`plugin/README.md` L350-355（原 §5 子节，D1 原样迁入；原文未改一字）

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

### 5.9 压缩失败可见口径（2026-12-02，X 批 R0）

- **判据修正**：`chain.cleanup.compression` 只有在 `lastCompression` **已 hydrate 且 `ok !== true`** 时才判 `result:"failed"`；读到未还原的 `{$ref}` 不再产幻影失败（`at:null` + `code:"compaction-failed"` 的存量行按读侧过滤，账本不改）。
- **真失败可见**：链清理期真失败 ⇒ **一条**站内告知（`kind` 用既有 `result`，正文含链号/错误码/「不自动重试」；同一失败幂等，⛔ 不刷屏），看板同步一行；`superagent_compression_status` 增连续失败摘要（字段只增）。
- **只提示不自动修**：⛔ 不自动重试、⛔ 不自动切换压缩引擎。



---

## 来自 README §5.10 scope/item ctx 正文口径

> 来源：`plugin/README.md` L356-366（原 §5 子节，D1 原样迁入；原文未改一字）

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

### 5.10 scope/item ctx 正文口径：生成时落盘，注入时只读（2026-12-02 ctx 正文批）

**口径**：ctx 正文在**生成时**直接裁出来写进 `.superagent/context/` 的 md 文件，注入时只读文件正文；⛔ 在注入时刻现场拼接正文。

- **item 级** `.superagent/context/<scopeId>/<itemKey>.md`：正文来自**任务本体**（`# 轮 0` 段：`## [任务]` / `### [验收]` / `### [指针]` / `### [状态]`），**与轮次解耦**——映射里没有轮次也照样有正文；有有效轮次时把对话摘录**追加**在正文之后作为附录。
- **验收正文来源**：账本与映射表都没有结构化验收字段 ⇒ 唯一来源是 scope 的 `sourcePath` 授权文档原文（按 item 从该文档解析）；解析不到 ⇒ 该段留空 + 指针「来源未解析」，⛔ 编造。
- **scope 级** `.superagent/context/<scopeId>/_scope.md`：各 item md 正文的确定性聚合，顺序＝`scope.items[]` 声明序、重复内容去重；`{path, sha256, bytes}` 存 `scope.ctx`。
- **无占位**：不再写「轮 N 不存在」这类占位行；轮次失效 ⇒ 不写该段（只留 trace），不影响正文。
- **回填**：`node tools/ctx-backfill.mjs --dry-run` 出计划，`--write` 回填（⚠️ 会改动现盘产物），`--write --force-body-refresh` 只为「缺验收段」的 item 补验收；一律经产品函数写回，⛔ 手改 ctx 文件或账本。
- **实现落点**：`plugin/host/ctx-task-spec.js#taskSpecOfItem` / `taskSpecsOfScope`、`plugin/host/context-export.js#renderTaskSpecSectionOf` / `renderContextTaskMarkdown` / `renderScopeContextMarkdownOf`、`plugin/host/context-autogen.js#refreshContextTasks`（含 `forceBodyRefresh` 开关，默认关）；注入侧只做读取与排序，不改切段语义。



---

## 来自 MAIN_PROMPT：统一暂停/恢复（秘书专用）

> 来源：`plugin/host/prompts.js` F469（原 `MAIN_PROMPT` 秘书面正文；D1 原样迁入，⛔ 未改一字）
> 说明：含 `source` 三值、`keep`/`interrupt` 子代理处理、`pausedFrom` 续跑；提示词已删此条。

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

- **统一暂停/恢复（秘书专用）**：长停（单票/整链/全部）⇒ `superagent_pause({scope:"ticket"|"chain"|"workspace"})`（workspace 须 `confirm:"workspace"`）；**source 口径（三值）**：`user`=用户明话/用户配置的作息定时/未知来源（缺省）⇒ 直通立即 applied、不过审；`secretary`=秘书自主判断要暂停 ⇒ 先进 pending-audit，独立审核 AI 复核，approve 才真暂停（reject/超时/不可用 ⇒ 不暂停+留痕）；`rhythm`=作息定时 ⇒ 同 user 直通（⛔ AI 不得自行发起夜间/作息暂停）；恢复用 `superagent_pause({action:"resume"})`（按 pausedFrom 续跑，不重复派单/注入）。子代理处理：`keep`（缺省）不打断——在飞票只写 pauseRequested、到边界冻结；`interrupt`=取消当前 turn 立即冻结并登记 pauseState.subagents[]（全层级/作息暂停用它），恢复反向续跑/重派；⛔ 不默认 interrupt。暂停期不派新环/执行者、不注入推进/审阅。⛔ pause 不是停止；安装门 pending 走 `chain_start({installApproval})`；stopped/done 终态不可 resume；hold-next-ring 等非用户原因走 `chain_start`。

---

## 来自 MAIN_PROMPT：【长会话·内存】提醒（原全文）

> 来源：`plugin/host/prompts.js` F444（原 `MAIN_PROMPT` 秘书面正文；D1 原样迁入，⛔ 未改一字）
> 说明：提示词压缩为一行；原文留档（导出 → 刷新交接卡 → superagent_handover → 旧会话归档）。

<!-- 原文留档（提示词已精简为骨架；原文保留以便追溯，⛔ 非现行口径） -->
> [原文] 以下为原样正文。

- **收到【长会话·内存】提醒** ⇒ 用一句普通消息转告用户，并建议在链边界开新会话 + 交接（导出 → 刷新交接卡 → superagent_handover → 旧会话归档）；⛔ 自行停链/改设置。

---
## 补充：暂停/恢复与压缩的可查 token（⛔ 提示词已删，此处为唯一查处）

> 原 `MAIN_PROMPT` F469（统一暂停/恢复）。提示词已删此条。

| token | 语义 |
|---|---|
| `superagent_pause({scope:"ticket"|"chain"|"workspace"})` | 长停（单票/整链/全部）；workspace 须 `confirm:"workspace"` |
| `confirm:"workspace"` | workspace 级暂停的二次确认 |
| `source 口径（三值）` | `user`=用户明话/作息定时/未知（直通 applied）｜`secretary`=秘书自主（先 pending-audit 过独立审核 AI）｜`rhythm`=作息定时（同 user 直通，⛔ AI 不得自行发起夜间/作息暂停） |
| `secretary` / `rhythm` / `user` | 三个 source 取值 |
| `superagent_pause({action:"resume"})` / `resume` | 按 `pausedFrom` 续跑，不重复派单/注入 |
| `keep` | 子代理处理缺省值：不打断，在飞票只写 pauseRequested，到边界冻结 |
| `interrupt` | 取消当前 turn 立即冻结并登记 `pauseState.subagents[]`（全层级/作息暂停用它），恢复反向续跑/重派 |
| `chain_start({installApproval})` / `chain_start` | 安装门 pending 走此路径恢复；hold-next-ring 等非用户原因也走 chain_start |
| `统一暂停/恢复（秘书专用）` | 本条标题 |

---

## 补充：压缩三档（hard / 里程碑 / trim）

> 单一来源＝`superagent_compress` 工具描述；提示词「压缩（里程碑驱动）」只留骨架与指针。

| 档 | 动作 | 保留面 |
|---|---|---|
| `hard`（`cut mode:"hard"`） | 全量切 1 张锚点卡 | 系统前缀之后、最新真实用户回合之前的全部旧内容；最近 3 轮只保用户原话 + 助手正文/思考 |
| `milestone`（链终态自动 / `cut mode:"milestone"`） | 本链按 provenance 全切（只留锚点卡），其它链只放开 tool-call/tool-result | 系统前缀 / 最新公告 / 最新真实用户回合 / 最近 keepRounds 轮 / 每族最新注入 |
| `trim`（`action:"trim"`） | A 档保留裁剪：只留真实用户消息原文 + 助手正文/思考 | 最近 3 轮保护 |

- 包含关系：**hard ⊃ milestone ⊃ trim**（前者完全包含后者被切块集合）。
- 兜底：上下文升高的兜底由 DSH 内置自动压缩承担（仅 `fwsuperagent` preset 会话，≈80% 水位）；⛔ 不用百分比水位线触发交接/停任务。
- 已知限制：① 旧卡按 `mergeCards` 可并入；② `roundAnnotations` 时其它链的轮次不裁；③ keepRounds 闸先行（窗口内含单轮短会话时其它链工具对不裁）。
- 关键词：`hard`、`milestone`、`trim`、`keepRounds`。

---

## 补充：交接 / 交接镜像

> 来源：工具 `superagent_handover` 描述 + `handover-mirror.js`。

- **handover**：换到新会话后把活跃链与未终态票的归属会话迁移到新秘书会话（`chain.ownerSessionId` 必迁；`originSessionId` 逐项判定；`flow.dispatchResolve` 重建）；可注册当前环新总管。宿主无 re-parent API ⇒ 这是可行替代。
- **交接镜像**：迁移成功后在同一事务内登记 `state.handoverMirrors`；此后本链旧子会话（各环总管/执行者）的报告/提问/审阅结果**抄送本会话**（只入 next-step inbox、⛔ 不起轮/⛔ 不 steer 打断；`[子agent反馈]` 标记；幂等去重）。
- **收口**：旧子会话全部结束（归档/非 live）或链终态 ⇒ 镜像登记自动收口。
- 关键词：`交接镜像`、`handoverMirrors`、`handover`。
