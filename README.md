# fw supreagent

> DSH 插件 · 版本 0.6.90 · MIT · 仅 Windows

fw supreagent 是面向 DSH（DeepSeek Harness）的会话触发式调度插件：你与主会话对话，它把任务拆成工单与链，派给独立的执行者会话推进，并用看板与项目档案汇报进展。

## 安装

前置条件：DSH `>=0.2.0-rc.2 <0.3.0`（0.2.x 系列）；Node.js `^22.19.0 || >=24.0.0`；平台仅 Windows（Windows 11 实测；Windows 10 未单独验证）。

**方式 A（推荐，桌面版）**：打开 DSH 插件管理页 → 在发现页/安装入口输入 bundle 名 `dsh-fwsupreagent` → 安装 → 重启 DSH。

**方式 B（命令行/手动）**：按你的 DSH 版本支持的 CLI/包管理入口安装 `dsh-fwsupreagent`（例如在 profile 目录执行 `npm install dsh-fwsupreagent`），再在插件页登记并启用；桌面版以插件页为准。

安装完成后新开会话：默认预设为 `fw supreagent`，侧栏出现看板即表示已启用。详细功能、权限与副作用、数据边界、卸载回滚、兼容性与已知问题见 [`plugin/README.md`](plugin/README.md)。

## 仓库结构

- `plugin/`：插件包源码（发布到 npm 的内容）。
- `README.md`：本说明。
- `LICENSE`：MIT 许可证，`Copyright (c) 2026 feiwen`。

## 许可证与第三方

- 本插件：**MIT**，`Copyright (c) 2026 feiwen`，见 `LICENSE`。
- 第三方组件：`plugin/THIRD_PARTY_NOTICES.md` 列出 3 个上游项目（均为 MIT）及涉及的改写文件；分发时请保留版权声明与许可文本。

## 反馈

- 反馈：npm 包页 https://www.npmjs.com/package/dsh-fwsupreagent（或反馈给作者 feiwen）。
