import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import {
  buildScopedPageExpression,
  createPageInputContext,
} from '../extension/background/page-input-context.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import * as pageScriptSources from '../extension/background/page-script-sources.js'
import { getPageContextHelpersSource } from '../extension/background/page-script-sources.js'
import * as extensionGenerated from '../extension/background/page-script-sources.generated.js'
import * as coreGenerated from '../src/core/page-script-sources.generated.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import {
  PAGE_SCRIPT_BUILD_TARGETS,
  PAGE_SCRIPT_SPECS,
  type PageScriptSpec,
} from '../scripts/lib/page-scripts.js'
import {
  collectHelperAccessorCalls,
  collectHelperInjectionSites,
} from './fixtures/page-helper-injection-scan.js'
import { stub } from './test-doubles.js'

const PROJECT_ROOT = path.resolve(import.meta.dir, '..')

/** 访问器模块只定义/转发 helper 源码，不直接拼页面脚本，不计入注入点深度检查。 */
const ACCESSOR_MODULE_FILE = 'extension/background/page-script-sources.ts'

/**
 * helper 源码访问器的注入点白名单：只有这些已验证会把 helper 包进块/函数作用域的装配路径文件
 * 可以调用 getXxxSource()。新增注入点必须显式加入这里并验证作用域，否则测试失败，
 * 防止有人把 helper 裸拼到页面脚本顶层。
 *
 * 白名单与下方的模板深度检查分工互补，两者都不能删：
 * - 白名单管「哪些文件允许注入」——防止新增注入点绕过已审计的装配路径、被悄悄加进随机文件；
 * - 深度检查管「注入点必须被包裹」——防止白名单文件里的包裹丢失（例如 `return ` 改成顶层裸拼）。
 * 只有白名单回答不了「文件还在白名单里但包裹没了」，只有深度检查回答不了「新文件没被审查」。
 */
const HELPER_INJECTION_WHITELIST = new Set([
  'extension/background/frame-context.ts',
  'extension/background/media-dom.ts',
  'extension/background/page-input-context.ts',
  'extension/background/page-input-element.ts',
  'extension/background/page-observe-cancellation.ts',
  'extension/background/page-observe-feed.ts',
  'extension/background/page-observe-find-script.ts',
  'extension/background/page-observe-read-page.ts',
  'extension/background/page-observe-screenshot.ts',
  'extension/background/page-observe-search.ts',
  'extension/background/page-observe-snapshot-script.ts',
  'extension/background/page-observe-wait-condition.ts',
  'extension/background/page-script-sources.ts',
])

/**
 * 旧的实现靠自建 JS 词法扫描器逐文件检查 `${helperSource}` 插值是否在块作用域里。
 * 页面 helper 现在由 scripts/page-script-entries + scripts/lib/page-scripts 的结构化入口清单
 * 统一描述（constant / entry / bindings / accessor），这里改为基于该清单断言：
 * - 生成源码的 bindings 与清单和运行时访问器一一对应（改名时不会静默失效）；
 * - 每个声明式 helper 源码都是顶层 `const { ... }`，裸拼会重复声明，必须包进块/函数体；
 * - 实际装配路径 buildScopedPageExpression / createPageInputContext 确实把它包进块作用域。
 */

/** 在同一个全局作用域里连续求值两次，返回两次的结果。 */
function evaluateTwice(expression: string): unknown[] {
  const context = vm.createContext({})
  return [vm.runInContext(expression, context), vm.runInContext(expression, context)]
}

const generatedModules: Record<PageScriptSpec['target'], Record<string, unknown>> = {
  extension: extensionGenerated as unknown as Record<string, unknown>,
  core: coreGenerated as unknown as Record<string, unknown>,
}

function generatedSource(spec: PageScriptSpec): string {
  const source = generatedModules[spec.target][spec.constant]
  expect(typeof source).toBe('string')
  return source as string
}

/** bindings 里的本地名：`导出名: 本地名` 取冒号后的本地名，否则导出名即本地名。 */
function localBindingNames(spec: PageScriptSpec): string[] {
  return spec.bindings.map((binding) => {
    const [exportName, localName] = binding.split(':').map((part) => part.trim())
    return localName ?? exportName!
  })
}

