/**
 * open-file.js — 早期版本 Chain A / A1 · E7；早期版本 T7 起「打开」= **Windows 系统默认关联**。
 *
 * 「项目参考文档 → 打开」= **用系统默认程序打开真实文件**（用户口径：要「直接用系统默认程序打开文件」，
 * 不是面板预览）。本模块是 host 侧**纯逻辑层**（Node 可直接单测；⛔ 不写 state/账本/文件；HTTP 路由在
 * `host/board.js#installBoard` 的 `POST {basePath}/open-file`）。
 *
 * 早期版本 T7（按用户要求
 * ）：
 *  - **去 VSCode 硬编码**：早期版本 R2 的「显式 VSCode 优先」检测/启动代码已整体删除；
 *  - win32 打开前**只读探测**扩展名默认关联（`reg query`，⛔ 不写注册表）：
 * 有默认关联 ⇒ `cmd /c start "" <abs>`；无关联 ⇒ Windows 原生「打开方式」选择器
 *    （`rundll32.exe shell32.dll,OpenAs_RunDLL <abs>`，OS 原生、不指定具体程序）；
 * 选择器也不可用 ⇒ 结构化 `open-file/no-association` + 可执行提示（Windows 设置→默认应用）；
 *  - darwin=`open`、linux=`xdg-open`；未知平台 ⇒ `open-file/platform-unsupported`/501（客户端降级只读预览语义保留）；
 *  - ⛔ **exit 0 ≠ 已打开**：成功只代表「打开请求已交给系统」⇒ 用结构化 code 区分通道
 *    （`open-file/launched`+opener:'system' / `open-file/openas`+opener:'openas'），⛔ 不以 exit 0 记「已打开」。
 *
 * 关键安全口径：
 *  - containment **复用** `reference-docs.js`（`normalizePreviewRequestPath` + `resolvePreviewPath`），
 *    ⛔ 不复制第二份归一/判界逻辑；错误码统一映射为 `open-file/*`。
 *  - realpath 二次防线：工作区内符号链接指向区外 ⇒ 403 `open-file/path-outside-workspace`。
 *  - 系统打开只用 `execFile(command, args[], opts, cb)`：**args 数组、无 shell**（⛔ 不拼 shell 字符串、
 *    ⛔ 不传 `shell:true`）。
 *  - `溯源标记`
 *    `isUnsafeOpenExtension`：`.exe/.com/.bat/.cmd/.msi/.scr/.pif/.vbs/...` 一律 415 拒绝（路由层用）。
 *
 * @module dsh-fwsupreagent/host/open-file
 */

import { execFile } from 'node:child_process'
import { extname } from 'node:path'
import { realpath, stat } from 'node:fs/promises'

import {
  isPathInside,
  normalizePreviewRequestPath,
  resolvePreviewPath,
} from './reference-docs.js'

/** 系统打开命令超时（ms）：`cmd /c start`/`open` 立即返回；`xdg-open` 少数发行版会等查看器退出。 */
export const OPEN_FILE_TIMEOUT_MS = 10000

/** 系统打开命令输出上限（bytes）：只用于收集 stderr 摘要，防止异常输出撑大内存。 */
export const OPEN_FILE_MAX_BUFFER = 64 * 1024

/**
 * 拒绝交给系统默认程序启动的扩展名（`溯源标记
 * `；大小写不敏感；只按扩展名判定，不读取文件内容）。
 */
