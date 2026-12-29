/**
 * Legado 书源 JS 规则的 QuickJS (WASM) 硬沙箱。
 *
 * 与宿主的 window / document / fetch / __TAURI_INTERNALS__ / Node process 完全隔离，
 * 并通过 setMemoryLimit / setMaxStackSize / setInterruptHandler 阻断内存耗尽与死循环攻击。
 *
 * 使用方式：
 *  - 在异步爬虫入口（searchSource / getBookInfo / getToc / getBookTocSmart / getContent）
 *    调用一次 `await warmupLegadoSandbox()` 预热 WASM 模块；
 *  - 预热完成后，`runInLegadoQuickJs()` 完全同步执行，不改变 parser.ts 的同步签名。
 */
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core'
import browserVariant from '@jitl/quickjs-singlefile-browser-release-sync'

/** 单次书源规则脚本内存上限（16 MB） */
const LEGADO_JS_MEMORY_LIMIT = 16 * 1024 * 1024
/** 单次书源规则脚本调用栈上限（512 KB） */
const LEGADO_JS_MAX_STACK_SIZE = 512 * 1024
/** 单次书源规则脚本最大执行时间（毫秒） */
const LEGADO_JS_TIMEOUT_MS = 150

let cachedModule: QuickJSWASMModule | null = null
let warmupPromise: Promise<QuickJSWASMModule> | null = null

/** 预热 QuickJS WASM 引擎（幂等；已加载后直接返回） */
export async function warmupLegadoSandbox(): Promise<void> {
  if (cachedModule) return
  if (!warmupPromise) {
    warmupPromise = newQuickJSWASMModuleFromVariant(
      browserVariant as Parameters<typeof newQuickJSWASMModuleFromVariant>[0],
    )
      .then(mod => {
        cachedModule = mod
        return mod
      })
      .catch(err => {
        warmupPromise = null
        throw err
      })
  }
  await warmupPromise
}

/** 沙箱 WASM 是否已预热就绪 */
export function isLegadoSandboxReady(): boolean {
  return cachedModule !== null
}

export interface LegadoJavaBridge {
  timeFormat: (ts: unknown, pattern?: string) => string
  getString: (v: unknown) => string
  put: (k: string, v: unknown) => unknown
  get: (k: string) => string
  base64Decode: (s: string) => string
  base64Encode: (s: string) => string
  encodeURI: (s: string) => string
}

export interface LegadoJsSandboxContext {
  result: unknown
  baseUrl: string
  bookSource?: unknown
  book?: Record<string, unknown>
  java: LegadoJavaBridge
  timeoutMs?: number
}

/**
 * 将宿主值安全转换为可传入 QuickJS 的纯 JSON 数据（剥离 DOM 节点、函数与循环引用）。
 */
function toSerializableValue(val: unknown): unknown {
  if (val == null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val
  }
  // DOM Element（如 linkedom / 浏览器 Element）：转为 outerHTML 供规则读取，不暴露 DOM 实例
  if (typeof val === 'object' && typeof (val as { outerHTML?: unknown }).outerHTML === 'string') {
    return (val as { outerHTML: string }).outerHTML
  }
  try {
    return JSON.parse(JSON.stringify(val))
  } catch {
    return String(val)
  }
}

/** 将纯值转为 QuickJS 句柄 */
function toQuickJsHandle(vm: QuickJSContext, value: unknown): QuickJSHandle {
  const safe = toSerializableValue(value)
  if (safe === undefined) return vm.undefined
  if (safe === null) return vm.null
  if (typeof safe === 'string') return vm.newString(safe)
  if (typeof safe === 'number') return vm.newNumber(safe)
  if (typeof safe === 'boolean') return safe ? vm.true : vm.false

  const json = JSON.stringify(safe)
  const parsed = vm.evalCode(`(${json})`, '<legado-arg>')
  if (parsed.error) {
    parsed.error.dispose()
    return vm.undefined
  }
  return parsed.value
}

