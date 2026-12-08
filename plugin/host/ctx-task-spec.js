// 来源：[AI生成]
// ctxtask-spec：从「任务本体」提炼 item ctx 正文输入（`taskSpec`）。
//
// 来源文档：docs/授权范围-2026-12-02-ctx正文落盘.md（K2/K3/K4）
// 口径（用户原话「正文应该直接裁出来存着，不是现在注入时现场拼接」）：
//   - 正文来源＝**任务本体**：`state.scopes[].items[]`（主源：title/state/contextRefs/deps/evidence）
//     + 映射 leaf（补充：desc/files/exports/status）；
//     **验收/边界**＝`scope.sourcePath` 授权文档里该 item 的段落原文（2026-12-03 R1：解析器由调用方注入，
//     本文件仍为纯函数；解析不到 ⇒ 留空 + 指针，⛔ 猜、⛔ 编造）；
//   - 映射 rounds **只做附录**，⛔ 决定正文是否存在；
//   - 纯函数、确定性（同输入同字节）、永不抛。
//
// 实读结论（2026-12-02，11 个非归档 scope × 44 item）：
//   item.title 与 leaf.desc **39/44 完全相同**，5 处不同（其中 4 处 desc 恰好 200 字符 = 被
//   `assignContextTask` 截断）⇒ **title 作主源，desc 仅当 title 为空时兜底**，两者都截断时标注。

/** 截断阈值（与 `assignContextTask` 的 desc 上限一致；命中即标注「可能被截断」）。 */
export const TASK_SPEC_TRUNCATE_HINT_CHARS = 200

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = (value) => (Array.isArray(value) ? value : [])
const textOf = (value) => (typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value)))

/** 单行归一（去首尾空白、压掉换行；⛔ 破坏 md 结构）。 */
const lineOf = (value) => textOf(value).replace(/\s*\r?\n\s*/g, ' ').trim()

/**
 * 从 scope item + 映射 leaf 提炼 task-spec 正文输入。
 *
 * @param {{item:object, leaf?:object, scope?:object,
 *          parseSourceItemSections?:(arg:{sourcePath:string, itemKey:string}) => object}} input
 *   第 4 项＝来源文档解析器（**由调用方注入**：`context-export.js#parseScopeSourceItemSectionsFromFileOf`）——
 *   ⇒ 本函数不碰文件系统（纯函数、可离线测试）；缺省 ⇒ 不解析（验收/边界留空 + 指针，与旧行为一致）。
 * @returns {{title:string, desc:string, acceptance:string, boundaries:string, delivery:string,
 *            verbatim:string[], pointers:string[], status:string}} 可直接喂 `renderContextTaskMarkdown({taskSpec})`
 */