export const OPEN_FILE_UNSAFE_EXTENSIONS = Object.freeze([
  '.exe', '.com', '.bat', '.cmd', '.msi', '.scr', '.pif', '.vbs', '.vbe', '.wsf', '.wsh', '.hta',
  '.ps1', '.psm1', '.reg', '.lnk', '.url', '.dll', '.sys', '.cpl', '.jar',
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 一行可读文本（⛔ 不把异常对象塞进 JSON）。 */
function messageOf(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message !== '') return error.message
  if (typeof error === 'string' && error !== '') return error
  return 'unknown error'
}

/** `reference-docs.js` 的 `file-preview/*` 错误码 ⇒ 本端点 `open-file/*`（语义/状态码不变，只是域前缀）。 */
function openCodeOf(previewCode) {
  const code = typeof previewCode === 'string' && previewCode !== '' ? previewCode : 'open-file/failure'
  return code.startsWith('file-preview/') ? `open-file/${code.slice('file-preview/'.length)}` : code
}

/**
 * 工作区相对/绝对路径 ⇒ 工作区内绝对目标（纯词法，不触盘；越界 403 / 非法 400）。
 * containment 复用 `reference-docs.js`（单一来源；与 `/file-preview` 判据逐字一致），只映射错误码前缀。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {unknown} rawPath 请求 body `path`（工作区相对或绝对）
 * @returns {{ok:true, absolutePath:string, relativePath:string}
 *   |{ok:false, status:number, code:string, message:string, path?:string}}
 */
export function resolveOpenFilePath(workspace, rawPath) {
  const normalized = normalizePreviewRequestPath(rawPath)
  if (normalized.ok !== true) {
    return { ok: false, status: 400, code: openCodeOf(normalized.code), message: normalized.message }
  }
  const resolved = resolvePreviewPath(workspace, normalized.path)
  if (resolved.ok !== true) {
    return {
      ok: false,
      status: Number.isInteger(resolved.status) ? resolved.status : 400,
      code: openCodeOf(resolved.code),
      message: resolved.message,
      ...(resolved.path !== undefined ? { path: resolved.path } : {}),
    }
  }
  return { ok: true, absolutePath: resolved.absolute, relativePath: resolved.relative }
}

/**
 * 解析并复核一个**已存在的普通文件**（async；触盘只读）：
 * 纯词法判界 → realpath 二次防线（symlink escape 403）→ stat（缺失 404 / 非普通文件 400）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {unknown} rawPath 请求 body `path`
 * @returns {Promise<{ok:true, absolutePath:string, relativePath:string}
 *   |{ok:false, status:number, code:string, message:string, path?:string}>}
 */
export async function resolveExistingWorkspaceFile(workspace, rawPath) {
  const resolved = resolveOpenFilePath(workspace, rawPath)
  if (resolved.ok !== true) return resolved
  let realTarget
  let realWorkspace
  try {
    realTarget = await realpath(resolved.absolutePath)
    realWorkspace = await realpath(workspace)
  } catch (error) {
    return {
      ok: false,
      status: 404,
      code: 'open-file/not-found',
      message: `file is not readable (missing or permission denied): ${messageOf(error)}`,
      path: resolved.relativePath,
    }
  }
  if (isPathInside(realWorkspace, realTarget) !== true) {
    return {
      ok: false,
      status: 403,
      code: 'open-file/path-outside-workspace',
      message: 'file resolves outside the workspace (symlink escape is refused)',
      path: resolved.relativePath,
    }
  }
  let fileStat
  try {
    fileStat = await stat(realTarget)
  } catch (error) {
    return {
      ok: false,
      status: 404,
      code: 'open-file/not-found',
      message: `file is not readable (missing or permission denied): ${messageOf(error)}`,
      path: resolved.relativePath,
    }
  }
  if (fileStat.isFile() !== true) {
    return { ok: false, status: 400, code: 'open-file/not-a-file', message: 'path is not a regular file', path: resolved.relativePath }
  }
  return { ok: true, absolutePath: realTarget, relativePath: resolved.relativePath }
}

/**
 * 可执行/脚本类扩展名拒绝（`溯源标记`）。
 * @param {unknown} filePath 文件路径（绝对/相对均可；大小写不敏感）
 * @returns {boolean} true = 该扩展名不允许交给系统默认程序启动
 */
export function isUnsafeOpenExtension(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return false
  const ext = extname(filePath.trim()).toLowerCase()
  return ext !== '' && OPEN_FILE_UNSAFE_EXTENSIONS.includes(ext)
}

// ---------------------------------------------------------------------------
// launcher 执行/失败摘要（早期版本/早期版本抽出；所有 opener 共用同一执行口径）
// ---------------------------------------------------------------------------

/**
 * 执行一次外部 launcher（async；callback 形态 execFile：`(file, args[], options, callback)`）。
 *
 * 口径（所有 opener 共用，⛔ 不再各写一套）：
 *  - args 必须是**数组**、命令固定（⛔ 不拼 shell 字符串、⛔ 不传 `shell:true`）；
 *  - callback 错误对象补 `stdout/stderr` 摘要（`failureDetailOf` 用）；
 *  - execFileImpl 同步 throw 也转成回调结果（调用方只处理一种形状）。
 *
 * @param {string} command 可执行文件
 * @param {string[]} args 参数数组
 * @param {object} execOptions execFile 选项
 * @param {(file:string,args:string[],options:object,callback:Function)=>unknown} execFileImpl execFile 形态实现
 * @returns {Promise<{ok:true,stdout:string,stderr:string}|{ok:false,error:unknown}>}
 */
async function runLauncher(command, args, execOptions, execFileImpl) {
  try {
    const result = await new Promise((resolve, reject) => {
      let settled = false
      const callback = (error, stdout, stderr) => {
        if (settled) return
        settled = true
        if (error) {
          // 只补真实回调给出的 stdout/stderr（⛔ 不把已有 stderr 覆盖成 undefined）。
          try {
            if (stdout !== undefined) error.stdout = stdout
            if (stderr !== undefined) error.stderr = stderr
          } catch { /* error 可能是 frozen/原始值：失败摘要仍走 messageOf */ }
          reject(error)
          return
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        })
      }
      try {
        execFileImpl(command, args.slice(), execOptions, callback)
      } catch (error) {
        callback(error)
      }
    })
    return { ok: true, ...result }
  } catch (error) {
    return { ok: false, error }
  }
}