/**
 * 在隔离的 QuickJS WASM 沙箱中同步执行 Legado JS 规则体。
 * 若执行超时、超内存或抛错，直接抛出异常交由上层 runJsRule 捕获并回退原始 result。
 */
export function runInLegadoQuickJs(body: string, ctx: LegadoJsSandboxContext): unknown {
  if (!cachedModule) {
    throw new Error('QuickJS 书源沙箱尚未预热（请先调用 warmupLegadoSandbox）')
  }

  const runtime = cachedModule.newRuntime()
  runtime.setMemoryLimit(LEGADO_JS_MEMORY_LIMIT)
  runtime.setMaxStackSize(LEGADO_JS_MAX_STACK_SIZE)

  const deadline = Date.now() + (ctx.timeoutMs ?? LEGADO_JS_TIMEOUT_MS)
  let interrupted = false
  runtime.setInterruptHandler(() => {
    if (Date.now() <= deadline) return false
    interrupted = true
    return true
  })

  const vm = runtime.newContext()
  const ownedHandles: QuickJSHandle[] = []
  const track = <T extends QuickJSHandle>(h: T): T => {
    ownedHandles.push(h)
    return h
  }

  try {
    // 注入基础上下文变量
    vm.setProp(vm.global, '__lr_result', track(toQuickJsHandle(vm, ctx.result)))
    vm.setProp(vm.global, '__lr_baseUrl', track(vm.newString(ctx.baseUrl ?? '')))
    vm.setProp(vm.global, '__lr_bookSource', track(toQuickJsHandle(vm, ctx.bookSource)))
    vm.setProp(vm.global, '__lr_book', track(toQuickJsHandle(vm, ctx.book ?? { bookUrl: ctx.baseUrl ?? '' })))

    // 注入受限 java 桥
    const javaObj = track(vm.newObject())
    const bindJavaFn = (name: string, impl: (...args: unknown[]) => unknown) => {
      const fn = track(vm.newFunction(name, (...argHandles) => {
        const jsArgs = argHandles.map(h => vm.dump(h))
        const out = impl(...jsArgs)
        return toQuickJsHandle(vm, out)
      }))
      vm.setProp(javaObj, name, fn)
    }

    bindJavaFn('timeFormat', (ts, pattern) =>
      ctx.java.timeFormat(ts, pattern != null ? String(pattern) : undefined),
    )
    bindJavaFn('getString', v => ctx.java.getString(v))
    bindJavaFn('put', (k, v) => ctx.java.put(String(k ?? ''), v))
    bindJavaFn('get', k => ctx.java.get(String(k ?? '')))
    bindJavaFn('base64Decode', s => ctx.java.base64Decode(String(s ?? '')))
    bindJavaFn('base64Encode', s => ctx.java.base64Encode(String(s ?? '')))
    bindJavaFn('encodeURI', s => ctx.java.encodeURI(String(s ?? '')))
    bindJavaFn('importPackage', () => undefined)

    vm.setProp(vm.global, '__lr_java', javaObj)

    const wrapped = `(function(result, java, baseUrl, bookSource, book) {\n"use strict";\n${body}\n})(__lr_result, __lr_java, __lr_baseUrl, __lr_bookSource, __lr_book)`
    const evalRes = vm.evalCode(wrapped, '<legado-rule>')
    if (evalRes.error) {
      const errDetail = vm.dump(evalRes.error)
      evalRes.error.dispose()
      if (interrupted) {
        throw new Error(`书源 JS 规则执行超时（>${ctx.timeoutMs ?? LEGADO_JS_TIMEOUT_MS}ms）`)
      }
      throw new Error(typeof errDetail === 'string' ? errDetail : JSON.stringify(errDetail))
    }

    try {
      return vm.dump(evalRes.value)
    } finally {
      evalRes.value.dispose()
    }
  } finally {
    for (let i = ownedHandles.length - 1; i >= 0; i--) {
      ownedHandles[i].dispose()
    }
    vm.dispose()
    runtime.dispose()
  }
}
