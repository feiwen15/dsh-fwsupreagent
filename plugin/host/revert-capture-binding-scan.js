// 来源：[AI生成]
/**
 * `ChainRowScanner` — 在**不拷贝大段字节**的前提下，把账本 `chains` 对象里的每条链行逐个切出来。
 *
 * 为什么需要它（阻断 B 实测，`_tmp/c4-attempt3/dbg-*.log`）：11.45MB 账本里 `chains` 段 ≈2MB；
 *   一次性 `buf.toString('utf8', start, end)` + `JSON.parse` 在门禁同步路径上会分配 2MB 临时串，
 *   实测出现「21ms 档 / 38ms 档」交替（GC 与外部内存峰值）。
 *   ⇒ 超限时改为：只做**字节级括号匹配**（⛔ 分配整段串），每条链行单独 `toString` + `parse`。
 *
 * 输出与 `JSON.parse(chains)` 的键值一致：`id` 取行内 `"id"` 字段（缺省退化为键名）。
 * 任何形状不认识 ⇒ 迭代器**抛错**（调用方据此回到全量路径，⛔ 静默当无链）。
 */
export class ChainRowScanner {
  /**
   * @param {Buffer} buf 整个账本字节
   * @param {number} start `chains` 对象的 `{` 下标
   * @param {number} end `chains` 对象的配对 `}` 下标
   */
  constructor(buf, start, end) {
    this.buf = buf
    this.start = start
    this.end = end
  }

  /** 跳过空白（含 BOM 之外的 ASCII 空白）。 */
  #skip(i) {
    const buf = this.buf
    while (i < this.end && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i += 1
    return i
  }

  /** 从 `open` 起找配对闭合（字符串内括号/转义跳过；只看 `[start, end]` 内的字节）。 */
  #matchFrom(open, openByte, closeByte) {
    const buf = this.buf
    let depth = 0
    let i = open
    while (i <= this.end) {
      const c = buf[i]
      if (c === openByte) { depth += 1; i += 1; continue }
      if (c === closeByte) {
        depth -= 1
        if (depth === 0) return i
        i += 1
        continue
      }
      if (c === 0x22) { // '"' ⇒ 原生跳转到收尾引号（逐字节 JS 循环太慢，见 matchCloseIndex 同款注释）
        i += 1
        for (;;) {
          const q = buf.indexOf(0x22, i)
          if (q < 0) return -1
          if (buf[q - 1] === 0x5c) { i = q + 1; continue }
          i = q + 1
          break
        }
        continue
      }
      i += 1
    }
    return -1
  }

  /** 迭代每条链行：`{ key, row }`（`row` = 该行 `JSON.parse` 结果）。 */
  *[Symbol.iterator]() {
    const buf = this.buf
    let i = this.#skip(this.start + 1) // 跳过 '{'
    if (i > this.end) return
    if (buf[i] === 0x7d) return // 空对象
    while (i <= this.end) {
      i = this.#skip(i)
      if (buf[i] !== 0x22) throw new Error('chain-row-scanner: expected key string')
      let keyEnd = i + 1
      while (keyEnd <= this.end) {
        if (buf[keyEnd] === 0x5c) { keyEnd += 2; continue }
        if (buf[keyEnd] === 0x22) break
        keyEnd += 1
      }
      if (keyEnd > this.end) throw new Error('chain-row-scanner: unterminated key')
      const key = JSON.parse(buf.toString('utf8', i, keyEnd + 1))
      i = this.#skip(keyEnd + 1)
      if (buf[i] !== 0x3a) throw new Error('chain-row-scanner: expected colon')
      i = this.#skip(i + 1)
      const open = buf[i]
      let valueEnd
      if (open === 0x7b) valueEnd = this.#matchFrom(i, 0x7b, 0x7d)
      else if (open === 0x5b) valueEnd = this.#matchFrom(i, 0x5b, 0x5d)
      else throw new Error('chain-row-scanner: expected object value')
      if (valueEnd < 0) throw new Error('chain-row-scanner: unbalanced value')
      const row = JSON.parse(buf.toString('utf8', i, valueEnd + 1))
      yield { key, row }
      i = this.#skip(valueEnd + 1)
      if (buf[i] === 0x2c) { i += 1; continue } // ','
      if (buf[i] === 0x7d) return // 对象结束
      throw new Error('chain-row-scanner: expected comma or close')
    }
  }
}