/** 失败摘要：stderr 优先，否则错误 message；截断 300 字符（⛔ 不把异常对象塞进 JSON）。 */
function failureDetailOf(failure) {
  const rawStderr = failure !== null && typeof failure === 'object' ? failure.stderr : undefined
  const stderr = typeof rawStderr === 'string'
    ? rawStderr
    : (rawStderr instanceof Uint8Array ? Buffer.from(rawStderr).toString('utf8') : '')
  return (stderr.trim() !== '' ? stderr : messageOf(failure)).slice(0, 300)
}

/**
 * 系统默认程序打开命令规格（**纯函数**；不执行、不触盘）。
 *
 * - win32 ⇒ `{command:'cmd', args:['/c','start','',absolutePath]}`（`''` 是 `start` 的标题占位）
 * - darwin ⇒ `{command:'open', args:[absolutePath]}`
 * - linux ⇒ `{command:'xdg-open', args:[absolutePath]}`
 * - 其它 ⇒ `{ok:false, code:'open-file/platform-unsupported', status:501, platform}`
 *
 * 安全口径：目标必须是服务端 realpath 复核过的**真实绝对路径**；args 数组交给 execFile（不经 shell）。
 *
 * @param {string} platform `process.platform`（可注入，便于三平台单测）
 * @param {string} absolutePath 工作区内规范绝对路径
 * @returns {{command:string, args:string[]}
 *   |{ok:false, code:'open-file/platform-unsupported', status:501, platform:string}}
 */
export function systemOpenerPlan(platform, absolutePath) {
  const current = typeof platform === 'string' && platform !== '' ? platform : process.platform
  const target = typeof absolutePath === 'string' ? absolutePath : ''
  if (current === 'win32') return { command: 'cmd', args: ['/c', 'start', '', target] }
  if (current === 'darwin') return { command: 'open', args: [target] }
  if (current === 'linux') return { command: 'xdg-open', args: [target] }
  return { ok: false, code: 'open-file/platform-unsupported', status: 501, platform: current }
}

