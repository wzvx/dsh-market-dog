// 有界按需 manifest 索引（0.6.0）：只缓存事实、失败只进内存、并发与批量都有上限。
// 全部依赖注入，不联网、不碰真实磁盘。
import test from 'node:test';
import assert from 'node:assert/strict';

import { COMPAT_BATCH_LIMIT, ManifestIndex } from '../lib/compat-store.js';

const REGISTRY = 'https://registry.npmjs.org';
const MANIFEST = { name: 'dsh-a', version: '1.2.3', engines: { dsh: '>=0.2.0' } };

function harness(options = {}) {
  const state = { writes: [], writeCalls: 0, fetches: [], inFlight: 0, peak: 0 };
  const clock = { now: 1_000 };
  const store = new Map(Object.entries(options.seed || {}));
  const index = new ManifestIndex({
    cacheFile: '/tmp/compat.json',
    readFile: async () => (options.rawCache === undefined ? (store.size ? JSON.stringify({ format: 1, entries: Object.fromEntries(store) }) : null) : options.rawCache),
    writeFile: async (path, text) => { state.writes.push(text); state.writeCalls += 1 },
    fetcher: async (url) => {
      state.fetches.push(url);
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      await new Promise((resolve) => { setTimeout(resolve, 1) });
      state.inFlight -= 1;
      if (options.fail) throw new Error('ECONNRESET');
      const body = options.manifest ?? MANIFEST;
      return { ok: true, status: 200, json: async () => body };
    },
    now: () => clock.now,
    ttlMs: options.ttlMs ?? 86_400_000,
    concurrency: options.concurrency ?? 8,
    maxEntries: options.maxEntries ?? 1000,
    timer: (fn) => { fn(); return 0 },
  });
  return { index, state, clock, store };
}

function item(name = 'dsh-a', version = '1.2.3') {
  return { name, package: name, version };
}

test('TTL 内命中缓存就不再发请求', async () => {
  const seed = {};
  const key = 'https://registry.npmjs.org\u0000dsh-a\u00001.2.3';
  seed[key] = { checkedAt: 1_000, facts: { version: '1.2.3', enginesDsh: '>=0.2.0', peerDependencies: {}, dependencies: {} } };
  const { index, state } = harness({ seed: Object.fromEntries(Object.entries(seed)) });
  const result = await index.lookup([item()], { registry: REGISTRY });
  assert.deepEqual(result.get('dsh-a').facts.enginesDsh, '>=0.2.0');
  assert.equal(state.fetches.length, 0);
});

test('目录版本变了必然重取', async () => {
  const { index, state } = harness();
  await index.lookup([item('dsh-a', '1.2.3')], { registry: REGISTRY });
  await index.lookup([item('dsh-a', '1.2.4')], { registry: REGISTRY });
  assert.equal(state.fetches.length, 2);
});

test('只缓存事实：落盘 JSON 里没有结论字段', async () => {
  const { index, state } = harness();
  await index.lookup([item()], { registry: REGISTRY });
  await index.flush();
  assert.equal(state.writeCalls, 1);
  const text = state.writes[0];
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, 1);
  const entry = Object.values(parsed.entries)[0];
  assert.deepEqual(Object.keys(entry).sort(), ['checkedAt', 'facts']);
  assert.deepEqual(Object.keys(entry.facts).sort(), ['dependencies', 'enginesDsh', 'peerDependencies', 'version']);
  for (const banned of ['status', 'verdict', 'hostVersion', 'requirement']) {
    assert.ok(!text.includes(banned), '结论依赖宿主版本，绝不能进缓存：' + banned);
  }
});

test('失败不写盘，5 分钟内同一键不再重试', async () => {
  const { index, state, clock } = harness({ fail: true });
  const first = await index.lookup([item()], { registry: REGISTRY });
  assert.equal(first.get('dsh-a').facts, null);
  assert.ok(first.get('dsh-a').retryAfterMs > 0);
  await index.flush();
  assert.equal(state.writeCalls, 0, '失败记录不落盘，否则镜像抖动会固化成一天的假未知');
  const second = await index.lookup([item()], { registry: REGISTRY });
  assert.equal(state.fetches.length, 1);
  assert.ok(second.get('dsh-a').retryAfterMs > 0);
  clock.now += 5 * 60_000 + 1;
  await index.lookup([item()], { registry: REGISTRY });
  assert.equal(state.fetches.length, 2);
});

