// 0.7.1 回归：结果行显示「已安装」的包再点一次安装，不得再触发 installBundle
// （宿主对重复安装的回答是把整段 pnpm 日志塞进 error.diagnostic，面板结果行会被糊满）。
// 用桩 ctx + 本地目录服务直接调注册的 handler，不碰真实 ~/.dsh，也不出网。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const CATALOG = {
  updated: '2026-12-13',
  count: 2,
  categories: {},
  plugins: [
    {
      name: 'installed-plugin',
      owner: 'o',
      npm: 'pkg-installed',
      install: 'dsh plugin add pkg-installed',
      url: 'https://github.com/o/installed-plugin',
      description: { en: 'a', zh: '甲' },
    },
    {
      name: 'fresh-plugin',
      owner: 'o',
      npm: 'pkg-fresh',
      install: 'dsh plugin add pkg-fresh',
      url: 'https://github.com/o/fresh-plugin',
      description: { en: 'b', zh: '乙' },
    },
  ],
}

function serve(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: 'http://127.0.0.1:' + String(server.address().port) }))
  })
}

async function mount(manager) {
  const catalog = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(CATALOG))
  })
  const handlers = []
  const cleanups = []
  const dir = mkdtempSync(join(tmpdir(), 'market-dog-install-'))
  const ctx = {
    get: (key) => (key === 'pluginManager' ? manager : undefined),
    webServer: { register: (spec) => { handlers.push(spec); return () => {} } },
    // cordis 的 effect 在激活时就执行，桩必须照做，否则路由不会注册。
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: undefined,
  }
  try {
    apply(ctx, {
      catalogUrl: catalog.base + '/plugins.json',
      cacheFile: join(dir, 'catalog.json'),
      compatFile: join(dir, 'compat.json'),
      compat: false,
    })
  } catch (error) {
    await new Promise((done) => catalog.server.close(done))
    throw error
  }
  const route = handlers.find((item) => item.path === '/market-dog/api')
  if (route === undefined) {
    await new Promise((done) => catalog.server.close(done))
    throw new Error('webServer route was not registered')
  }
  const call = async (action, payload) => {
    const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]
    const req = {
      method: 'POST',
      url: '/market-dog/api/' + action,
      headers: {
        host: '127.0.0.1:63272',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () {
        for (const chunk of chunks) yield chunk
      },
    }
    let status = 0
    let text = ''
    const res = {
      writeHead: (code) => { status = code },
      end: (value) => { text = typeof value === 'string' ? value : '' },
    }
    await route.handler(req, res)
    return { status, body: text === '' ? null : JSON.parse(text) }
  }
  const close = async () => {
    for (const cleanup of cleanups) await cleanup()
    await new Promise((done) => catalog.server.close(done))
  }
  return { call, close }
}

function manager({ installed = [], onInstall } = {}) {
  return {
    listBundles: async () => installed.map((name) => ({ name, installed: true })),
    installBundle: async (spec) => {
      if (onInstall !== undefined) onInstall(spec)
      return { changed: true, application: 'enabled', bundle: spec, version: '1.0.0', pendingBuilds: [], warnings: [], error: null }
    },
  }
}

test('已安装的包再点一次安装：不调用 installBundle，直接回 noop', async () => {
  const specs = []
  const panel = await mount(manager({ installed: ['installed-plugin'], onInstall: (spec) => specs.push(spec) }))
  try {
    const response = await panel.call('install', { name: 'installed-plugin' })
    assert.equal(response.status, 200)
    assert.equal(response.body.ok, true)
    assert.equal(response.body.result.application, 'noop')
    assert.equal(response.body.result.changed, false)
    assert.deepEqual(specs, [], '已安装的包不得再次触发 installBundle')
  } finally {
    await panel.close()
  }
})

test('bundle 名与目录名不同也能认出来（按 npm 名匹配）', async () => {
  const specs = []
  const panel = await mount(manager({ installed: ['pkg-installed'], onInstall: (spec) => specs.push(spec) }))
  try {
    const response = await panel.call('install', { name: 'installed-plugin' })
    assert.equal(response.body.result.application, 'noop')
    assert.deepEqual(specs, [])
  } finally {
    await panel.close()
  }
})

test('没装过的包照常走 installBundle，spec 从条目推导', async () => {
  const specs = []
  const panel = await mount(manager({ installed: ['pkg-installed'], onInstall: (spec) => specs.push(spec) }))
  try {
    const response = await panel.call('install', { name: 'fresh-plugin' })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.changed, true)
    assert.deepEqual(specs, ['pkg-fresh'])
  } finally {
    await panel.close()
  }
})

test('listBundles 读失败时退回安装，不把安装卡死', async () => {
  const specs = []
  const panel = await mount({
    listBundles: async () => { throw new Error('boom') },
    installBundle: async (spec) => {
      specs.push(spec)
      return { changed: true, application: 'enabled', bundle: spec, version: '1.0.0' }
    },
  })
  try {
    const response = await panel.call('install', { name: 'fresh-plugin' })
    assert.equal(response.status, 200)
    assert.deepEqual(specs, ['pkg-fresh'])
  } finally {
    await panel.close()
  }
})