/**
 * 用系统默认程序打开一个真实绝对路径（async）。
 *
 * `execFileImpl` 默认 `node:child_process#execFile`（**callback 形态**：`(file, args, options, callback)`）；
 * 单测注入假实现记录 `(command, args, options)` 并回调结果 —— 不会真的拉起程序。
 * 选项固定 `{windowsHide:true, timeout:OPEN_FILE_TIMEOUT_MS, maxBuffer:OPEN_FILE_MAX_BUFFER}`；
 * ⛔ 不传 `shell:true`、⛔ 不拼 shell 字符串（命令固定三选一，路径只作为 args 数组元素）。
 *
 * @param {string} absolutePath 真实绝对路径（路由层已 realpath/stat/扩展名复核）
 * @param {object} [options]
 * @param {string} [options.platform] 默认 `process.platform`
 * @param {(file:string,args:string[],options:object,callback:Function)=>unknown} [options.execFileImpl] 默认 `execFile`
 * @returns {Promise<{ok:true, code:'open-file/opened', platform:string, opener:'system'}
 *   |{ok:false, status:number, code:string, message:string, platform:string}>}
 */
export async function openWithSystemApp(absolutePath, options = {}) {
  const source = isObject(options) ? options : {}
  const platform = typeof source.platform === 'string' && source.platform !== '' ? source.platform : process.platform
  const execFileImpl = typeof source.execFileImpl === 'function' ? source.execFileImpl : execFile
  const plan = systemOpenerPlan(platform, absolutePath)
  if (plan.ok === false) return plan
  const execOptions = {
    windowsHide: true,
    timeout: OPEN_FILE_TIMEOUT_MS,
    maxBuffer: OPEN_FILE_MAX_BUFFER,
    // execFile 本身不经 shell；显式 false 防未来误改（⛔ shell:true / 字符串命令一律禁止）。
    shell: false,
  }
  let failure
  const run = await runLauncher(plan.command, plan.args, execOptions, execFileImpl)
  if (run.ok !== true) failure = run.error
  if (failure === undefined) {
    return { ok: true, code: 'open-file/opened', platform, opener: 'system' }
  }
  const detail = failureDetailOf(failure)
  const code = failure !== null && typeof failure === 'object' ? failure.code : undefined
  if (code === 'ENOENT') {
    return {
      ok: false,
      status: 501,
      code: 'open-file/launcher-missing',
      message: `system launcher not found (${plan.command}): ${detail}`,
      platform,
    }
  }
  return {
    ok: false,
    status: 500,
    code: 'open-file/launch-failed',
    message: `system opener failed (${plan.command}): ${detail}`,
    platform,
  }
}

// ---------------------------------------------------------------------------
// 早期版本 T7：Windows 系统默认关联探测 + 原生「打开方式」选择器（去 早期版本显式 VSCode 硬编码）
// ---------------------------------------------------------------------------
// 按用户要求
// ⇒ 早期版本 R2 的「显式 VSCode 优先」检测/启动代码（检测 PATH/where/常见目录、
// Code.exe + cli.js 等价启动）**已整体删除**，本文件不再含任何 VSCode 检测/启动代码。
// 现口径（跨平台可发布）：
//  - win32 打开前**只读探测**扩展名是否有默认关联（`reg query`，⛔ 不写注册表）：
//    ① HKCU\...\FileExts\<ext>\UserChoice 的 `ProgId`（用户显式选择的默认程序，优先级最高）；
//    ② HKCR\<ext> 的默认值（安装器/系统注册的 ProgID）。
// 有默认关联 ⇒ `cmd /c start "" <abs>`（系统按关联打开）；
// 无关联 ⇒ Windows 原生「打开方式」选择器 `rundll32.exe shell32.dll,OpenAs_RunDLL <abs>`
//    （OS 原生、不指定具体程序；用户选一次并勾选「始终」即恢复一键打开）；
// 探测本身失败（reg 缺失/超时）⇒ 按「无关联」继续走选择器（⛔ 不阻断打开、⛔ 不假成功）；
// 选择器也不可用 ⇒ 结构化 `open-file/no-association` + 可执行提示（Windows 设置→默认应用）。
//  - 其余平台 = 系统默认命令（darwin `open` / linux `xdg-open`）；未知平台 501 platform-unsupported。
//  - ⛔ exit 0 ≠ 已打开：成功 code 用 `open-file/launched`（opener:'system'）或 `open-file/openas`
//    （opener:'openas'，只表示「选择器已拉起」）；失败一律结构化 code，⛔ 不静默。

