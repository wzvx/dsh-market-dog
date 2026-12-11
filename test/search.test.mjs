// lib/search.js 纯函数单测：不联网、不读真实 catalog。
// 用合成的迷你目录覆盖 buildKeywordSet / popularityOf / compareByDownloads /
// normalizeFilters / searchCatalog（空查询、browse 模式、相关性排序、过滤器、投影形状）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildKeywordSet,
  compareByDownloads,
  normalizeFilters,
  popularityOf,
  searchCatalog,
} from '../lib/search.js';

/** 迷你目录夹具：字段形状与 awesome-dsh-plugin catalog 一致。 */
function plugin(name, extra = {}) {
  return {
    name,
    owner: 'wzvx',
    url: `https://github.com/wzvx/${name}`,
    install: `dsh plugin install ${name}`,
    category: ['tools'],
    description: { en: '', zh: '' },
    stars: 0,
    downloads: null,
    githubReleaseDownloads: null,
    added: '2026-01-01',
    ...extra,
  };
}

const catalog = [
  plugin('dsh-market-dog', {
    category: ['market'],
    description: {
      en: 'Describe the plugin you want; semantic search ranks the DSH plugin market.',
      zh: '用大白话描述你要的插件，语义搜索从插件市场里找并排序。',
    },
    stars: 120,
    downloads: 800,
  }),
  plugin('dsh-one-pack', {
    category: ['sync'],
    description: {
      en: 'Sync your DSH environment between devices via GitHub.',
      zh: '通过 GitHub 在多台设备间同步 DSH 环境与技能。',
    },
    stars: 40,
    downloads: 5000,
  }),
  plugin('dsh-zen-theme', {
    category: ['theme'],
    description: {
      en: 'A calm visual theme, light and dark palettes.',
      zh: '宁静的视觉主题，明暗配色。',
    },
    stars: 5,
    downloads: 10,
  }),
];

test('buildKeywordSet：空描述返回空数组', () => {
  assert.deepEqual(buildKeywordSet(''), []);
  assert.deepEqual(buildKeywordSet('   '), []);
});

test('buildKeywordSet：命中概念词典（market/search），zh+en 混排也能拆词', () => {
  const kws = buildKeywordSet('帮我找一个 插件市场 semantic search 的工具', { lang: 'zh' });
  const ids = kws.map((k) => k.id);
  assert.ok(ids.includes('market'), `缺少 market 概念: ${ids.join(',')}`);
  assert.ok(ids.includes('search'), `缺少 search 概念: ${ids.join(',')}`);
});

test('buildKeywordSet：词典外英文 token 退化为 custom: 弱关键词', () => {
  const kws = buildKeywordSet('quuxbar widget for dsh');
  assert.ok(kws.some((k) => k.id === 'custom:quuxbar'));
});

test('popularityOf：npm 下载 > GitHub 发布下载 > 什么都没有，按 tier 分级', () => {
  assert.equal(popularityOf({ downloads: 1 }).tier, 0);
  assert.equal(popularityOf({ downloads: null, githubReleaseDownloads: 1 }).tier, 1);
  assert.equal(popularityOf({}).tier, 2);
});

test('compareByDownloads：先 tier，再 primary，再 stars', () => {
  const npmLow = { downloads: 1, stars: 0 };
  const gitHigh = { downloads: null, githubReleaseDownloads: 9999, stars: 0 };
  assert.ok(compareByDownloads(npmLow, gitHigh) < 0, 'npm 有下载应排在仅 GitHub 下载之前');
  const a = { downloads: 10, stars: 1 };
  const b = { downloads: 20, stars: 1 };
  assert.ok(compareByDownloads(a, b) > 0, '下载多的排前面');
  const c = { downloads: 10, stars: 1 };
  const d = { downloads: 10, stars: 2 };
  assert.ok(compareByDownloads(c, d) > 0, '同级同下载时 star 多的排前面');
});

