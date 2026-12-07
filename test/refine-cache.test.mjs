// memoizeRefine 单测：TTL / 单飞 / 失败缓存 / abort 不入缓存，不发真实请求。
import test from 'node:test';
import assert from 'node:assert/strict';

import { memoizeRefine } from '../lib/refine.js';

function fakeInner(fn) {
  const inner = async (args) => fn(args);
  inner.calls = [];
  return new Proxy(inner, {
    apply(target, _this, argsList) {
      target.calls.push(argsList[0]);
      return target(...argsList);
    },
  });
}

const selection = { provider: 'p', model: 'm' };
const baseArgs = { query: '同步', lang: 'zh', selection, entries: [] };
const okResult = { intro: 'ok', picks: [], model: 'm' };

test('相同 query 复用缓存，不重复调用', async () => {
  const inner = fakeInner(() => okResult);
  const cached = memoizeRefine(inner);
  const first = await cached({ ...baseArgs });
  const second = await cached({ ...baseArgs });
  assert.equal(inner.calls.length, 1);
  assert.deepEqual(second, first);
});

test('query / lang / filtersKey / selection 不同时重新调用', async () => {
  const inner = fakeInner(() => okResult);
  const cached = memoizeRefine(inner);
  await cached({ ...baseArgs });
  await cached({ ...baseArgs, query: '下载' });
  await cached({ ...baseArgs, lang: 'en' });
  await cached({ ...baseArgs, filtersKey: '{"category":"tools"}' });
  await cached({ ...baseArgs, selection: { provider: 'p', model: 'm2' } });
  assert.equal(inner.calls.length, 5);
});

test('并发相同请求单飞：只调用一次', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve });
  const inner = fakeInner(() => gate.then(() => okResult));
  const cached = memoizeRefine(inner);
  const p1 = cached({ ...baseArgs });
  const p2 = cached({ ...baseArgs });
  // 防死锁：即使断言失败也保证 gate 释放。
  const timeout = new Promise((resolve) => setTimeout(resolve, 2000));
  release();
  const [a, b] = await Promise.race([Promise.all([p1, p2]), timeout.then(() => null)]);
  assert.ok(Array.isArray([a, b]) && a !== null, 'single-flight did not settle');
  assert.deepEqual(b, a);
  assert.equal(inner.calls.length, 1);
});

test('等待方中途 abort：等待方立即失败，缓存继续等结果', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve });
  const inner = fakeInner(() => gate.then(() => okResult));
  const cached = memoizeRefine(inner);
  const controller = new AbortController();
  const waiter = cached({ ...baseArgs, signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(waiter);
  release();
  assert.equal(inner.calls.length, 1);
  const follower = await cached({ ...baseArgs });
  assert.deepEqual(follower, okResult);
  assert.equal(inner.calls.length, 1, 'pending 条目已结算为成功缓存');
  assert.equal(cacheSize(cached), 1);
});

test('已 abort 的 signal：直接拒绝，不启动调用', async () => {
  const inner = fakeInner(() => okResult);
  const cached = memoizeRefine(inner);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(cached({ ...baseArgs, signal: stopped.signal }));
  assert.equal(inner.calls.length, 0);
  assert.equal(cacheSize(cached), 0);
});

test('失败结果同样缓存（同 TTL 内不再重试）', async () => {
  const boom = new Error('ai-failed');
  boom.code = 'ai-failed';
  const inner = fakeInner(() => { throw boom; });
  const cached = memoizeRefine(inner);
  await assert.rejects(cached({ ...baseArgs }), /ai-failed/);
  await assert.rejects(cached({ ...baseArgs }), /ai-failed/);
  assert.equal(inner.calls.length, 1);
});



test('TTL 过期后重新调用', async () => {
  const inner = fakeInner(() => okResult);
  const cached = memoizeRefine(inner, { ttlMs: 5, max: 10 });
  await cached({ ...baseArgs });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await cached({ ...baseArgs });
  assert.equal(inner.calls.length, 2);
});

test('容量淘汰：非 pending 条目被移除，空 query 直通', async () => {
  const inner = fakeInner((args) => ({ intro: args.query, picks: [], model: 'm' }));
  const cached = memoizeRefine(inner, { ttlMs: 60000, max: 2 });
  await cached({ ...baseArgs, query: 'a' });
  await cached({ ...baseArgs, query: 'b' });
  assert.equal(cacheSize(cached), 2);
  await cached({ ...baseArgs, query: 'c' });
  assert.equal(cacheSize(cached), 2);
  let passthrough = 0;
  const direct = memoizeRefine(async () => { passthrough += 1; return okResult; });
  await direct({ query: '', lang: 'zh', selection });
  await direct({ query: '', lang: 'zh', selection });
  assert.equal(passthrough, 2);
});

function cacheSize(cachedRefine) {
  return cachedRefine.cache.size
}

