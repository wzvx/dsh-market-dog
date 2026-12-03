// 召回层补丁（0.5.0）的回归：SEAM 剔除 + 热门填充。
// 与 search.test.mjs 分开写，避免改动既有夹具；同样只用合成目录，不联网。
import test from 'node:test';
import assert from 'node:assert/strict';

import { searchCatalog } from '../lib/search.js';

function plugin(name, extra = {}) {
  return {
    name,
    owner: 'wzvx',
    url: `https://github.com/wzvx/${name}`,
    install: `dsh plugin install ${name}`,
    category: ['tools'],
    description: { en: 'a small widget', zh: '一个小工具' },
    stars: 10,
    downloads: null,
    githubReleaseDownloads: null,
    added: '2026-01-01',
    ...extra,
  };
}

// 唯一词「量子计算」只出现在 q1/q2 的描述里；其余插件按下载量排队。
const catalog = [
  plugin('q1', { description: { en: 'quantum thing', zh: '量子计算工作台' }, downloads: 50, stars: 900 }),
  plugin('q2', { description: { en: 'quantum lab', zh: '做量子计算的实验插件' }, downloads: 10, stars: 900 }),
  plugin('p3', { downloads: 800, stars: 800 }),
  plugin('p4', { downloads: 700 }),
  plugin('p5', { downloads: 600 }),
  plugin('p6', { downloads: 500 }),
  plugin('p7', { downloads: 400 }),
  plugin('p8', { downloads: 200 }),
  plugin('p9', { downloads: 900, stars: 999, deprecated: true }),
  plugin('p10', { downloads: 300 }),
];

test('SEAM：纯虚词短语不再产生 raw 命中', () => {
  // 「帮你」全由接缝字组成：0.4.x 会把它当字面词去目录里碰运气。
  const r = searchCatalog(catalog, '帮你');
  assert.equal(r.entries.length, 0, `虚词不应命中: ${r.entries.map((e) => e.name).join(',')}`);
});

test('SEAM：接缝字混进实词时整词照旧可用', () => {
  // 上传/下载/更新 都含 上、下、更 —— 不在接缝表里，字面命中必须保留。
  const hit = searchCatalog(catalog, '帮我看看量子计算');
  assert.ok(hit.entries.length > 0, '量子计算应命中');
});

test('填充：命中太少时按下载量补齐到 8 条并打标', () => {
  const r = searchCatalog(catalog, '帮我看看量子计算');
  assert.equal(r.entries.length, 8);
  assert.equal(r.fallbackCount, 6);
  const real = r.entries.slice(0, 2);
  assert.deepEqual(new Set(real.map((e) => e.name)), new Set(['q1', 'q2']));
  assert.ok(real.every((e) => e.popularFallback === false));
  const fill = r.entries.slice(2);
  assert.ok(fill.every((e) => e.popularFallback === true));
  assert.deepEqual(fill.map((e) => e.downloads), [800, 700, 600, 500, 400, 300]);
  assert.ok(!r.entries.some((e) => e.name === 'p9'), 'deprecated 不参与填充');
});

test('填充：池子同样过 filters，starsMin 收窄补充名额', () => {
  const r = searchCatalog(catalog, '量子计算', { filters: { starsMin: 100 } });
  assert.equal(r.entries.length, 3, 'q1/q2 + 只有 p3 过 star 门槛（p9 deprecated）');
  assert.equal(r.fallbackCount, 1);
  assert.equal(r.entries[2].name, 'p3');
});

test('填充：命中够多（>=6）不再补', () => {
  const r = searchCatalog(catalog, '小工具');
  assert.ok(r.entries.length >= 6, `夹具里人人含「小工具」: ${r.entries.length}`);
  assert.equal(r.fallbackCount, 0);
  assert.ok(r.entries.every((e) => e.popularFallback === false));
});

test('填充：零命中诚实报空，不用热门糊脸', () => {
  const r = searchCatalog(catalog, 'quuxbaz');
  assert.equal(r.entries.length, 0);
  assert.equal(r.fallbackCount, 0);
});

test('填充：browse 与 downloads 排序不参与', () => {
  assert.equal(searchCatalog(catalog, '', { browse: true }).fallbackCount, 0);
  const d = searchCatalog(catalog, '量子计算', { sort: 'downloads' });
  assert.equal(d.fallbackCount, 0);
  assert.ok(d.entries.every((e) => e.popularFallback === false));
});

