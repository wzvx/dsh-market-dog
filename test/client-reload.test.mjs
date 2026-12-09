// 面板铁律 §1/§5 的回归：宿主在插件关→开时会在同一个全局作用域重复 eval
// 这份 bundle。顶层任何词法声明都会在第二次 eval 直接 SyntaxError，面板消失
// 且没有任何提示；重复注册则是预期的，外壳必须吞掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(join(ROOT, 'client.js'), 'utf8');

function realm() {
  const registered = []
  const context = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          if (registered.some((item) => item.id === spec.id)) {
            throw new Error('duplicate factory registration for ' + spec.id)
          }
          registered.push(spec)
        },
      },
    },
    document: { baseURI: 'http://127.0.0.1/' },
    console,
    Error,
    TypeError,
    JSON,
    Math,
    Number,
    String,
    Object,
    Array,
    Boolean,
    RegExp,
    Symbol,
    Promise,
    Set,
    Map,
    WeakMap,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: () => Promise.reject(new Error('no network in tests')),
    URL,
    TextEncoder,
    AbortController,
  };
  context.globalThis = context
  return { context: vm.createContext(context), registered }
}

test('同一 realm 里 eval 两遍不炸（顶层零词法声明）', () => {
  const { context, registered } = realm()
  vm.runInContext(SOURCE, context, { filename: 'client.js' })
  assert.equal(registered.length, 1)
  // 第二次 eval：外壳必须吞掉重复注册，抛出 SyntaxError 就是面板消失事故。
  vm.runInContext(SOURCE, context, { filename: 'client.js' })
  assert.equal(registered.length, 1)
})

test('外壳只吞重复注册，其它错误照抛', () => {
  const { context } = realm()
  vm.runInContext(SOURCE, context, { filename: 'client.js' })
  context.window.__ModuleLoader__.load = () => { throw new Error('boom') }
  assert.throws(() => { vm.runInContext(SOURCE, context, { filename: 'client.js' }) }, /boom/u)
})

test('factory 注册的是侧栏槽位与主面板，名字不能写成面板 id', () => {
  const { context, registered } = realm()
  vm.runInContext(SOURCE, context, { filename: 'client.js' })
  const spec = registered[0]
  assert.equal(spec.id, 'dsh-market-dog')
  assert.equal(typeof spec.factory, 'function')
  const calls = []
  const slots = {
    inject: (name, fn) => { calls.push(name); fn() },
    register: (definition, component) => { calls.push([definition.name, definition.id ?? definition.key]); return () => {} },
  }
  const ctx = {
    slots,
    effect: (fn) => { fn() },
    service: () => () => {},
    locale: {
      register: () => {},
      bind: () => (key) => String(key),
      subscribe: () => () => {},
      getLocale: () => 'zh-CN',
    },
    get: () => undefined,
  }
  const require = (id) => {
    if (id === 'react') {
      const react = {
        createElement: () => null,
        useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
        useRef: (value) => ({ current: value }),
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useEffect: () => {},
        useSyncExternalStore: (subscribe, snapshot) => (typeof snapshot === 'function' ? snapshot() : snapshot),
      }
      return react
    }
    if (id === '@deepseek-ai/dsh-client-ui-sidebar') return { useSlot: () => () => {} }
    if (id === '@deepseek-ai/dsh-client-locale') return { createLocaleSource: () => ({ subscribe: () => () => {}, getSnapshot: () => 'zh-CN' }), registerDictionary: () => {} }
    return {}
  }
  const result = spec.factory(require)
  const mount = typeof result === 'function' ? result : result.apply ?? result.mount
  if (typeof mount === 'function') {
    mount(ctx)
    assert.ok(calls.includes('sidebar.panellist'), '侧栏槽位名必须是 slot 键')
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'main'), '主面板必须注册在 main 槽位')
  }
})
