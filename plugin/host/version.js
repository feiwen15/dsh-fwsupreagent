// 由 tools/pack-plugin.mjs 从 plugin/package.json#version 生成；⛔ 不要手改（改 package.json 后跑一次 pack-plugin 即重新生成）
//
// 单一真源：plugin/package.json#version 是**唯一**版本号来源。本文件是它的**生成件**，
// 被 plugin/index.js（PLUGIN_VERSION）与 plugin/test/fixtures/identity.mjs（VERSION）读取。
// 校验：`node tools/pack-plugin.mjs --check-identity` 会比对本文件内容 === package.json#version，
// 且本文件 mtime 须不早于 package.json（防「都改了但忘了重新生成」）。

export const PLUGIN_VERSION = '0.6.90'
