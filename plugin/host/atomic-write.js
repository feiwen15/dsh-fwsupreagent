/**
 * atomic-write.js — 早期版本 R7-B2 / R2-21
 *
 * **原子写原语单一实现**（弱实现迁入；原样样板 = storage.writeState 的「唯一临时名 + rename + 失败清理」）：
 *  1) 同目录唯一临时名 `<target>.tmp-<pid>-<random8>`（pid+随机，**⛔ 不用固定/时间戳半固定名**）；
 *  2) 写临时文件（可选 fsync）→ rename 覆盖目标；
 *  3) rename 失败：可选 `fallbackCopy`（copy+unlink 兜底，保留旧 ledger 语义）；否则抛错；
 *  4) **任何失败路径都清理临时件**（不残留 `.tmp-*`）；
 *  5) 支持 `fs` 逐项注入（测试模拟 rename/write 失败；缺项回退 node:fs/promises）。
 *
 * 强实现（带写前备份/受限降级/固定名兼容清理）不在本批迁移：
 *  - `storage.writeState`（state 级备份 + 受限降级 + 测试隔离守卫，语义专属）；
 *  - `board.writeJsonAtomic` / `memory.writeFileAtomic*`（fsync + rename/copy 兜底；m69 源码锚冻结）。
 *
 * 约束：只 import node 内置（leaf）。
 */
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 默认 rename 重试退避（与 storage 样板同形；本 helper 默认 1 次，即不重试）。 */
export const ATOMIC_WRITE_RENAME_BACKOFF_MS = Object.freeze([20, 50, 100])

const isFunction = (value) => typeof value === 'function'

/** 组合 fs 操作面：注入优先，缺项回退真实 fs（旧 deps.fs 注入口径不变）。 */
function fsOpsOf(injected) {
  const fs = injected !== null && typeof injected === 'object' ? injected : {}
  return {
    mkdir: isFunction(fs.mkdir) ? fs.mkdir : mkdir,
    writeFile: isFunction(fs.writeFile) ? fs.writeFile : writeFile,
    open: isFunction(fs.open) ? fs.open : open,
    rename: isFunction(fs.rename) ? fs.rename : rename,
    copyFile: isFunction(fs.copyFile) ? fs.copyFile : copyFile,
    unlink: isFunction(fs.unlink) ? fs.unlink : unlink,
    /** 注入面是否显式提供 rm（旧 session-cleanup/parent-catalog 用 fs.rm 清 tmp）。 */
    injectedRm: isFunction(fs.rm) ? fs.rm : undefined,
  }
}

/** 清理临时件（永不抛；注入 rm 优先（旧 fs.rm 语义），其次 unlink）。 */
async function removeTmpQuietly(ops, tmp) {
  try {
    if (isFunction(ops.injectedRm)) await ops.injectedRm(tmp, { force: true })
    else if (isFunction(ops.unlink)) await ops.unlink(tmp)
  } catch {
    /* 清理失败不影响主错误 */
  }
}

/**
 * 原子写文本。
 *
 * @param {string} target 目标路径（同目录临时名派生自它）
 * @param {string} text 内容
 * @param {{fs?:object, encoding?:string, fsync?:boolean, fallbackCopy?:boolean, renameRetries?:number, trace?:(line:string)=>void}} [options]
 *   - `fs`：逐项覆盖 mkdir/writeFile/open/rename/copyFile/unlink/rm（测试注入）
 *   - `fsync`：true ⇒ open+write+sync+close（否则 writeFile）
 *   - `fallbackCopy`：true ⇒ rename 失败时 copyFile+unlink 兜底（旧 ledger 语义；默认 false=抛错）
 *   - `renameRetries`：rename 重试次数（默认 1）
 *   - `trace`：可选诊断留痕（缺省 no-op ⇒ 行为逐字不变）；**实现必须永不抛**（host `trace.js` 即此契约——
 *     fsync 的 best-effort 语义依赖它不自抛，否则 fsync 异常会经此逃出）
 * @returns {Promise<string>} 目标路径
 */
export async function writeTextAtomic(target, text, options = {}) {
  const opt = options !== null && typeof options === 'object' ? options : {}
  const ops = fsOpsOf(opt.fs)
  const encoding = typeof opt.encoding === 'string' ? opt.encoding : 'utf8'
  const retries = Number.isInteger(opt.renameRetries) && opt.renameRetries > 0 ? opt.renameRetries : 1
  await ops.mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  let renamed = false
  try {
    if (opt.fsync === true) {
      const handle = await ops.open(tmp, 'w')
      try {
        await handle.writeFile(text, encoding)
        try {
          await handle.sync()
        } catch (error) {
          /* fsync best-effort：失败不改变写结果；经注入 trace 留痕（缺省 no-op，行为逐字不变）。 */
          if (typeof opt.trace === 'function') opt.trace(`atomic-write fsync failed ${target}: ${String(error)}`)
        }
      } finally {
        try {
          await handle.close()
        } catch {
          /* ignore */
        }
      }
    } else {
      await ops.writeFile(tmp, text, encoding)
    }
    let lastError = null
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        await ops.rename(tmp, target)
        renamed = true
        lastError = null
        break
      } catch (error) {
        lastError = error
        const backoff = ATOMIC_WRITE_RENAME_BACKOFF_MS[attempt]
        if (backoff !== undefined) await new Promise((done) => setTimeout(done, backoff))
      }
    }
    if (!renamed) {
      if (opt.fallbackCopy === true) {
        await ops.copyFile(tmp, target)
        await removeTmpQuietly(ops, tmp)
        renamed = true
      } else {
        throw lastError ?? new Error('atomic-rename-failed')
      }
    }
    return target
  } catch (error) {
    await removeTmpQuietly(ops, tmp)
    throw error
  }
}

/**
 * 原子写 JSON（`JSON.stringify(value, null, 2) + '\n'`，与旧各 `writeJsonAtomic` 格式逐字一致）。
 * @param {string} target
 * @param {unknown} value
 * @param {object} [options] 同 writeTextAtomic
 * @returns {Promise<string>}
 */
export async function writeJsonAtomic(target, value, options = {}) {
  return writeTextAtomic(target, `${JSON.stringify(value, null, 2)}\n`, options)
}
