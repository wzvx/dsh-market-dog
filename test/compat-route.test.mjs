// compat 路由的离线端到端冒烟（0.6.0）：本地起两个 http 服务（目录 + registry），
// 用桩 ctx 直接调注册的 handler，不碰真实 ~/.dsh，也不出网。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

const HOST = '0.2.2-rc.5';

const CATALOG = {
  updated: '2026-12-09',
  count: 3,
  categories: {},
  plugins: [
    { name: 'ok', owner: 'o', npm: 'pkg-ok', version: '1.0.0', url: 'https://github.com/o/ok', description: { en: 'a', zh: '一' } },
    { name: 'bad', owner: 'o', npm: 'pkg-bad', version: '2.0.0', url: 'https://github.com/o/bad', description: { en: 'b', zh: '二' } },
    { name: 'ghonly', owner: 'o', npm: null, version: '0.1.0', url: 'https://github.com/o/ghonly', description: { en: 'c', zh: '三' } },
  ],
}

const MANIFESTS = {
  '/pkg-ok/1.0.0': { name: 'pkg-ok', version: '1.0.0', engines: { dsh: '>=0.2.0' } },
  '/pkg-bad/2.0.0': { name: 'pkg-bad', version: '2.0.0', engines: { dsh: '>=0.9.0' } },
}

async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  return { server, base: 'http://127.0.0.1:' + String(port) }
}

async function mount(config = {}) {
  const registryHits = []
  const catalog = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(CATALOG))
  })
  const registry = await serve((req, res) => {
    registryHits.push(req.url)
    const manifest = MANIFESTS[req.url]
    if (manifest === undefined) { res.writeHead(404); res.end('{}'); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(manifest))
  })
  const handlers = []
  const cleanups = []
  const dir = mkdtempSync(join(tmpdir(), 'market-dog-compat-'))
  const ctx = {
    get: () => undefined,
    webServer: { register: (spec) => { handlers.push(spec); return () => {} } },
    // cordis 的 effect 在激活时就执行回调，回调返回值是清理函数；桩必须照做，
    // 否则 webServer.register 根本不会被调用。
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: undefined,
  }
  try {
    apply(ctx, {
      catalogUrl: catalog.base + '/plugins.json',
      npmRegistry: registry.base,
      cacheFile: join(dir, 'catalog.json'),
      compatFile: join(dir, 'compat.json'),
      hostVersion: HOST,
      ...config,
    })
  } catch (error) {
    await catalog.server.close()
    await registry.server.close()
    throw error
  }
  const spec = handlers.find((item) => item.path === '/market-dog/api')
  if (spec === undefined) {
    await catalog.server.close()
    await registry.server.close()
    throw new Error('webServer route was not registered')
  }
  const handler = spec.handler
  const call = async (action, payload, options = {}) => {
    const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]
    const req = {
      method: options.method ?? 'POST',
      url: '/market-dog/api/' + action + (options.query ?? ''),
      headers: {
        host: '127.0.0.1:63272',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...(options.headers ?? {}),
      },
      socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
      [Symbol.asyncIterator]: async function* () { for (const chunk of chunks) yield chunk },
    }
    let status = 0
    let text = ''
    const res = {
      writeHead: (code) => { status = code },
      end: (value) => { text = typeof value === 'string' ? value : '' },
    }
    await handler(req, res)
    return { status, body: text === '' ? null : JSON.parse(text) }
  }
  const close = async () => {
    for (const cleanup of cleanups) await cleanup()
    await new Promise((resolve) => { catalog.server.close(resolve) })
    await new Promise((resolve) => { registry.server.close(resolve) })
  }
  return { call, close, registryHits }
}

test('compat 路由：兼容 / 不兼容 / 无 npm 包三种结果同时出现', async () => {
  const { call, close, registryHits } = await mount()
  try {
    const response = await call('compat', { names: ['ok', 'bad', 'ghonly', 'missing'] })
    assert.equal(response.status, 200)
    const result = response.body.result
    assert.equal(result.hostVersion, HOST)
    assert.equal(result.verdicts.ok.status, 'compatible')
    assert.equal(result.verdicts.ok.requirement, '>=0.2.0')
    assert.equal(result.verdicts.bad.status, 'incompatible')
    assert.equal(result.verdicts.ghonly.status, 'unknown')
    assert.equal(result.verdicts.ghonly.basis, 'no-npm')
    assert.equal(result.verdicts.missing.status, 'unknown')
    assert.equal(result.verdicts.missing.basis, 'unavailable')
    // 并发抓取，顺序不固定：只断言"恰好打了这两个键"。
    assert.deepEqual([...registryHits].sort(), ['/pkg-bad/2.0.0', '/pkg-ok/1.0.0'])
  } finally {
    await close()
  }
})

test('compat 路由：第二次同一批名字不再打 registry（事实缓存生效）', async () => {
  const { call, close, registryHits } = await mount()
  try {
    await call('compat', { names: ['ok'] })
    const before = registryHits.length
    await call('compat', { names: ['ok'] })
    assert.equal(registryHits.length, before)
  } finally {
    await close()
  }
})

test('compat 路由：非法批量与非法名字都是 400', async () => {
  const { call, close } = await mount()
  try {
    const tooMany = { names: [] }
    for (let i = 0; i < 65; i += 1) tooMany.names.push('p' + String(i))
    const overflow = await call('compat', tooMany)
    assert.equal(overflow.status, 400)
    assert.equal(overflow.body.error.code, 'invalid-input')
    assert.equal((await call('compat', { names: 'ok' })).status, 400)
    assert.equal((await call('compat', { names: [] })).status, 400)
    assert.equal((await call('compat', { names: ['  '] })).status, 400)
  } finally {
    await close()
  }
})

test('compat 路由：compat:false 时完全不查 registry，只回报宿主版本', async () => {
  const { call, close, registryHits } = await mount({ compat: false })
  try {
    const response = await call('compat', { names: ['ok', 'bad'] })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.result.verdicts, {})
    assert.equal(response.body.result.hostVersion, HOST)
    assert.equal(registryHits.length, 0)
  } finally {
    await close()
  }
})

test('路由围栏照旧：非回环 403、GET 405、未知动作 404', async () => {
  const { call, close } = await mount()
  try {
    assert.equal((await call('compat', { names: ['ok'] }, { remoteAddress: '10.0.0.1' })).status, 403)
    assert.equal((await call('compat', { names: ['ok'] }, { method: 'GET' })).status, 405)
    assert.equal((await call('nope', {})).status, 404)
  } finally {
    await close()
  }
})

test('meta 回报宿主版本与来源，面板据此决定筛选组是否可用', async () => {
  const { call, close } = await mount()
  try {
    const response = await call('meta', { refresh: false })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.hostVersion, HOST)
    assert.equal(response.body.result.hostSource, 'config')
    assert.equal(response.body.result.compatAvailable, true)
  } finally {
    await close()
  }
})
