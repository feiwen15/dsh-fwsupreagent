# fw supreagent

> DSH 插件 · 版本 0.6.90 · MIT · 仅 Windows

## 1. 是什么

fw supreagent 是面向 DSH（DeepSeek Harness）的会话触发式调度插件：你与主会话对话，它把任务拆成任务链与执行单元（对外三词口径见 [§2.0](#20-对外三词口径与字段命名说明2026-12-02-概念收敛)），派给独立的执行者会话，再用看板和项目档案把进展汇报给你。适合希望把「多步任务」交给一组会话自动推进、又不想被频繁打断的 DSH 用户。

## 2. 能做什么

- **任务链与执行单元自动推进**：任务被拆成一条任务链、链内若干执行单元；一个执行单元完成后自动进入下一个，无需人工转交。
- **四级流水线**：主会话（秘书）、总管、执行者、审阅各自职责分离；每个执行单元由独立执行者会话完成，主会话不被长任务占住。
- **审阅门禁**：完成需要证据（命令与退出码、文件指针）；审阅可打回重做，不会静默通过。
- **看板**：在 DSH 侧栏查看执行单元、任务链、执行者与「需要你做什么」的实时状态。「需要你做什么」是用户唯一待办/告知入口（由秘书派生维护），按 **info 告知 / decision 待裁 / action 待操作** 三类标注。
- **外置项目档案**：项目记忆写在工作区内，跨会话保留；执行单元完成时按门禁落档。
- **scope 三件套**：每个授权范围（scope）可声明 `summary`（2–3 行摘要）、`acceptance`（验收契约：交付物类型/证据类型/审阅清单/验证方式/交付格式；**执行前冻结**，冻结后不可改）、`deliverable`（交付物指针 path+sha256+bytes，执行后回填）、`ctx`（全量 A 档上下文指针）。摘要写入账本并在面板/查询只读可见；契约冻结与验收入口由秘书面执行，总管面只读。**scope 收口审阅（Q12 扩对象）**：`superagent_scope_archive` 时 Q12 独立审核「交付证据包 + 验收契约 + scope 摘要」→ 裁决卡 `scope.review`（`verdict: pass|conditional|fail` + claims/未实现/偏差/风险/lead 建议；门禁仍以 approve/reject 为权威，approve 才归档）；面板只读显示摘要/验收契约/交付物/裁决摘要。「链已交付，等 scope 收口审阅」，lead 只收摘要+裁决，不逐链读原始证据（不新增每链审阅）。
- **一环一回退点（每环都能退）**：每个执行单元（环）自动留一个回退点——环开工时捕获「要改的文件改前长什么样」，环收口时闭合「改后长什么样」；需要时由秘书/lead（或总管）把整环文件**逐字节**还原，执行者面看不到回退工具。可退窗口 **最近 10 环 / 30 天**，单文件 >1MB 只记 sha 不还原，**只支持整环回退**，`bash`/`pwsh` 脚本写入只可见不承诺还原；**截至本批：模块层已实现，生产接线（在飞链 → 环）由后续环 C8b 完成**，接线前真机不会自动留点（详见 [§11](#11-一环一回退点可退窗口最近-10-环--30-天)）。
- **执行者意图切片**：总管在链内执行单元 `task` 开头写 3–5 行【意图切片】（目标 / 为什么 / 边界 / 关键引用），执行者任务卡把它渲染成独立段并从任务说明去重；`contextRefs` 指向该执行单元的 A 档上下文来源文件，执行者「动工前必读」。不做全量上下文注入执行者，执行者卡 6000 字符上限与读取门禁不变（无切片时卡与旧版一致）。
- **压缩委派**：长会话可由模型主动触发压缩，把上下文交给宿主的压缩引擎处理。
- **压缩三档（hard ⊃ 里程碑 ⊃ trim，口径见工具 `superagent_compress` 描述）**：`hard` 全切；`里程碑`（链终态自动 / `cut mode:"milestone"`）＝本链按 provenance 切锚点卡、其它链只放工具对；`trim`＝A 档。已知限制：① 旧卡按 `mergeCards` 可并入；② `roundAnnotations` 时标注其它链的轮次不裁；③ keepRounds 闸先行：窗口内（含单轮短会话）其它链工具对不裁。留档 `r1-review.md`/`r2-impl.md`/`r3-report.md`。
- **A 档保留裁剪（trim，手动）**：`superagent_compress({action:"trim"})` 手动把上下文裁到「A 档」——只保留真实用户消息与助手思考/回复全文，裁掉工具调用与结果、注入卡、子代理消息、调度事件等其余内容；最近 3 轮保护不动。返回裁剪前后统计（块数/类型/token 估算等）并落账 + 审计（mode=`a-tier-trim`）；不可用或忙时返回结构化错误；结构零裁如实返回 `no-trimmable-content` 且不写成功记录。仅手动触发，不接自动 hook、定时器或里程碑触发。
- **多会话归属**：同一工作区有多个秘书会话时，看板上下文分布标注该压缩所属会话短号（缺失/历史记录显示「历史/未知会话」），最近压缩决策行同带归属；给秘书留言可选目标会话，只有目标会话与通用留言会被对应会话消费（旧留言按通用处理）；新增归属字段均为只增，旧账本/旧留言/旧客户端行为不变。
- **秘书通告（info 级告知）**：会话（秘书）可把要向你报告的事项写入看板「需要你做什么」的 **info 行**（kind=info）；每条显示正文与写入时间，并带「知道了」按钮（按 notice id 清除，无 id 可全清；条数不设上限，由会话负责清理或更新）。通告不改变执行单元/任务链状态；暂停原因与链结算结果也以同一 info 机制写入。数据源为工作区 `.superagent/notices.json`（面板不再独立成区）。

### 2.0 对外三词口径与字段命名说明（2026-12-02 概念收敛）

对外（用户可见文案 / 模型可见提示词 / `superagent_*` 工具描述 / 汇报模板）只讲三个名词：

| 对外名词 | 内部字段名（**保留不改**） | 含义 |
|---|---|---|
| **授权范围** | `scope` / `state.scopes` / `scopeId` | 文档即授权；只入账，永不自动建票 |
| **任务链** | `chain` / `state.chains` / `chainId` / `chain.tasks[]` / `cursor` | 一条任务链一个总管（`settings.managerRotation` 决定轮换） |
| **执行单元** | `ticket` / `state.tickets` / `ticketId` / `route` / `status` | 原「工单/票/环票/父单/独立票」统一到这个词；链内执行单元＝原「环票」，任务链入口＝原「排链工单/父单」 |

- **口径来源**：用户 2026-12-02「同意概念收敛」（`docs/授权范围-2026-12-02-概念收敛与动态轮换.md`）；**覆盖 2026-11-23 用户拍板第 3 项（术语保留「工单/环票」）**。
- **只改展示层**：数据模型/state 字段/事件/工具名/参数/返回字段/计数语义**一律不变**——`state.tickets` 仍叫 tickets、`superagent_ticket_*` 仍叫 ticket、`counts.activeTasks` 语义不变。
- **单一来源**：词表与口径句在 `plugin/host/display-terms.js`（纯常量/纯函数）；面板 i18n、看板文案、`superagent_status.tickets.scope`、工具描述均取同一处，⛔ 多处手写。
- **历史件可查**：任务链入口（父单）折叠进链卡片「任务链入口（折叠）」段，历史执行单元仍可按状态筛选/展开查看（⛔ 不删条目）。

**【顶层执行单元已取消 · 2026-12-02】**（授权：docs/授权范围-2026-12-02-顶层执行单元取消.md §用户已批准段）

- **不再新建**：轻量小活直接做、不建票；其余一律走任务链（1 环亦可）。上方三词表里 `执行单元` 只保留两种形态：**任务链入口**与**链内执行单元**。
- **面板**：看板不再有「顶层执行单元」区（标题/计数/空态/表格整区删除）。
- **工具面**：`superagent_status` 不再返回 `tickets.topLevel` / `tasks.topLevel`；看板快照不再有 `taskSummary.topLevel` / `counts.ticketsTopLevel` / `activity.tickets.topLevelActive`。
- **对账口径（改定义）**：`folded.executionUnits + folded.chainEntries === ticketsTotal`（`ticketsTotal` 不含顶层票）；`activeTasks.total === chains.open`（**只数链**，顶层票不计入「还有多少活」）。
- **软警告保留**：无链 `self`/`executor` 票仍可落票，但返回 `warning.code="ticket/chain-required"`（判据 `plugin/host/chain-required.js` 未改）。
- **存量数据**：无活跃授权范围（scope）引用的历史顶层票已清理；被活跃 scope 绑定的存量票保留至 scope 收口。

### 2.0b 环＝监控锚点：派 worker 前必须有环（2026-12-03）

设计口径：「不是环可以增删改，是环监控worker。不是环控制worker」「需要先有环，但这属于强制总管填插件内容而已（保证插件可以监控到）」。

- **环（＝链内执行单元）是监控锚点，不是控制工具**：它限制的只是「**不可见地派工**」，⛔ 不限制总管怎么拆活、派几个、先后顺序。
- **派 worker（执行者）前必须已有对应的环**。理由＝**插件靠环监控**：派发 / 巡检 / 审阅 / 分层升级全部挂在环（链内执行单元）上 ⇒ **无环则派工不可见**（插件看不见谁在干什么）。这条不是新门禁，是**强制总管填插件内容**（保证插件可以监控到）。
- **环数不预设**：建链不必定死 N 环；总管实际派几个 worker 就产生几个环（建链只写 1 环＝1 环链也合法）。
- **`superagent_chain_append` 的语义**：追加环 = 总管要派**新 worker** 时**新建一个监控锚点**，⛔ 不是「扩展计划」——它只让插件多一条可监控的收据，不改变总管已有的计划/进度。
- **⛔ 不提供 insert / remove / move**：用户已否定「环可增删改」的方向；`superagent_chain_append` 只有 `append` / `edit` / `meta` 三种动作（动作面与参数**零改动**，只改文案口径）。计划变化 ⇒ `edit` 改未开始环，或 `append` 往后加环。
- **落地位置**：总管提示词 `plugin/host/prompts.js#MANAGER_CHAIN_ADDENDUM`（「环＝监控锚点：派 worker 前必须有环」bullet）+ `plugin/host/tools-main.js` 的 `superagent_chain_append` 描述。

### 2.1 `docs/授权范围-*.md` 约定

建链（`superagent_chain_create` / `superagent_chain_create_from_plan`）要求先有授权 scope。推荐用一份授权文档表达「这一步被授权做什么」：

- **位置与命名**：放在工作区 `docs/` 目录下，文件名以 `授权范围-` 开头并以 `.md` 结尾（例如 `docs/授权范围-2026-01-01-示例主题.md`）。只认这个位置与命名，其它文档不会被当成授权范围。
- **怎么声明**：建链时把该文档路径写进 `contextRefs`（链级或任一环级均可），插件会按路径识别它。
- **自动归属规则**：
  - 没有活跃 scope、且声明了授权文档 ⇒ 插件自动建一个 `[auto]` 前缀的 scope（只登记 1 个 `AUTO` 项、不建票），并把链绑定到它；
  - 只有一个活跃 scope ⇒ 链自动绑定到该 scope 的首个未绑定项；
  - 有多个活跃 scope，但授权文档路径能匹配其中某个 scope 的来源文档 ⇒ 自动绑到该 scope；
  - 有多个活跃 scope 且无法按文档路径唯一匹配 ⇒ **建链被拒绝**（`scope/ambiguous`，不猜目标，零写入），拒绝体带候选 `candidates[{scopeId,title,freeItems}]`；此时用 `scopeId` / `itemKey` 显式绑定，或用 `superagent_scope_update` 的 `bindChain` 补绑到指定项后重建链；
  - 活跃 scope 里**没有被物化、可绑的项** ⇒ 建链被拒绝（`scope/no-free-item`，旧口径是「链照建但零归属」）；
  - 既没有活跃 scope、也没有声明授权文档 ⇒ 建链被拒绝且不写账本（`scope/required`），提示先补授权文档或先登记 scope。
  - **U4 统一口径（2026-12-03）**：以上路径**没有任何一种**会建出「`ok:true` 但 `chain.scopeId` 为空」的无归属链——绑定没真正发生一律结构化拒绝 + 零写入（含撤回本次事务已写的链/票/计数器，见 §5.1 v4 说明）。
- **显式绑定参数**（可选）：`scopeId` 指定 scope（scope 列表中的 id），可再加 `itemKey` 指定具体项（`itemKey` 不能单独使用）；给定即按该目标精确绑定，并校验目标存在、属于本工作区、未归档、该项尚未被物化（没有绑定票/链）；`itemKey` 省略时取该 scope 的首个可绑项；校验不通过会结构化拒绝且不写账本。
- **正文不被建链自动读取**：自动归属只识别文档的位置与内容指纹，不解析正文为任务项；如需从同一份文档生成 scope 项，使用 `superagent_scope_create` 的 `sourcePath`。

## 3. 安装

前置条件：DSH `>=0.2.0-rc.2 <0.3.0`（0.2.x 系列）；Node.js `^22.19.0 || >=24.0.0`；平台仅 Windows（Windows 11 实测；Windows 10 未单独验证）。

**方式 A（推荐，桌面版）**：打开 DSH 插件管理页 → 在发现页/安装入口输入 bundle 名 `dsh-fwsupreagent` → 安装 → 重启 DSH。

**方式 B（命令行/手动）**：按你的 DSH 版本支持的 CLI/包管理入口安装 `dsh-fwsupreagent`（例如在 profile 目录执行 `npm install dsh-fwsupreagent`），再在插件页登记并启用；桌面版以插件页为准。

安装完成后新开会话：默认预设为 `fw supreagent`，侧栏出现看板即表示已启用。若你的 DSH 已手动选过默认预设，则以你的选择为准（见第 4 节关闭办法）。

## 4. 权限与副作用

- **提示词与工具只作用于 `fw supreagent` 预设会话**；`standard` 等其它预设保持 DSH 原生状态（不注入提示词、不注册插件工具）。
- **默认预设覆盖**：安装后 DSH 的「部署默认预设」会被设为 `fw supreagent`，即新会话默认进入该模式。关闭办法（任选其一）：
  1. 打开 DSH 设置 → 预设/默认模式，把默认改回 `standard` 或你惯用的预设（界面的默认选择优先于插件声明的部署默认）；
  2. 在安装目录中的插件包 `cordis.patch.yml` 末尾删除 `agent-preset-registry` 那 4 行，然后重启 DSH（重新安装会恢复该覆盖）；
  3. 直接卸载本插件。
- 切换默认预设或卸载插件**不会删除已有项目数据**。
- **工具面**：仅在该预设会话注册 `superagent_*` 工具（执行单元/任务链/看板/档案/会话清理等），并注入会话角色与流程说明；其它预设会话不可见。

## 5. 数据边界

> 操作细则（锁 / 压缩 / 报告格式 / scope / 轮换 / 门禁）见 [`docs/00-索引.md`](docs/00-索引.md)。

- **运行期只写工作区内唯一根** `.superagent/`（状态、事件、档案、回收站、临时产物、**回退点 `.superagent/revert/`**）：A4（2026-12-01）起运行期 tmp 写点 = `.superagent/tmp/`（诊断 trace / 工具输出投影 / 长跑日志指针 / 压缩 fallback / m0·m2 事件 / 交接卡），工作区存档默认 = `.superagent/artifacts/{archive-docs,assets,old-versions}`，旧备份迁入 `.superagent/backup/manual/`（旧临时根 `_tmp` 仅保留 `dist` 下安装包产物，最终产物例外）。
- **保留期清理**：运行期产物（临时证据、导出、缓存、备份、存档与 assets 证据副本等）按 `settings.artifactRetentionDays`（默认 30 天）在里程碑触发**按条目彻底删除**；KEEP=账本/设置/公告/映射文件与 memory·prompts 当前文件；会话记录归 DSH 不纳入；assets 副本**不再永久保留**。**回退点 `.superagent/revert/` 是独立保留面**（第 11.5 节）：每链 10 环 / 30 天 / 总容量 `revertCapacityMb`（默认 500 MB）。详见仓库 `口径/记忆与档案口径.md` §9。
- **会话清理是显式工具调用（无自动清理）**：`purge` 手动永久删除 DSH 会话目录（父会话连带清理子代理整树；`dryRun` 缺省、二次确认、删前写 purge manifest），**不可恢复**；回收站（trash/restore）与自动 trash→purge 已于 2026-12-02（O5-R2 用户裁定）下线。DSH「子智能体」roster 的历史成员条目来自父会话日志投影、DSH 0.2.2 无删除成员 API ⇒ 回执 `residual.memberEntries` 如实标 `needsDshChange`（⛔ 不伪造已抹除）。
- **诊断日志默认关闭**：不设置环境变量时不写任何日志文件；如需排查，设置环境变量 `DSH_SUPERAGENT_DIAG_DIR` 指向一个目录后重启 DSH，日志写入该目录（`compress-tool.log` / `m5-compaction.log`）。
- **无遥测、无外传**：不向外部服务上传数据；看板请求只访问本机同源的插件 HTTP 端点。
- 为看板与用量统计，会**只读** DSH 自身的会话与用量元数据；不会修改 DSH 安装目录。
- **秘书通告**：数据源与写入时机见 §2「秘书通告」（工作区 `.superagent/notices.json`，不属于执行单元/任务链状态）。
- **多会话归属字段为只增**：压缩按会话记录最近结果并提供只读投影（无记录 ⇒ 空列表，不伪造归属）；秘书留言可选记录目标/来源会话（旧留言无字段 ⇒ 通用）。旧账本/旧客户端缺字段时按原文显示，不报错。
- **会话接管的交接镜像为只增**：接管（handover）到新会话后，旧子会话的报告/提问/审阅结果会**抄送新会话**一份（只入待读取信箱、不唤醒、不打断旧子会话），旧子会话照常把自己的任务干完；旧子会话全部结束或链终态后登记自动收口、不再投递。登记只增一并写在账本顶层（账本格式版本不变；旧账本缺该字段 ⇒ 读侧按空列表处理，不迁移）。
  - 旧子会话集合按账本字段取（总管行、执行单元的管理员/执行者/历次 attempt 会话）；链内执行单元 id 多来源并集（`ticketIds`／`rings[].ticketId`／`currentTicketId`／按 `ticket.chainId` 反查）。
  - 集合解析状态随登记一并记：有旧会话 = `resolved`；**取票成功但确无旧会话** = `empty`（按「无旧会话」收口）；**取票失败/链行读不出** = `unresolved`（保留登记、不按「无旧会话」收口，接管结果里 `mirror.resolution` 可见）。
  - **快照只覆盖旧链既有会话**：宿主子代理目录里存在、但从未落到票/总管字段的会话不在快照内（宿主无会话树查询接口，本功能只读账本）。
  - 同一消息只投一次：投递前先在账本里**认领**该消息（失败/未投出即回滚，可重投；认领超时自动失效）。

### 5.1 数据格式与迁移（state `schemaVersion` 现行 v7）

- **现行格式**：`.superagent/state.json` 的 `schemaVersion` 为 **7**；`state.scopes[]` 含**可选只增**字段 `summary` / `acceptance` / `deliverable` / `ctx` / `review`（Q12 收口裁决卡，`scope_archive` approve 后写入；旧账本/归档 scope 缺字段 ⇒ 行为不变）。新建账本写 7。
- **v7（2026-12-07 scope item 授权等级 authz 记录）**：每个 `state.scopes[].items[]` **强制存在** `authz`（5 值：`readonly`/`strict`/`suggest`/`extend`/`goal`；**缺省 `suggest`（L2 建议执行）**；只记录、⛔ 不做执行层/硬拦）。
  - **L0–L4 速查（默认 L2）**：

    | 等级 | 名称 | 可自行做 | 仍要问 |
    |---|---|---|---|
    | `readonly` | L0 只读 | 只读/只读测试；产物仅 `_tmp`/`.superagent/tmp` | 任何写文件/改代码/安装/删除 |
    | `strict` | L1 按机制 | 实现细节自由；不做原文未要求的额外改动 | 任何机制/范围/验收变化 |
    | `suggest` | L2 建议执行（默认） | L1 + 机制内小改进/变通（报告留痕） | 机制外变化、安装/不可逆/合并 |
    | `extend` | L3 可扩机制 | 目标内改 schema/格式/设置/工具面/换路径（带迁移与测试） | 安装/重启/发布、不可逆数据、树合并/提交、改验收 |
    | `goal` | L4 目标优先 | 可调拆环/子目标/取舍，自选路径 | 安装/重启/发布、不可逆数据、树合并/提交；目标本身变化 |
  - **迁移**：`node tools/migrate-v6-v7.mjs`（默认 dryRun；真实工作区加 `--apply --confirm-real-workspace --workspace <ws>`）；只给缺失的 item 补 `authz:"suggest"`（L2；已有合法值保留、非法值结构化拒绝、零写入）+ `schemaVersion` 6→7，其它字段逐字保留（⛔ 不补 note/authzReason）。
- **v6（2026-12-06 归属单一来源）**：删除顶层 `state.leadSession`（工作区 lead 单例）与 `state.leadSessions`（root attach 记录表）；会话归属唯一来源改为 **`scope.leadSessionId`**（建该 scope 的会话）——缺/多/已归档 ⇒ fail-closed（⛔ 回落票 origin）；改负责会话的唯一入口是 `superagent_handover`（scope-only），⛔ 直接写 `scope_update`。
  - **迁移**：`node tools/migrate-v5-v6.mjs`（默认 dryRun；真实工作区加 `--apply --confirm-real-workspace --workspace <ws>`）；只删上述两个顶层键 + `schemaVersion` 5→6，其它字段逐字保留（⛔ 不碰 `scope.leadSessionId` / `chain.ownerSessionId` / `ticket.originSessionId`）。
- **v5（2026-12-05 状态机收敛）**：`stopped` 状态退役并与 `paused` 合并（六态：`queued/running/paused/needs_you/done/abandoned`）。
  - **迁移**：仅把 `chains[].status` / `tickets[].status` 的 `stopped` 改为 `paused` + `schemaVersion` 4→5；其它字段（含 `stoppedReason`/`endedAt`/`cleanup`/`attempts`/`result`）逐字保留，⛔ 删行、⛔ 补 `pausedReason`/`pausedFrom`、⛔ 动 `scopes[].items[].state`。
  - **读侧兼容**：旧账本/归档快照里的 `stopped` 仍只读归一为 `paused`（可恢复）；`chain_stop`/`ticket_stop` 保留为 `chain_pause`/`ticket_pause` 等价别名。
- **v4（2026-12-02 归属树补全）**：链行与票行新增**可选只增**字段 `scopeId`（「这条链/这张票属于哪个 scope」），补齐「scope item 只单向引用链/票、链与票反查不到 scope」的结构缺口。
  - **写侧**：`scope_release` 放行出的票带 `scopeId`＝该 scope id；链内环票继承链的 `scopeId`；建链成功后**同事务**把绑定结果写回 `chain.scopeId` 与本链首环票（**只写真正绑定成功**的情形：新建 `[auto]` scope 或绑到既有 scope 项；skip 路径不写，⛔ 不伪造归属）。
  - **缺省不写键**：没有归属的旧链/旧票**不出现** `scopeId`（旧账本/旧归档形状逐字不变；读侧 null 安全、不抛）。
  - **反查**：`superagent_chain_status`（全量 + compact）、`superagent_ticket_show`（`fields` 白名单含 `scopeId`）、`superagent_status` 的 `tasks.scopeIdIndex{chains:[{chainId,scopeId}],scopeIds,chainsWithScope,chainsWithoutScope}`。
  - **权威**：归属的唯一判定源仍是 scope item 的 `chainId`/`ticketId`；`chain.scopeId`/`ticket.scopeId` 是**写时快照**（`scope_update bindChain` 改绑**不会**回写它们）⇒ 判定归属完整性以 item 为准，链/票字段用于反查与展示。
  - **迁移**：v3→v4 `node tools/migrate-v3-v4.mjs`、v4→v5 `node tools/migrate-v4-v5.mjs`（`--apply` 前须用户明话批准；与安装/重启新版本**同一步**，否则旧插件读更高版本报 `state/schema-too-new`）。
- **建链强制归属（U4）**：`chain_create` / `chain_create_from_plan` 在「有活跃 scope ⇒ 自动绑」「无活跃 scope + contextRefs 含 `docs/授权范围-*.md` ⇒ 自动建 `[auto]` scope 并绑」两种情形之外，**一律结构化拒绝且零写入**：`scope/required`（无活跃 scope 也无授权文档）、`scope/ambiguous`（多活跃 scope 不猜，拒绝体带 `candidates`）、`scope/no-free-item`（活跃 scope 无可绑项）、`scope/chain-bound-elsewhere`（该链已被其它 scope 持有）。
- **读侧 fail-closed**：v6 账本 ⇒ 结构化错误 `state/schema-v6-requires-migration`（含 v6→v7 命令）；v5 账本 ⇒ `state/schema-v5-requires-migration`（含 v5→v6 命令）；v4 账本 ⇒ `state/schema-v4-requires-migration`；v3/v2/v1 账本 ⇒ `state/schema-v{3,2,1}-requires-migration`（消息列出**逐步**迁移命令）；`>7` ⇒ `state/schema-too-new`（需升级插件）；⛔ 不静默兼容旧写格式。
- **迁移链（⛔ 不跨级）**：v1→v2 `node tools/migrate-v1-v2.mjs`，v2→v3 `node tools/migrate-v2-v3.mjs`，v3→v4 `node tools/migrate-v3-v4.mjs`，v4→v5 `node tools/migrate-v4-v5.mjs`，v5→v6 `node tools/migrate-v5-v6.mjs`，v6→v7 `node tools/migrate-v6-v7.mjs`。脚本**默认 dryRun**（只读：打印 before/after 计数、sha256、变更清单）；`--apply` 才写：先备份 + 原子写 + 写后读回复核，失败零部分写/回滚；幂等（已是目标版本 ⇒ 0 diff、不写盘、不重复备份）。
- **真机迁移**：真实账本 `--apply` 须明确批准，并与安装/重启新版本**同一步**执行（迁移后旧插件读 v7 会报 too-new）；回滚=恢复备份 + 装回旧版本。
- **工作区布局迁移（A4，2026-12-01）**：旧布局（`_tmp` 临时目录、`fw-supreagent`、`backup`、`.superagent/archive`）已迁入唯一根 `.superagent/`（`.superagent/tmp`、`.superagent/artifacts/{archive-docs,assets,old-versions,legacy-archive}`、`.superagent/backup/manual`）；迁移清单 manifest 落 `.superagent/artifacts/audit/`（按 `artifactRetentionDays` 默认 30 天清理 ⇒ **回滚窗口 30 天**，超期后不可按清单人工搬回）；旧临时根仅保留 `dist` 下安装包产物（最终产物例外）。

#### 装后验收清单（v4 归属树补全，10 项，安装+重启后逐条核）

> ⚠ 本清单为 v4 迁移当时的历史验收记录；现行版本为 **v7** —— 安装+重启后按 `superagent_status({compact:true}).schemaVersion === 7` 核对（迁移与安装/重启须同一步）。

⚠ **顺序必须**：装新包 → **重启** → 在**同一台**再跑 `node tools/migrate-v3-v4.mjs --apply`（须用户明话批准）→ 验收。反序会让旧插件读到 v4 报 `state/schema-too-new`（整区不可读写）。

1. `superagent_ping` ⇒ 版本 = 新包版本（记录 `version` / `milestone`）。
2. `superagent_status({compact:true})` ⇒ `schemaVersion` 为 **4**，工具正常返回（无 `state/schema-*` 错误）。
3. **新链反查**：`superagent_chain_create` 建一条链 ⇒ 返回体 `scopeBinding.scopeId` 非空；再 `superagent_chain_status({id})` ⇒ `chain.scopeId` 与它同值。
4. **环票继承**：`superagent_ticket_show({id: 首环票})` ⇒ `ticket.scopeId` = 链的 `scopeId`；推进到第 2 环后，第 2 环票同样带。
5. **放行票**：`superagent_scope_release({key})` ⇒ 新票 `scopeId` = 该 scope id。
6. **旧数据 null 安全**：任取一张旧票/旧链（无 `scopeId`）跑 `ticket_show` / `chain_status` ⇒ 不抛；返回体**不出现** `scopeId` 键（或 `fields` 显式请求时给 `null`）。
7. **强制归属反例**：scope 项全部物化后尝试建链 ⇒ `scope/no-free-item`，且 `state.chains` 条数**不变**、`state.counters.chain` **不变**（零写入）。
8. **多候选反例**：存在 ≥2 个无法按文档路径唯一匹配的活跃 scope 时建链 ⇒ `scope/ambiguous`，拒绝体带 `candidates`，零写入。
9. **迁移回填**（`--apply` 后）：活跃链/票 `scopeId` 非空；`superagent_status` 的 `tasks.scopeIdIndex.chainsWithoutScope` 落到预期值。
10. **回滚**：装回上一版 tgz + 恢复迁移前备份账本（迁移脚本写前自动备份）。

## 6. 卸载与回滚

- **卸载**：DSH 插件页移除本插件；或执行 `npm uninstall dsh-fwsupreagent`。
- **回滚到旧版**：`npm dist-tag add dsh-fwsupreagent@<旧版> latest`，然后按第 3 节重新安装该版本。
- **卸载后**工作区内 `.superagent/**` 会保留，可手动删除。
- **索引/发现页回滚**：把索引 JSON 里的版本改回旧版并重新托管（发现页有缓存，需等待刷新）。

## 7. 兼容性

- **DSH**：`>=0.2.0-rc.2 <0.3.0`（开发基线为 0.2.2-rc.5）。
- **Node.js**：`^22.19.0 || >=24.0.0`。
- **平台**：仅 Windows（Windows 11 上完成开发与联调；Windows 10 未单独验证）；macOS / Linux 未适配、未实测，暂不支持。
- **宿主依赖**：`@deepseek-ai/cordis ~4.1.0`（peerDependencies，由 DSH 宿主环境提供）。

## 8. 已知问题与限制

- **默认预设覆盖**：安装后新会话默认进入 `fw supreagent`；按第 4 节关闭，重新安装会恢复该覆盖。
- **DSH 版本窗口较窄**：仅支持 `>=0.2.0-rc.2 <0.3.0`；更高版本需等插件适配后再安装。
- **会话清理的 `purge` 不可恢复**：执行前会二次确认，请确认目标会话后才继续。
- **一环一回退点 ≠ 无限历史**：只保最近 10 环 / 30 天 / 每工作区 500 MB（`settings.revertCapacityMb` 可调），超限最旧先删；>1MB 文件不可逐字节还原；`bash`/`pwsh` 脚本写入不在回退面；回退只动文件不动账本（见第 11.5 节）。
- **看板与工具仅在本机同源环境可用**：不提供远程访问或跨机访问。
- **诊断日志默认关闭**：排查时需显式设置 `DSH_SUPERAGENT_DIAG_DIR`（见第 5 节）。
- **重载恢复（A11）的真实主机前提待验证**：插件重载后会重新 adopt 既有 live root 会话（见第 5.8 节末条），但这条依赖宿主 `agents().list()` 在重载时仍能列出既有会话；插件侧只有**模拟**（合成夹具）证据，**真机生效待安装后验证**，判据见仓库内「插件已知问题」文档的 KI-13。
- **一环一回退点的限制**：可退窗口 **最近 10 环 / 30 天**、单文件 **>1MB 只记 sha 不还原**、**只支持整环回退**、脚本写入只可见不承诺还原、账本不回 —— 完整限制卡片见第 11.5 节；`superagent_revert_list` / `superagent_restore` 的返回体与 `node tools/rollback.mjs list` 输出都会随附同一份限制告知。

## 9. 反馈

- 反馈：npm 包页 https://www.npmjs.com/package/dsh-fwsupreagent（或反馈给作者 feiwen）。
- 公开仓库建立前，反馈渠道以发布页说明为准。

## 10. 许可证与第三方

- 本插件：**MIT**，`Copyright (c) 2026 feiwen`，见包内 `LICENSE`。
- 第三方组件：包内 `THIRD_PARTY_NOTICES.md` 列出 3 个上游项目（均为 MIT）及涉及的改写文件；分发时请保留版权声明与许可文本。

## 11. 一环一回退点（可退窗口：最近 10 环 / 30 天）

> 授权：`docs/开批方案-2026-12-04-一环一回退点.md` §3.0 定稿口径（用户 2026-12-04 拍板：一环一个回退点、流程上随时能回退）＋ §10.1 保留口径。

### 11.1 是什么

插件替**任意项目**（代码 / 文档 / 网站 / 游戏工程）干活时，**每个执行单元（＝环）自动留一个回退点**：环开工时记下「本环要改的文件改前长什么样」，环收口时闭合「改后长什么样」。需要回退时，按环把那些文件**逐字节**还原（认内容 sha256，⛔ 不按行号打补丁）。

回退点落在**该项目自己的工作区** `<工作区>/.superagent/revert/`（按工作区隔离；⛔ 不把用户项目内容搬进插件自身工作区）。

### 11.2 机制（写时捕获 + 环边界清单）

| 步骤 | 做什么 | 实现落点 |
|---|---|---|
| ① 环开工 | 定锚：写本环的 `index.json`（链号 / 环号 / 票号 / 开工时间） | `plugin/host/revert-ring.js`（收口）/ `revert-target.js`（布局与判据） |
| ② 写文件 | 执行者 `write` / `edit` 前**捕获 pre**：把该文件现有内容按 sha256 落 blob（同内容只存一份），登记到当前环；与写锁**同一事务**取锁（总管 / 秘书会话的 `write`/`edit` 走同一捕获绑定） | `plugin/host/write-lock-guard.js`（唯一 acquire 落点）+ `plugin/host/revert-capture-binding.js`（捕获绑定；生产装配 `apply-wire-2.js` / `apply-wire-5.js#captureBinding`） |
| ③ 环收口 | 只对**登记过**的文件算现盘 sha ⇒ 记 post（被删掉的记 `existed:false`） | `plugin/host/revert-ring.js` |
| ④ 回退 | 全量预检（blob 存在 + sha 匹配 + 路径不出界 + 现盘须等于记录的 post）⇒ 留 undo 点 ⇒ 逐文件「唯一临时名 → rename → 回读核 sha」⇒ 任何失败用 undo 点**反做** | `plugin/host/revert-restore.js` |

**为什么这样设计**：只记文件清单（git 式）只能「撤掉新增」，**改坏的文件回不去**；改前捕获了内容，才能把改坏的改回原样。同时**不复制整棵项目树**：存储正比于「本环改了哪几个文件」，与项目总大小无关。

### 11.3 覆盖三面（谁能触发捕获 / 谁有回退工具）

| 会话面 | 写入捕获 | `superagent_revert_list`（只读清单） | `superagent_restore`（回退） |
|---|---|---|---|
| **秘书 / lead 面** | ✅ `installSessionFace` 装捕获绑定 | ✅ `installSessionFace` | ✅ `installSessionFace` |
| **总管面** | ✅ `installManagerFace` + `captureBinding` | ✅（只读） | ✅（`face='manager'`） |
| **执行者面** | ✅（`write` / `edit`） | ⛔ **结构性不存在** | ⛔ **结构性不存在**（不在执行者白名单里，⛔ 无法由执行者自己回退） |
| `bash` / `pwsh` 脚本写入 | 仅**可见**（兜底扫描），**不承诺还原** | — | — |

面表单一来源：`plugin/host/tools-main.js` §「面表（B3 H-05 定档）」＋ `registerRevertTools`。

### 11.4 工具面（怎么用）

1. **看这环改了什么**：`superagent_revert_list`（秘书/lead、总管面）⇒ 每环一行：`ringKey`、改动文件清单、能否退到「本环开工前」(`canRollToRingStart`)、能否退到「本环做完」(`canRollToRingDone`，只有 approve 收口的环有)。也可用**只读** CLI：
   ```
   node tools/rollback.mjs list --workspace <项目目录> [--chain <链号>] [--ring <n>] [--json]
   ```
2. **退**：`superagent_restore({ringKey, phase:"pre"|"post"})`
   - `phase:"pre"`（缺省）= 退到**本环开工前**（＝上一环收口后）；
   - `phase:"post"` = 退到**本环做完**（仅 approve 收口的环）；
   - 现盘与记录不符 ⇒ 中止并列冲突清单，`force:true` 才覆盖；
   - 返回 `exitCode`：`0` 全成功 / `2` 部分跳过（>1MB、捕获失败）/ `1` 失败（已反做或需人工）。
3. **重跑**：回退**不动账本**；要重做那一环，用 `superagent_ticket` 的 `retry` 重开票（⛔ 不要指望回退替你改票状态）。

面向非程序员的说法：「把这一环退了」「退到第 2 环做完的时候」「看看这环改了啥」。

### 11.5 限制（必须知道；`superagent_revert_list` / `superagent_restore` 返回体与 `rollback.mjs list` 都随附）

| # | 限制 | 说明 |
|---|---|---|
| ① | **可退窗口 = 最近 10 环（N=10）/ 30 天** | 三重上限**同时生效**：每链 **10 环**（`REVERT_KEEP_RINGS_PER_CHAIN`，代码常量，settings 只能收紧不能放宽）+ **30 天**（沿用 `settings.artifactRetentionDays`）+ **每工作区总容量 500 MB**（settings 键 `revertCapacityMb`，可变，范围 1–102400 MB）。超限**最旧先删**；按里程碑（链终态 / 批收口 / 手动）清理，**非定时器**。当前环（正在跑的那一环）的 pre/post **永不清理**（模块层已实现；生产接线由后续环 C8b 完成，接线前真机拿不到在飞链）。 |
| ② | **单文件 >1MB 只记 sha、不还原** | 大文件只存「改前/改后 sha256」，不存内容 ⇒ 回退时该文件**无法逐字节还原**，如实计入部分跳过（`list` 标 `skippedTooLarge`，`restore` 返回 `exitCode:2`）。 |
| ③ | **只支持整环回退** | ⛔ 不做单文件回退（避免「半退」打出不一致状态）。 |
| ④ | **`bash`/`pwsh` 脚本写入只可见、不承诺还原** | 自动捕获入口只在执行者的 `write` / `edit` 守卫上；脚本绕开守卫写的文件不在回退面内。 |
| ⑤ | **账本不回** | `restore` 只回文件：**不动** `state` / `cursor` / 票状态 / 链状态；重跑由 `ticket retry` 负责。 |
| ⑥ | **回退是一次显式动作** | 只有秘书 / lead / 总管能触发；⛔ 不自动回退、⛔ 不删数据。 |
| ⑦ | **⛔ 不碰 `.git`** | 用户项目若用 git，插件照样自己留回退点，但**不替用户 commit / checkout**；也不进入 `.git/`、`node_modules/`、`.superagent/state.json`、`state-backups/`、`events.jsonl`、临时目录等排除清单。 |

限制数字的单一来源：`plugin/host/revert-retention.js`（`REVERT_KEEP_RINGS_PER_CHAIN` / `REVERT_CAPACITY_SETTING_KEY` / `REVERT_CAPACITY_DEFAULT_MB`）、`plugin/host/revert-target.js`（`REVERT_MAX_FILE_BYTES`）；工具面文案在 `plugin/host/tools-main.js#REVERT_LIMITS_NOTICE`，CLI 文案在 `tools/rollback.mjs#limitNoticeLines`。