/** win32 默认关联探测（`reg query`）超时（ms）：只读探测，失败/超时按「无关联」继续走 OpenAs。 */
export const OPEN_FILE_ASSOC_TIMEOUT_MS = 2000

/** Windows 原生「打开方式」选择器命令（不指定任何具体应用 ⇒ 不硬编码程序）。 */
export const OPEN_FILE_OPENAS_COMMAND = 'rundll32.exe'

/** Windows「打开方式」选择器入口（shell32 导出函数；目标路径作为下一参数，args 数组、无 shell）。 */
export const OPEN_FILE_OPENAS_ENTRY = 'shell32.dll,OpenAs_RunDLL'

/**
 * win32 默认关联只读探测命令（**纯函数**；不执行/不触盘、⛔ 不写注册表）。
 *
 * 探测顺序 = 用户显式选择（UserChoice.ProgId）→ HKCR 扩展名默认值；任一命中即视为「有默认关联」。
 * 无扩展名/非法输入 ⇒ `[]`（无按类型关联，直接走「打开方式」选择器）。
 *
 * @param {unknown} absolutePath 目标路径（绝对路径）
 * @returns {Array<{source:'user-choice'|'hkcr', command:string, args:string[]}>}
 */
export function associationProbeCommandsOf(absolutePath) {
  const target = typeof absolutePath === 'string' ? absolutePath.trim() : ''
  if (target === '') return []
  const ext = extname(target).toLowerCase()
  if (ext === '' || ext === '.') return []
  return [
    {
      source: 'user-choice',
      command: 'reg.exe',
      args: ['query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`, '/v', 'ProgId'],
    },
    {
      source: 'hkcr',
      command: 'reg.exe',
      args: ['query', `HKCR\\${ext}`, '/ve'],
    },
  ]
}

/**
 * 默认值是否「可当作关联 ProgID」（ASCII 类名 / CLSID 点分标识 / `Applications\xxx.exe` 形态）。
 * 真实机实测（早期，本机 `reg query HKCR\.md /ve` exit 0）：
 *   `    (Default)    REG_SZ    (value not set)`
 * —— 键存在但默认值**未设置**时 reg.exe 输出占位符 `(value not set)`（中文系统为 `（值未设置）`），
 * ⛔ 不得当成关联（否则 `.md` 会误走 `cmd /c start` 回到 早期版本的「静默无窗口」假成功）。
 * 只认 ASCII 标识符形态的值；非法/占位/空 ⇒ 无关联（安全回退到「打开方式」选择器）。
 */
const ASSOCIATION_PROGID_PATTERN = /^[A-Za-z0-9_.\\+-]+$/

/**
 * `reg query` 输出 ⇒ 是否存在**非空且形态合法**的默认值（**纯函数**）。
 *
 * 典型输出（4 空格缩进）：
 *    `    ProgId    REG_SZ    Applications\Code.exe`
 *    `    (Default)    REG_SZ    txtfilelegacy`
 * 只有键路径（键存在但无默认值/无该值）、空值、占位符 `(value not set)`/`（值未设置）`、错误输出 ⇒ `false`。
 *
 * @param {unknown} stdout reg query 标准输出
 * @returns {boolean}
 */
export function hasAssociationValueOf(stdout) {
  if (typeof stdout !== 'string' || stdout === '') return false
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/\sREG_(?:SZ|EXPAND_SZ|MULTI_SZ)\s+(\S.*)$/)
    if (match === null) continue
    const value = match[1].trim()
    if (value !== '' && ASSOCIATION_PROGID_PATTERN.test(value)) return true
  }
  return false
}

/**
 * 只读探测「该扩展名是否有 Windows 默认关联」（async；win32 专用，⛔ 不写注册表/不拉起程序）。
 *
 * 探测失败（execFile ENOENT/超时/输出不可解析）**不作为打开失败**：返回 `associated:false`，
 * 调用方继续走「打开方式」选择器（用户仍能打开文件；⛔ 不静默失败）。
 *
 * @param {string} absolutePath 目标真实绝对路径
 * @param {object} [options]
 * @param {(file:string,args:string[],options:object,callback:Function)=>unknown} [options.execFileImpl] 默认 `execFile`
 * @returns {Promise<{associated:boolean, source?:'user-choice'|'hkcr', attempts:Array<object>, reason?:string}>}
 */