test('连续失败触发整体熔断，30 秒后自动恢复', async () => {
  const { index, state, clock } = harness({ fail: true, concurrency: 4 });
  const items = ['a', 'b', 'c', 'd'].map((name) => item('dsh-' + name));
  await index.lookup(items, { registry: REGISTRY });
  assert.equal(state.fetches.length, 4);
  await index.lookup(items, { registry: REGISTRY });
  assert.equal(state.fetches.length, 4, '熔断期内不再打网络');
  clock.now += 31_000;
  await index.lookup(items, { registry: REGISTRY });
  assert.equal(state.fetches.length, 8);
});

test('并发上限被尊重', async () => {
  const { index, state } = harness({ concurrency: 3 });
  const items = [];
  for (let i = 0; i < 10; i += 1) items.push(item('pkg-' + i));
  await index.lookup(items, { registry: REGISTRY });
  assert.ok(state.peak <= 3, '峰值并发 ' + state.peak);
  assert.equal(state.fetches.length, 10);
});

test('缓存超过上限时按最旧 checkedAt 裁剪', async () => {
  const seed = {};
  const mk = (name, checkedAt) => { seed['r\u0000' + name + '\u00001.0.0'] = { checkedAt, facts: { version: '1.0.0', enginesDsh: null, peerDependencies: {}, dependencies: {} } } };
  mk('old', 1);
  mk('mid', 2);
  const { index } = harness({ seed, maxEntries: 2 });
  await index.lookup([item('new', '1.0.0')], { registry: REGISTRY });
  await index.flush();
  const written = JSON.parse(index.cachedText()).entries;
  assert.equal(Object.keys(written).length, 2);
  assert.ok(!Object.keys(written).some((key) => key.includes('old')), '最旧的一条应被裁掉');
  assert.ok(Object.keys(written).some((key) => key.includes('mid')), '次旧的保留');
  assert.ok(Object.keys(written).some((key) => key.includes('new')), '刚取到的保留');
});

test('缓存文件损坏或格式版本不符时视为空，不抛', async () => {
  const broken = harness({ rawCache: '{not json' });
  const result = await broken.index.lookup([item()], { registry: REGISTRY });
  assert.equal(result.get('dsh-a').facts.enginesDsh, '>=0.2.0');
  const old = harness({ rawCache: JSON.stringify({ format: 0, entries: { x: { checkedAt: 1, facts: { version: '9.9.9', enginesDsh: '>=9' } } } }) });
  const verdict = await old.index.lookup([item()], { registry: REGISTRY });
  assert.equal(verdict.get('dsh-a').facts.version, '1.2.3', '旧格式必须整份丢弃，不能读到 9.9.9');
});

test('record:false 只查不写，也不记失败', async () => {
  const { index, state } = harness({ fail: true });
  await index.lookup([item()], { registry: REGISTRY, record: false });
  await index.flush();
  assert.equal(state.writeCalls, 0);
  await index.lookup([item()], { registry: REGISTRY, record: false });
  assert.equal(state.fetches.length, 2, '预检学到的东西不该影响诊断面板');
});

test('scoped 包名与版本都走 URL 编码；部分号退回 latest', async () => {
  const { index, state } = harness();
  await index.lookup([{ name: 'scoped', package: '@a/b', version: '1.2' }], { registry: REGISTRY });
  assert.equal(state.fetches[0], REGISTRY + '/%40a%2Fb/latest');
  await index.lookup([{ name: 'exact', package: '@a/c', version: '1.2.3-rc.1' }], { registry: REGISTRY });
  assert.equal(state.fetches[1], REGISTRY + '/%40a%2Fc/1.2.3-rc.1');
});

test('批量上限是硬约束：超出直接抛，交给路由变成 400', async () => {
  const { index } = harness();
  const items = [];
  for (let i = 0; i <= COMPAT_BATCH_LIMIT; i += 1) items.push(item('p' + i));
  await assert.rejects(() => index.lookup(items, { registry: REGISTRY }));
});

test('dispose 会冲刷待写入的缓存', async () => {
  const { index, state } = harness();
  await index.lookup([item()], { registry: REGISTRY });
  await index.dispose();
  assert.equal(state.writeCalls, 1);
});