export function taskSpecOfItem(input = {}) {
  const i = isObject(input) ? input : {}
  const item = isObject(i.item) ? i.item : {}
  const leaf = isObject(i.leaf) ? i.leaf : {}
  const scope = isObject(i.scope) ? i.scope : {}

  const itemTitle = lineOf(item.title)
  const leafDesc = lineOf(leaf.desc)
  // 主源＝item.title（实测更长更完整）；title 为空才用 desc 兜底。
  let title = itemTitle !== '' ? itemTitle : leafDesc
  let desc = ''
  if (itemTitle !== '' && leafDesc !== '' && leafDesc !== itemTitle) {
    // 两者不同 ⇒ desc 作补充描述（去重：title 已含 desc 时不再重复）
    desc = itemTitle.includes(leafDesc) || leafDesc.includes(itemTitle) ? '' : leafDesc
  } else if (itemTitle === '' && leafDesc !== '') {
    title = leafDesc
  }
  // 截断提示：命中 200 字符上限 ⇒ 明确标注（⛔ 让人以为是完整正文）。
  const truncated = [title, desc].some((row) => row.length >= TASK_SPEC_TRUNCATE_HINT_CHARS)
  if (truncated) {
    const mark = `（原文命中 ${TASK_SPEC_TRUNCATE_HINT_CHARS} 字符上限，可能被截断；完整任务请读授权文档/任务卡）`
    title = title === '' ? '' : `${title}${mark}`
  }

  // 正文里**不给验收/边界自造内容**（⛔ 猜）：只给「到哪读」的指针。
  const pointers = []
  const pushPointer = (row) => {
    const value = lineOf(row)
    if (value !== '' && !pointers.includes(value)) pointers.push(value)
  }
  for (const ref of asArray(item.contextRefs)) pushPointer(ref)
  for (const file of asArray(leaf.files)) pushPointer(isObject(file) ? file.path : file)
  for (const exp of asArray(leaf.exports)) pushPointer(isObject(exp) ? exp.path : exp)
  const sourcePath = lineOf(scope.sourcePath)
  if (sourcePath !== '') pushPointer(`授权文档：${sourcePath}（本 item＝${lineOf(item.key)}）`)
  const evidence = asArray(item.evidence).map((row) => lineOf(row)).filter((row) => row !== '')
  for (const row of evidence) pushPointer(row)
  const sourceEvidence = lineOf(item.sourceEvidence)
  if (sourceEvidence !== '') pushPointer(`证据：${sourceEvidence}`)

  // 2026-12-03 R1：来源文档 segment 原文（`parse` 由调用方注入 ⇒ 本函数仍是纯函数、⛔ 文件 IO）。
  //  - 有原文 ⇒ 原样进 `verbatim`（逐字保留，含 md 表格/列表）；**⛔ 编造**：解析不到就留空 + 只留指针；
  //  - 解析器抛错/返回非法 ⇒ 当未解析（fail-soft；⛔ 阻断 ctx 生成）。
  let acceptance = ''
  let boundaries = ''
  const verbatim = []
  const sourceSegments = []
  const parse = typeof i.parseSourceItemSections === 'function' ? i.parseSourceItemSections : null
  if (parse !== null && sourcePath !== '' && lineOf(item.key) !== '') {
    let parsed = null
    try {
      const scopeKeys = asArray(scope.items).map((row) => lineOf(isObject(row) ? row.key : row)).filter((row) => row !== '')
      parsed = parse({ sourcePath, itemKey: lineOf(item.key), itemKeys: scopeKeys })
    } catch { parsed = null }
    if (isObject(parsed) && parsed.ok === true) {
      const acceptanceText = textOf(parsed.acceptance).replace(/\r\n/g, '\n')
      const boundaryText = textOf(parsed.boundaries).replace(/\r\n/g, '\n')
      if (acceptanceText.trim() !== '') {
        acceptance = lineOf(acceptanceText)
        verbatim.push(acceptanceText.replace(/\s+$/, ''))
        sourceSegments.push(`验收=${textOf(parsed.acceptanceSource) || 'section'}`)
      }
      if (boundaryText.trim() !== '') {
        boundaries = lineOf(boundaryText)
        verbatim.push(boundaryText.replace(/\s+$/, ''))
        sourceSegments.push(`边界=${textOf(parsed.boundariesSection) || 'section'}`)
      }
    }
    // 记录「解析了什么」供回填审计（⛔ 进正文：正文只放原文+指针）。
    pushPointer(`来源解析：${sourceSegments.length > 0 ? sourceSegments.join('；') : (isObject(parsed) ? (textOf(parsed.code) || 'none') : 'parse-threw')}`)
  }

  const stateText = lineOf(item.state)
  const statusText = lineOf(leaf.status)
  const status = [stateText !== '' ? `state=${stateText}` : '', statusText !== '' && statusText !== stateText ? `映射=${statusText}` : ''].filter((row) => row !== '').join('；')

  return {
    title,
    desc,
    // 验收/边界：state 与映射表**都没有**结构化字段（实测活跃 scope 无一带 acceptance）⇒ 唯一来源＝
    // `scope.sourcePath` 授权文档原文（秘书 Q1 裁定：解析不到的留空 + 指针，⛔ 编造）。
    acceptance,
    boundaries,
    delivery: '',
    verbatim,
    pointers,
    status,
  }
}

/**
 * 批量：按 scope 的 **item 声明序** 产出 `{[`<scopeId>/<itemKey>`]: taskSpec}`（K2/K4 回填用）。
 * @param {{workspace?:string, scope:object, mapping?:object}} input
 * @returns {Record<string, object>} 顺序＝`scope.items[]` 顺序（K3 聚合依赖该顺序）
 */
export function taskSpecsOfScope(input = {}) {
  const i = isObject(input) ? input : {}
  const scope = isObject(i.scope) ? i.scope : {}
  const scopeId = lineOf(scope.id)
  const leaves = (isObject(i.mapping) && isObject(i.mapping.scopes) && isObject(i.mapping.scopes[scopeId]) && isObject(i.mapping.scopes[scopeId].tasks))
    ? i.mapping.scopes[scopeId].tasks
    : {}
  const out = {}
  for (const item of asArray(scope.items)) {
    if (!isObject(item)) continue
    const itemKey = lineOf(item.key)
    if (itemKey === '' || scopeId === '') continue
    const address = `${scopeId}/${itemKey}`
    const leaf = isObject(leaves[address]) ? leaves[address] : (isObject(leaves[itemKey]) ? leaves[itemKey] : {})
    out[address] = taskSpecOfItem({ item, leaf, scope })
  }
  return out
}