export async function probeExtensionAssociation(absolutePath, options = {}) {
  const source = isObject(options) ? options : {}
  const execFileImpl = typeof source.execFileImpl === 'function' ? source.execFileImpl : execFile
  const probes = associationProbeCommandsOf(absolutePath)
  const attempts = []
  if (probes.length === 0) return { associated: false, attempts, reason: 'no-extension' }
  for (const probe of probes) {
    const run = await runLauncher(probe.command, probe.args, {
      windowsHide: true,
      timeout: OPEN_FILE_ASSOC_TIMEOUT_MS,
      maxBuffer: OPEN_FILE_MAX_BUFFER,
      shell: false,
    }, execFileImpl)
    if (run.ok === true && hasAssociationValueOf(run.stdout) === true) {
      return { associated: true, source: probe.source, attempts }
    }
    attempts.push({
      source: probe.source,
      reason: run.ok === true ? 'no-default-value' : 'query-failed',
      ...(run.ok === true ? {} : { detail: failureDetailOf(run.error) }),
    })
  }
  return { associated: false, attempts }
}

/** Windows 原生「打开方式」选择器命令规格（**纯函数**；不执行、不触盘）。 */
export function openAsOpenerPlan(absolutePath) {
  const target = typeof absolutePath === 'string' ? absolutePath : ''
  return { command: OPEN_FILE_OPENAS_COMMAND, args: [OPEN_FILE_OPENAS_ENTRY, target] }
}

/**
 * 无默认关联时的**可执行提示**（结构化响应 `hint`；客户端失败提示会一并展示）。
 * ⛔ 不伪造成功，只说明用户如何恢复一键打开。
 *
 * @param {unknown} filePath 目标路径（仅用于提取扩展名做提示文案）
 * @returns {string}
 */
export function noAssociationHintOf(filePath) {
  const ext = extname(typeof filePath === 'string' ? filePath.trim() : '').toLowerCase()
  const typeText = ext === '' ? '该文件类型' : `「${ext}」文件`
  return `Windows 没有为${typeText}设置默认程序：请到「Windows 设置 → 应用 → 默认应用」按文件类型选择默认程序`
    + '（或在文件上右键 →「打开方式」→「选择其他应用」并勾选「始终」）。'
}

/**
 * 用 **Windows 原生「打开方式」选择器**打开真实绝对路径（async；win32）。
 *
 * 执行口径：`execFile('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', abs], {windowsHide:true,
 * timeout:OPEN_FILE_TIMEOUT_MS, maxBuffer:OPEN_FILE_MAX_BUFFER, shell:false})` —— args 数组、无 shell。
 * 成功只代表**选择器已拉起**（`open-file/openas`，⛔ 不是「文件已打开」）；选择器不可用 ⇒
 * `open-file/no-association`/501（含可执行提示）；其它启动失败 ⇒ `open-file/openas-failed`/500（含提示）。
 *
 * @param {string} absolutePath 真实绝对路径（路由已 realpath/stat/扩展名复核）
 * @param {object} [options]
 * @param {string} [options.platform] 默认 `process.platform`
 * @param {Function} [options.execFileImpl] 默认 `node:child_process#execFile`（单测注入 fake）
 * @returns {Promise<{ok:true, code:'open-file/openas', opener:'openas', platform:string, launcherExit:0}
 *   |{ok:false, status:number, code:string, message:string, hint:string, platform:string, errorCode?:string}>}
 */