describe('页面 helper 注入作用域', () => {
  test('同一页面重复求值不会因为顶层 const 重复声明而失败', () => {
    expect(evaluateTwice(buildScopedPageExpression('(() => 1)()'))).toEqual([1, 1])
  })

  test('旧的顶层拼接方式在同一环境里会复现重复声明', () => {
    // 固定测试前提：顶层 const 第二次声明确实会失败，与浏览器全局词法环境一致
    const legacy = `${getPageContextHelpersSource()}\n(() => 1)()`
    const context = vm.createContext({})
    expect(vm.runInContext(legacy, context)).toBe(1)
    expect(() => vm.runInContext(legacy, context)).toThrow()
  })

  test('helper 声明不落到页面全局', () => {
    const context = vm.createContext({})
    vm.runInContext(buildScopedPageExpression('1'), context)
    expect(vm.runInContext('typeof globalThis.collapseWhitespace', context)).toBe('undefined')
    expect(vm.runInContext('typeof collapseWhitespace', context)).toBe('undefined')
  })

  test('helper 对页面表达式可见', () => {
    const expression = buildScopedPageExpression('collapseWhitespace("  a   b ")')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe('a b')
  })

  test('语句列表可以原样包进去，完成值不变', () => {
    const expression = buildScopedPageExpression('const total = 1 + 2; total * 2')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe(6)
  })

  test('尾部多一个分号不会改变完成值', () => {
    const expression = buildScopedPageExpression('(() => 1)();')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe(1)
  })

  test('真实装配路径把表达式包进块作用域', async () => {
    let expression = ''
    const context = createPageInputContext(
      stub<PageInputDependencies>({
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            expression = source
            return { value: null }
          },
        ),
      }),
    )
    await context.evaluateInTabContext(1, '(() => 1)()')
    expect(expression.startsWith('{\n')).toBe(true)
    expect(expression.endsWith('\n}')).toBe(true)
    // helper 必须在用户表达式之前，块才是真的把它包住了
    expect(expression.indexOf(getPageContextHelpersSource())).toBeLessThan(
      expression.indexOf('(() => 1)()'),
    )
  })

  test('结构化入口清单覆盖全部生成常量、运行时访问器与入口文件', () => {
    expect(PAGE_SCRIPT_SPECS.map((spec) => spec.constant).sort()).toEqual(
      [...Object.keys(extensionGenerated), ...Object.keys(coreGenerated)].sort(),
    )
    expect(PAGE_SCRIPT_BUILD_TARGETS.map((target) => target.file)).toEqual([
      'extension/background/page-script-sources.generated.ts',
      'src/core/page-script-sources.generated.ts',
    ])
    const declaredAccessors = PAGE_SCRIPT_SPECS.flatMap((spec) =>
      spec.accessor ? [spec.accessor] : [],
    ).sort()
    const exportedAccessors = Object.keys(pageScriptSources)
      .filter((name) => name.startsWith('get') && name.endsWith('Source'))
      .sort()
    expect(exportedAccessors).toEqual(declaredAccessors)
    // 页面 helper 源码不再以旧 XXX_SOURCE 常量形式从运行时模块导出
    expect(Object.keys(pageScriptSources).filter((name) => name.endsWith('_SOURCE'))).toEqual([])
    for (const spec of PAGE_SCRIPT_SPECS) {
      expect(existsSync(path.join(PROJECT_ROOT, spec.entry))).toBe(true)
      if (spec.declaresBindings) expect(spec.bindings.length).toBeGreaterThan(0)
    }
  })

  test('运行时访问器与结构化清单的生成常量一一对应', () => {
    for (const spec of PAGE_SCRIPT_SPECS) {
      const generated = generatedSource(spec)
      if (!spec.accessor) continue
      const accessor = (pageScriptSources as unknown as Record<string, unknown>)[spec.accessor]
      expect(typeof accessor).toBe('function')
      expect((accessor as () => string)()).toBe(generated)
    }
  })

  test('声明式 helper 生成源码按结构化 bindings 解构自包含 IIFE', () => {
    for (const spec of PAGE_SCRIPT_SPECS.filter((entry) => entry.declaresBindings)) {
      const source = generatedSource(spec)
      expect(source.startsWith(`const { ${spec.bindings.join(', ')} } = (() => {\n`)).toBe(true)
      expect(source.trimEnd().endsWith('})();')).toBe(true)
      expect(source).toContain('__autobrowserPageScriptExports')
    }
  })

  test('结构化 helper 裸拼会重复声明，块包装后可重复求值且 bindings 都是函数', () => {
    for (const spec of PAGE_SCRIPT_SPECS.filter((entry) => entry.declaresBindings)) {
      const source = generatedSource(spec)
      // 顶层直接拼接：第二次求值必须冲突，证明 helper 本身不能脱离块包装
      const topLevel = vm.createContext({})
      vm.runInContext(source, topLevel)
      expect(() => vm.runInContext(source, topLevel)).toThrow()

      // 包进块作用域后同一上下文重复求值安全，且全部 bindings 在块内可用
      const names = localBindingNames(spec)
      const wrapped = `(() => {\n${source}\nreturn { ${names
        .map((name) => `${name}: typeof ${name}`)
        .join(', ')} }\n})()`
      const shared = vm.createContext({})
      const first = vm.runInContext(wrapped, shared) as Record<string, unknown>
      for (const name of names) expect(first[name]).toBe('function')
      expect(vm.runInContext(wrapped, shared)).toEqual(first)
    }
  })

  test('块包装内的字符串、注释与正则花括号不会改变作用域', () => {
    const expression = [
      'const text = "}" + `{`;',
      '// {',
      '/* } */',
      'const pattern = /[{}]/g;',
      'const nested = { value: 1 };',
      'text.length + nested.value',
    ].join('\n')
    const scoped = buildScopedPageExpression(expression)
    expect(evaluateTwice(scoped)).toEqual([3, 3])
  })

  test('helper 源码访问器只在白名单装配路径中被调用且每个访问器至少注入一次', async () => {
    const calls = await collectHelperAccessorCalls(PROJECT_ROOT)
    const outside = calls
      .filter((call) => !HELPER_INJECTION_WHITELIST.has(call.file))
      .map((call) => `${call.file}:${call.line} ${call.accessor}`)
    expect(outside).toEqual([])

    const usedFiles = new Set(calls.map((call) => call.file))
    const staleWhitelist = [...HELPER_INJECTION_WHITELIST].filter((file) => !usedFiles.has(file))
    expect(staleWhitelist).toEqual([])

    const calledAccessors = new Set(
      calls
        .filter((call) => HELPER_INJECTION_WHITELIST.has(call.file))
        .map((call) => call.accessor),
    )
    // feed adapters bundle 也经由 page-script-sources.ts 的包装表达式注入，同样要求被调用；
    // 清单里声明了 accessor 的条目必须至少有一个白名单注入点，否则就是「清单里有、但根本没注入」。
    const missing = PAGE_SCRIPT_SPECS.flatMap((spec) =>
      spec.accessor && !calledAccessors.has(spec.accessor) ? [spec.accessor] : [],
    )
    expect(missing).toEqual([])

    // 防止目录遍历或正则退化时整组断言空转（旧守卫同样要求注入点下限）
    expect(calls.length).toBeGreaterThanOrEqual(20)
  })

  test('helper 源码注入点必须落在模板文本的块作用域内（花括号深度 > 0）', async () => {
    const sites = (await collectHelperInjectionSites(PROJECT_ROOT)).filter(
      (site) => site.file !== ACCESSOR_MODULE_FILE,
    )
    const failures = sites
      .filter((site) => site.depth === null || site.depth <= 0)
      .map(
        (site) =>
          `${site.file}:${site.line} depth=${site.depth === null ? 'no-template' : site.depth} template=${site.templateSnippet}`,
      )
    expect(failures).toEqual([])
    // 当前仓库 22 处真实注入点必须全部被扫描到，防止目录遍历/正则退化造成空转
    expect(sites.length).toBeGreaterThanOrEqual(22)
  })

  /**
   * AGENTS.md 以前手工列举 helper 纯模块，和 PAGE_SCRIPT_SPECS 的入口导入不同步
   * （已漏掉取消、角色名、等待条件与 core 侧 helper）。现在只允许指向
   * `scripts/lib/page-scripts.ts` 的 `PAGE_SCRIPT_SPECS`；从入口源码导入派生模块名，
   * 如果有人把手工清单加回来，这里能逐项指出回流了哪些模块。
   */
  async function helperModuleNamesFromSpecs(): Promise<string[]> {
    const names = new Set<string>()
    for (const spec of PAGE_SCRIPT_SPECS) {
      const source = await readFile(path.join(PROJECT_ROOT, spec.entry), 'utf8')
      for (const match of source.matchAll(
        /from\s+['"]\.\.\/\.\.\/extension\/background\/([^'"]+)\.js['"]/g,
      )) {
        names.add(`${match[1]}.ts`)
      }
    }
    return [...names].sort()
  }

  test('AGENTS.md 的页面 helper 说明只指向 PAGE_SCRIPT_SPECS，不再手工维护模块清单', async () => {
    const agents = await readFile(path.join(PROJECT_ROOT, 'AGENTS.md'), 'utf8')
    const helperLine = agents
      .split('\n')
      .find((line) => line.includes('页面注入 helper 由构建期编译'))
    expect(helperLine).toBeDefined()
    expect(helperLine).toContain('`scripts/lib/page-scripts.ts`')
    expect(helperLine).toContain('`PAGE_SCRIPT_SPECS`')

    const helperModules = await helperModuleNamesFromSpecs()
    expect(helperModules.length).toBeGreaterThanOrEqual(9)
    const handListed = helperModules.filter((name) => helperLine!.includes(name))
    expect(handListed).toEqual([])
  })
})
