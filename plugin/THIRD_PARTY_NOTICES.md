# Third-Party Notices / 第三方版权声明

本包（npm 包 `dsh-fwsupreagent`）包含改写自以下上游项目的代码。下列各上游项目均为 MIT 许可；其许可条款分别适用于下文列出的对应文件。

## 1. dsh-superagent-prototype

- **项目/来源**：`dsh-superagent-prototype`（DSH 官方原型，随宿主 `app.asar` 分发的源码）
- **版权行**：`Copyright (c) 2026 DeepSeek Harness Team`
- **许可证**：MIT
- **与本包的关系**：改写落地（按原型语义在未 import 上游代码的前提下重写为独立实现）
- **涉及文件**：`host/decorate.js`、`host/workers.js`、`host/tickets.js`

## 2. dsh-live-compact v1.1.5

- **项目/来源**：`dsh-live-compact` v1.1.5
- **版权行**：`Copyright (c) 2026 Merkyor`
- **许可证**：MIT
- **与本包的关系**：改写/等价实现（压缩常量与引擎探测思路）
- **涉及文件**：`host/compress-engine.js`、`host/compression.js`、`adapter.js`、`host/probe.js`

## 3. dsh-plugin-sleep-not-permitted v0.4.0

- **项目/来源**：`dsh-plugin-sleep-not-permitted` v0.4.0
- **版权行**：`Copyright (c) 2026 JJJACKsong`
- **许可证**：MIT
- **与本包的关系**：融合改写（前台等待禁止规则）
- **涉及文件**：`host/guard.js`

## MIT License（适用于上述各组件）

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

以上 MIT 条款分别适用于上述各组件。

## 本包自身许可

本包自身许可见 `LICENSE`（MIT, Copyright (c) 2026 feiwen）。