async function openWithOpenAs(absolutePath, options = {}) {
  const source = isObject(options) ? options : {}
  const platform = typeof source.platform === 'string' && source.platform !== '' ? source.platform : process.platform
  const execFileImpl = typeof source.execFileImpl === 'function' ? source.execFileImpl : execFile
  const plan = openAsOpenerPlan(absolutePath)
  const run = await runLauncher(plan.command, plan.args, {
    windowsHide: true,
    timeout: OPEN_FILE_TIMEOUT_MS,
    maxBuffer: OPEN_FILE_MAX_BUFFER,
    // execFile 本身不经 shell；显式 false 防未来误改（⛔ shell:true / 字符串命令一律禁止）。
    shell: false,
  }, execFileImpl)
  if (run.ok === true) {
    return { ok: true, code: 'open-file/openas', opener: 'openas', platform, launcherExit: 0 }
  }
  const detail = failureDetailOf(run.error)
  const errorCode = run.error !== null && typeof run.error === 'object' ? run.error.code : undefined
  const hint = noAssociationHintOf(absolutePath)
  if (errorCode === 'ENOENT') {
    return {
      ok: false,
      status: 501,
      code: 'open-file/no-association',
      message: `no default program for this file type and the Windows "Open with" picker is unavailable: ${detail}`,
      hint,
      platform,
    }
  }
  return {
    ok: false,
    status: 500,
    code: 'open-file/openas-failed',
    message: `Windows "Open with" picker failed (${plan.command}): ${detail}`,
    hint,
    platform,
    ...(typeof errorCode === 'string' ? { errorCode } : {}),
  }
}

/**
 * 工作区真实文件打开**唯一入口**（route 用）：Windows 系统默认关联 / 原生「打开方式」选择器。
 *
 * 返回契约（⛔ exit0 ≠ 已打开 ⇒ 结构化 code 区分通道）：
 *  - win32 有默认关联且 `cmd /c start` 启动成功：`{ok:true, code:'open-file/launched', opener:'system',
 *    platform:'win32', launcherExit:0}`；
 *  - win32 无默认关联且选择器拉起成功：`{ok:true, code:'open-file/openas', opener:'openas',
 *    platform:'win32', launcherExit:0}`（只代表选择器已拉起）；
 *  - win32 无关联且选择器不可用：`{ok:false, status:501, code:'open-file/no-association', hint:'…'}`；
 *  - 系统 opener 启动失败 ⇒ `launcher-missing`/501 或 `launch-failed`/500（结构化 message）；
 *  - 非 win32：darwin=`open`、linux=`xdg-open`（成功 code=`open-file/launched`, opener:'system'）；
 *  - 未知平台 ⇒ 保留 `open-file/platform-unsupported`/501 语义（客户端据此降级只读预览）。
 *
 * @param {string} absolutePath 真实绝对路径（route 已 realpath/stat/扩展名复核）
 * @param {object} [options]
 * @param {string} [options.platform] 默认 `process.platform`
 * @param {Function} [options.execFileImpl] execFile 注入（单测：记录命令/参数，不真拉起程序）
 * @returns {Promise<object>} 见上返回契约
 */
export async function openWorkspaceFile(absolutePath, options = {}) {
  const source = isObject(options) ? options : {}
  const platform = typeof source.platform === 'string' && source.platform !== '' ? source.platform : process.platform
  const execFileImpl = typeof source.execFileImpl === 'function' ? source.execFileImpl : execFile
  // 非 win32：不探测 Windows 注册表，直接走各自系统默认 opener（未知平台 501 语义保留）。
  if (platform !== 'win32') {
    const system = await openWithSystemApp(absolutePath, { platform, execFileImpl })
    if (system.ok === true) return { ...system, code: 'open-file/launched', opener: 'system', launcherExit: 0 }
    return system
  }
  // win32：打开前**只读**探测扩展名默认关联（⛔ 不写注册表；探测失败按无关联继续）。
  const association = await probeExtensionAssociation(absolutePath, { execFileImpl })
  if (association.associated === true) {
    const system = await openWithSystemApp(absolutePath, { platform, execFileImpl })
    if (system.ok === true) return { ...system, code: 'open-file/launched', opener: 'system', launcherExit: 0 }
    return system
  }
  // 无默认关联 ⇒ Windows 原生「打开方式」选择器（用户选一次并勾选「始终」即恢复一键打开）。
  return await openWithOpenAs(absolutePath, { platform, execFileImpl })
}