test('normalizeFilters：非法值全部收敛为安全默认', () => {
  assert.deepEqual(normalizeFilters(undefined, undefined), {
    categories: [],
    capabilities: [],
    updatedWithin: 0,
    starsMin: 0,
  });
  const f = normalizeFilters(
    { categories: ['market', 'market', '', 7], capabilities: ['shell', 'nope'], updatedWithin: 15, starsMin: 'x' },
    undefined,
  );
  assert.deepEqual(f.categories, ['market'], '去重并丢弃非字符串');
  assert.deepEqual(f.capabilities, ['shell'], '未知 capability id 被丢弃');
  assert.equal(f.updatedWithin, 0, '非窗口值归零');
  assert.equal(f.starsMin, 0, '非阈值归零');
});

test('normalizeFilters：legacy category 兼容位仍生效', () => {
  const f = normalizeFilters({}, 'theme');
  assert.deepEqual(f.categories, ['theme']);
});

test('searchCatalog：空查询且非 browse → 零结果但保留 scanned', () => {
  const r = searchCatalog(catalog, '', {});
  assert.deepEqual(r.entries, []);
  assert.equal(r.matched, 0);
  assert.equal(r.scanned, catalog.length);
});

test('searchCatalog：browse 模式无查询也全量列出，且按下载排序', () => {
  const r = searchCatalog(catalog, '', { browse: true });
  assert.equal(r.entries.length, catalog.length);
  assert.equal(r.entries[0].name, 'dsh-one-pack', 'downloads=5000 应排最前');
});

test('searchCatalog：中文需求命中市场搜索插件并排第一', () => {
  const r = searchCatalog(catalog, '我想在插件市场里用语义搜索找插件', { lang: 'zh' });
  assert.ok(r.entries.length > 0, '应有命中');
  assert.equal(r.entries[0].name, 'dsh-market-dog');
  assert.equal(r.entries[0].score > 0, true);
  // matched 明细是 UI 高亮的依据，每条命中至少带 id/label
  for (const entry of r.entries) {
    for (const kw of entry.matched) {
      assert.equal(typeof kw.id, 'string');
      assert.equal(typeof kw.label, 'string');
    }
  }
});

test('searchCatalog：filters.starsMin 收窄结果，totalMatched 记录收窄前数量', () => {
  const r = searchCatalog(catalog, '插件 市场 主题', { lang: 'zh', filters: { starsMin: 100 } });
  assert.ok(r.entries.every((e) => (e.stars ?? 0) >= 100), '过滤后不应留下低 star 条目');
  assert.equal(r.matched, r.entries.length);
  assert.ok(r.totalMatched >= r.matched);
  assert.ok(Array.isArray(r.facets.categories));
});

test('searchCatalog：投影形状是 UI 依赖的公共契约', () => {
  const r = searchCatalog(catalog, 'semantic search 市场', {});
  const first = r.entries[0];
  for (const key of ['name', 'owner', 'url', 'install', 'categories', 'description', 'stars', 'downloads', 'score', 'matched']) {
    assert.ok(key in first, `投影缺少字段 ${key}`);
  }
  assert.equal(typeof first.description.en, 'string');
  assert.equal(typeof first.description.zh, 'string');
});

test('searchCatalog：输入完整插件名时，精确匹配不被筛选条件隐藏', () => {
  const r = searchCatalog(catalog, 'dsh-zen-theme', { filters: { starsMin: 100 } });
  assert.equal(r.entries[0].name, 'dsh-zen-theme');
  assert.equal(r.entries[0].pinned, true);
  assert.equal(r.pinnedCount, 1);
  assert.ok(r.entries.slice(1).every((e) => (e.stars ?? 0) >= 100), '置顶之外的条目仍受筛选约束');
});

test('searchCatalog：精确名称命中排在相关性列表之前且不重复', () => {
  const r = searchCatalog(catalog, 'dsh-market-dog', {});
  assert.equal(r.entries[0].name, 'dsh-market-dog');
  assert.equal(r.entries[0].pinned, true);
  const names = r.entries.map((e) => e.name);
  assert.equal(new Set(names).size, names.length);
});

test('searchCatalog：词语太短（不像插件名）时不置顶', () => {
  const r = searchCatalog(catalog, '主题', {});
  assert.equal(r.pinnedCount, 0);
});
