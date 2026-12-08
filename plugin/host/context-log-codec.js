/**
 * context-log-codec.js — O5-R2（Q6=A 下线 parent-catalog-retire 退休路径时迁出的纯 helper）。
 *
 * 迁出来源：`plugin/host/parent-catalog-retire.js`（原 :152 probeZstdCapability / :182 sha256Of / :306 splitZstdFrames）。
 * 为什么单独成模块：parent-catalog-retire 的**退休路径**（改写父会话日志 `session.v4.jsonl.zstd`）按用户裁定
 * Q6=A 下线，但这三个 helper 被 4 个 context 模块复用（`context-attribution.js` / `context-autogen.js` /
 * `context-gen-ctx.js` / `context-export.js`）⇒ 迁出后这 4 处 import 改为直接指向本模块，保链路稳定。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数 + `node:*` IO API；永不抛（结构化返回）。
 * ⛔ 本模块不包含任何「写父会话日志」能力（退休路径已下线）。
 */
import { createHash } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { errorText } from './status-normalize.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 默认 zstd 面（测试可注入以模拟「现场 API 不可用」）。 */
const DEFAULT_ZSTD = Object.freeze({ zstdCompressSync, zstdDecompressSync, checksumParam: zlibConstants.ZSTD_c_checksumFlag })

/** zstd 面（`deps.zstd` 逐项覆盖）。 */
function zstdOf(deps) {
  const d = isObject(deps) ? deps : {}
  const custom = isObject(d.zstd) ? d.zstd : undefined
  return custom === undefined ? DEFAULT_ZSTD : { ...DEFAULT_ZSTD, ...custom }
}

/**
 * 现场复核 node:zlib zstd 能力（每个关键 API 做一次极小 roundtrip；不可用 ⇒ blocked，绝不写坏日志）。
 * @returns {{ok:boolean, code?:string, message?:string, nodeVersion:string, compress:Function, decompress:Function, checksumParam:number|undefined, checksumOk:boolean, evidence:object}}
 */
export function probeZstdCapability(deps = {}) {
  const z = zstdOf(deps)
  const evidence = {
    nodeVersion: (() => { try { return process.version } catch { return 'unknown' } })(),
    zstdCompressSync: typeof z.zstdCompressSync,
    zstdDecompressSync: typeof z.zstdDecompressSync,
    checksumParam: z.checksumParam,
  }
  if (typeof z.zstdCompressSync !== 'function' || typeof z.zstdDecompressSync !== 'function') {
    return { ok: false, code: 'catalog-retire/zstd-unavailable', message: 'node:zlib 缺少 zstdCompressSync/zstdDecompressSync（⛔ 不写坏日志）', evidence }
  }
  try {
    const plain = Buffer.from('{"type":"capability-probe"}\n')
    const options = z.checksumParam === undefined ? undefined : { params: { [z.checksumParam]: 1 } }
    const frame = z.zstdCompressSync(plain, options)
    const back = z.zstdDecompressSync(frame)
    const magicOk = frame.length >= 4 && frame.readUInt32LE(0) === 0xfd2fb528
    evidence.roundtrip = back.equals(plain)
    evidence.magicOk = magicOk
    evidence.frameBytes = frame.length
    if (back.equals(plain) !== true || magicOk !== true) {
      return { ok: false, code: 'catalog-retire/zstd-broken', message: 'zstd roundtrip 失败（压缩/解压不一致）', evidence }
    }
    return { ok: true, compress: z.zstdCompressSync, decompress: z.zstdDecompressSync, checksumParam: z.checksumParam, evidence }
  } catch (error) {
    return { ok: false, code: 'catalog-retire/zstd-unavailable', message: `zstd 能力复核失败：${errorText(error)}`, evidence }
  }
}

/** sha256（Buffer/utf8 字符串）。 */
export function sha256Of(value) {
  try {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8')
    return createHash('sha256').update(buffer).digest('hex')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// Zstandard 多帧扫描（按 Zstandard 帧格式规范独立实现；只读，不写日志）
// ---------------------------------------------------------------------------

const ZSTD_FRAME_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50

/**
 * 扫描拼接的 Zstandard 帧边界（不解析 block 内容）：
 *   magic(4) + frame-header-descriptor(1) + [window-descriptor] + [dictionary-id] + [frame-content-size]
 *   + blocks(header 3B + payload) + [content-checksum 4B]；skippable 帧 = skip-magic + 4B size + payload。
 * 结构不完整（文件尾撕裂）⇒ `{ok:false, code:'catalog-retire/torn-tail', tornStart}`。
 * @returns {{ok:boolean, frames?:Array<{start:number,end:number,skippable:boolean,singleSegment?:boolean,hasChecksum?:boolean}>, code?:string, tornStart?:number, message?:string}}
 */
export function splitZstdFrames(buffer) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, code: 'catalog-retire/invalid-buffer', message: 'buffer 非 Buffer' }
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: '尾部不足一个 magic' }
    const word = buffer.readUInt32LE(offset)
    if ((word & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (buffer.length - offset < 8) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: 'skippable 帧头不完整' }
      const size = buffer.readUInt32LE(offset + 4)
      if (buffer.length - offset < 8 + size) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: 'skippable 帧 payload 不完整' }
      offset += 8 + size
      frames.push({ start, end: offset, skippable: true })
      continue
    }
    if (word !== ZSTD_FRAME_MAGIC) return { ok: false, code: 'catalog-retire/bad-magic', message: `非法帧 magic @ byte ${offset}` }
    offset += 4
    if (offset >= buffer.length) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: '帧头不完整' }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) return { ok: false, code: 'catalog-retire/bad-frame-header', message: `frame-header 保留位非 0 @ byte ${offset - 1}` }
    const fcsFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const hasChecksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag
    const headerRest = (singleSegment ? 0 : 1) + dictBytes + fcsBytes
    if (buffer.length - offset < headerRest) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: '帧头剩余字节不完整' }
    offset += headerRest
    for (;;) {
      if (buffer.length - offset < 3) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: 'block header 不完整' }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = (blockHeader & 1) !== 0
      const type = (blockHeader >>> 1) & 3
      const size = blockHeader >>> 3
      if (type === 3) return { ok: false, code: 'catalog-retire/bad-frame-header', message: `保留 block type @ byte ${offset - 3}` }
      const payload = type === 1 ? 1 : size
      if (buffer.length - offset < payload) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: 'block payload 不完整' }
      offset += payload
      if (last) break
    }
    if (hasChecksum) {
      if (buffer.length - offset < 4) return { ok: false, code: 'catalog-retire/torn-tail', tornStart: start, message: 'checksum 不完整' }
      offset += 4
    }
    frames.push({ start, end: offset, skippable: false, singleSegment, hasChecksum })
  }
  if (frames.length === 0) return { ok: false, code: 'catalog-retire/empty-log', message: '无任何 zstd 帧' }
  return { ok: true, frames }
}
