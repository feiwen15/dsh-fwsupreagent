/**
 * preset-compaction.js — W2 spike：preset realm 诊断插件。
 *
 * 只在 preset 作用域里加载（见 cordis.patch.yml 的 preset-superagent-compaction），
 * 用来回答 M5 接入前最关键的问题：在 preset realm 里能不能看到压缩服务（ctx.compaction /
 * tokenMeter）以及 agent 事件，从而判断我们的压缩引擎该"替换后端"还是"做旁观者"。
 *
 * 零 `@deepseek-ai/*` import（宿主 plane 的硬约束）；日志写 _tmp/compaction-spike.log。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * 诊断日志路径：env 覆盖 > 系统临时目录。⛔ 不硬编码项目绝对路径（跨机器/跨工作区可运行；
 * 本模块为调试探针，从不被产品配置加载）。
 */
const SPIKE_LOG = (typeof process.env.DSH_SUPERAGENT_SPIKE_LOG === 'string' && process.env.DSH_SUPERAGENT_SPIKE_LOG !== '')
  ? process.env.DSH_SUPERAGENT_SPIKE_LOG
  : join(tmpdir(), 'dsh-superagent-compaction-spike.log')

function trace(line) {
  try {
    mkdirSync(dirname(SPIKE_LOG), { recursive: true })
    appendFileSync(SPIKE_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* never break composition */
  }
}

function describe(name, ctx) {
  try {
    const value = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    if (value === undefined) return `${name}=undefined`
    let keys = ''
    try {
      keys = Object.keys(value).slice(0, 16).join(',')
    } catch {
      keys = '<unreadable>'
    }
    return `${name}=${typeof value}{${keys}}`
  } catch (error) {
    return `${name}=throw(${String(error).slice(0, 100)})`
  }
}

let eventCount = 0

/**
 * 已 patch 的引擎实例（热启动幂等守卫：重复 apply 不双包；WeakSet 不阻引擎回收）。
 * 本模块当前**不被任何产品配置加载**（R1 实锤），但按 R2 任务口径做成"即使将来被挂载也热安全"。
 */
const patchedEngines = new WeakSet()

export function apply(ctx) {
  trace('preset realm apply')
  for (const name of ['compaction', 'tokenMeter', 'sessions', 'session', 'llm', 'tools', 'systemPrompt', 'agents', 'sessionProjections', 'settings', 'subagents']) {
    trace(`service ${describe(name, ctx)}`)
  }
  try {
    trace(`direct ctx.compaction typeof=${typeof ctx.compaction}`)
  } catch (error) {
    trace(`direct ctx.compaction blocked: ${String(error).slice(0, 100)}`)
  }

  // W2 关键一步：拿到压缩后端实例，看它有哪些方法/配置（决定"替换后端"还是"改 summarize 钩子"）。
  let engine
  try {
    engine = typeof ctx.get === 'function' ? ctx.get('compaction') : undefined
  } catch {
    engine = undefined
  }
  if (engine !== undefined) {
    try {
      const proto = Object.getPrototypeOf(engine)
      trace(`engine proto=${proto === null ? 'null' : Object.getOwnPropertyNames(proto).join(',')}`)
      for (const method of ['compactIfNeeded', 'compactNow', 'compactRegion', 'summarize', 'resolveTargetPolicy', 'config']) {
        const value = engine[method]
        trace(`engine member ${method}: ${typeof value}${typeof value === 'function' ? ` arity=${value.length}` : ''}`)
      }
      trace(`engine config=${JSON.stringify(engine.config ?? null).slice(0, 300)}`)
      // 子类钩子证明：包住 summarize（README 说它是唯一子类钩子），先只记录+委派。
      // R2：热安全化 —— ①守卫：已 patch 过 ⇒ 跳过（不双包）；
      // ②保存 originals，经 ctx.effect 登记还原函数（卸载后 `engine.summarize` 引用恢复 apply 前）；
      // ③无 ctx.effect（非产品 ctx）⇒ 不 patch，避免"patch 后无还原"（热安全优先于探针）。
      const original = engine.summarize
      if (typeof original !== 'function') {
        trace('engine.summarize not a function; skip patch')
      } else if (patchedEngines.has(engine)) {
        trace('engine.summarize already patched; skip duplicate patch (idempotent)')
      } else if (typeof ctx?.effect !== 'function') {
        trace('ctx.effect unavailable; skip engine.summarize patch (hot-safe: no restore path)')
      } else {
        const patchedSummarize = async function patchedSummarize(...args) {
          trace(`summarize called args=${args.length} agent=${args[0]?.agent?.id ?? args[0]?.id ?? '?'}`)
          const started = Date.now()
          try {
            const output = await original.apply(this, args)
            trace(`summarize ok in ${Date.now() - started}ms outputChars=${typeof output === 'string' ? output.length : typeof output}`)
            return output
          } catch (error) {
            trace(`summarize failed: ${String(error).slice(0, 200)}`)
            throw error
          }
        }
        try {
          engine.summarize = patchedSummarize
          if (engine.summarize !== patchedSummarize) throw new Error('summarize not writable')
          patchedEngines.add(engine)
          const restore = () => {
            try {
              if (engine.summarize === patchedSummarize) engine.summarize = original
            } catch { /* 不可写 ⇒ 如实跳过 */ }
            try { patchedEngines.delete(engine) } catch { /* ignore */ }
            trace('restored engine.summarize (hot unload)')
          }
          try {
            ctx.effect(() => () => restore())
            trace('patched engine.summarize (delegate wrapper — W2 hook proof; restore registered)')
          } catch {
            // effect 注册失败 ⇒ 立即还原，绝不留下无法撤销的 patch。
            restore()
            trace('patch engine.summarize rolled back: effect registration failed')
          }
        } catch (error) {
          try { if (patchedEngines.has(engine) && engine.summarize === patchedSummarize) engine.summarize = original } catch { /* ignore */ }
          patchedEngines.delete(engine)
          trace(`patch engine.summarize failed (skip, hot-safe): ${String(error).slice(0, 160)}`)
        }
      }
    } catch (error) {
      trace(`engine introspection failed: ${String(error).slice(0, 160)}`)
    }
  }

  // R2：监听一律经 ctx.effect 显式登记（卸载即解除；ctx.on 的 fiber 自动解除之外
  // 再加一层显式 disposer，热移除/热启动幂等更直白）。无 effect 的调试 ctx 回退裸 ctx.on。
  const subscribe = (event) => {
    if (typeof ctx?.on !== 'function') return undefined
    const off = ctx.on(event, () => {
      if (eventCount < 20) {
        eventCount += 1
        trace(`event ${event} fired`)
      }
    })
    return typeof off === 'function' ? off : undefined
  }
  for (const event of ['agent/pre-step', 'agent/request', 'agent/request-error', 'agent/status', 'turn/start']) {
    try {
      if (typeof ctx?.effect === 'function') ctx.effect(() => subscribe(event))
      else subscribe(event)
      trace(`subscribed ${event}`)
    } catch (error) {
      trace(`subscribe ${event} failed: ${String(error).slice(0, 80)}`)
    }
  }
  trace('preset realm apply end')
}

export const name = 'superagent-preset-compaction'
export const inject = []

export default { name, inject, apply }
