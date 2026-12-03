// lib/refine.js 纯函数 + 假流单测：不发真实请求。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REFINE_CANDIDATES,
  formatCandidates,
  buildRefinePrompt,
  parseRefineReply,
  refineSearch,
} from '../lib/refine.js';

const entries = [
  { name: 'alpha', owner: 'o1', npm: 'dsh-alpha', categories: ['tools'], downloads: 100, stars: 5,
    description: { zh: '第一个候选', en: 'first' }, matched: [{ label: '同步' }] },
  { name: 'beta', owner: 'o2', categories: [], downloads: null, stars: 2, deprecated: true,
    description: { zh: '', en: 'second candidate. '.repeat(40) } },
  { name: 'gamma', owner: 'o3', categories: [], downloads: 1, stars: 1, description: { zh: '第三', en: 'third' } },
];

function fakeLlm(replies) {
  let n = 0;
  return {
    calls: () => n,
    async *stream() {
      const list = replies[Math.min(n, replies.length - 1)];
      n += 1;
      for (const chunk of list) yield chunk;
    },
  };
}
const selection = { provider: 'x', model: 'y' };
const textChunks = (text) => [{ type: 'text-delta', text }];
const GOOD = JSON.stringify({ intro: '概述', picks: [{ id: 'p1', why: '最贴' }, { id: 'p3', why: '次之' }] });

test('REFINE_CANDIDATES 是 20', () => { assert.equal(REFINE_CANDIDATES, 20); });

test('formatCandidates：编号、证据标签、deprecated、描述截断', () => {
  const text = formatCandidates(entries);
  assert.ok(text.includes('p1 | alpha'), text.slice(0, 120));
  assert.ok(text.includes('matched=同步'));
  assert.ok(text.includes('[DEPRECATED]'.replace('[', '')) || text.includes('DEPRECATED'));
  assert.ok(text.includes('downloads=100'));
  assert.ok(text.includes('downloads=n/a'), 'beta 无下载量应显示 n/a');
  for (const line of text.split('\n')) {
    if (line.includes('second candidate')) {
      const desc = line.split('desc: ')[1] ?? '';
      assert.ok(desc.length <= 140, `描述未截断: ${desc.length}`);
    }
  }
});

test('buildRefinePrompt：JSON 契约同时写进 system 与 user（zh/en）', () => {
  const zh = buildRefinePrompt({ query: '我要同步', lang: 'zh', entries });
  assert.ok(zh.system.includes('"intro"') && zh.system.includes('"picks"'));
  assert.ok(zh.userText.includes('只回复一个 JSON 对象'));
  assert.ok(zh.userText.includes('"picks"'));
  const en = buildRefinePrompt({ query: 'sync', lang: 'en', entries });
  assert.ok(en.system.includes('ONLY one JSON object'));
  assert.ok(en.userText.includes('ONLY the JSON object'));
});

test('parseRefineReply：干净 JSON / 围栏 / 散文包裹', () => {
  assert.deepEqual(parseRefineReply(GOOD, 3).picks.map((p) => p.index), [1, 3]);
  assert.equal(parseRefineReply('```json\n' + GOOD + '\n```', 3).intro, '概述');
  assert.equal(parseRefineReply('当然！' + GOOD + ' 以上。', 3).picks.length, 2);
});

test('parseRefineReply：截断 JSON 用正则捞回 id/why 对', () => {
  const cut = '{"intro": "x", "picks": [{"id": "p1", "why": "很好"}, {"id": "p3", "why": "还';
  const parsed = parseRefineReply(cut, 3);
  assert.deepEqual(parsed.picks.map((p) => p.index), [1, 3]);
  assert.equal(parsed.picks[0].why, '很好');
});

test('parseRefineReply：越界/重复/超量 picks 全部收敛', () => {
  const wild = JSON.stringify({ intro: '', picks: [
    { id: 'p9', why: 'no' }, { id: 'p0', why: 'no' }, { id: 'P1', why: '大小写宽容' }, { id: 'p1', why: 'dup' },
    { id: 'p2', why: 'ok' }, { id: 'nope', why: '' },
  ] });
  assert.deepEqual(parseRefineReply(wild, 3).picks.map((p) => p.index), [1, 2]);
  const many = JSON.stringify({ intro: '', picks: Array.from({ length: 8 }, (_, i) => ({ id: `p${(i % 3) + 1}`, why: '' })) });
  assert.ok(parseRefineReply(many, 3).picks.length <= 3, '候选只有 3 个，去重后不会更多');
});

test('parseRefineReply：非 JSON 返回 null', () => {
  assert.equal(parseRefineReply('抱歉，我无法排序。', 3), null);
  assert.equal(parseRefineReply('', 3), null);
});

test('refineSearch：成功路径映射回插件名并带上模型', async () => {
  const r = await refineSearch({ llm: fakeLlm([textChunks(GOOD)]), selection, query: '量子', lang: 'zh', entries });
  assert.equal(r.intro, '概述');
  assert.deepEqual(r.picks, [{ name: 'alpha', why: '最贴' }, { name: 'gamma', why: '次之' }]);
  assert.equal(r.model, 'y');
});

test('refineSearch：reasoning-only 回复也能解析', async () => {
  const llm = fakeLlm([[{ type: 'reasoning-delta', text: GOOD }]]);
  const r = await refineSearch({ llm, selection, query: 'q', lang: 'en', entries });
  assert.equal(r.picks[0].name, 'alpha');
});

test('refineSearch：首次坏回复→重试一次成功', async () => {
  const llm = fakeLlm([textChunks('这不是 JSON'), textChunks(GOOD)]);
  const r = await refineSearch({ llm, selection, query: 'q', lang: 'zh', entries });
  assert.equal(llm.calls(), 2);
  assert.equal(r.picks.length, 2);
});

test('refineSearch：两次都坏 → ai-failed', async () => {
  const llm = fakeLlm([textChunks('bad1'), textChunks('bad2')]);
  await assert.rejects(
    () => refineSearch({ llm, selection, query: 'q', lang: 'zh', entries }),
    (err) => err.code === 'ai-failed',
  );
  assert.equal(llm.calls(), 2);
});

test('refineSearch：credential 类错误升级为 ai-unavailable', async () => {
  const llm = fakeLlm([[{ type: 'finish', reason: { kind: 'error' }, failure: { message: 'no key', code: 'MISSING_CREDENTIAL' } }]]);
  await assert.rejects(
    () => refineSearch({ llm, selection, query: 'q', lang: 'zh', entries }),
    (err) => err.code === 'ai-unavailable',
  );
});

test('refineSearch：其它流内错误 → ai-failed', async () => {
  const llm = fakeLlm([[{ type: 'error', message: 'boom', code: 'RATE_LIMITED' }]]);
  await assert.rejects(
    () => refineSearch({ llm, selection, query: 'q', lang: 'zh', entries }),
    (err) => err.code === 'ai-failed' && err.message.includes('boom'),
  );
});

test('refineSearch：没有模型直接 ai-unavailable，不碰流', async () => {
  for (const args of [
    { llm: undefined, selection },
    { llm: fakeLlm([textChunks(GOOD)]), selection: null },
    { llm: fakeLlm([textChunks(GOOD)]), selection: { provider: 'x' } },
  ]) {
    await assert.rejects(
      () => refineSearch({ ...args, query: 'q', lang: 'en', entries }),
      (err) => err.code === 'ai-unavailable',
    );
  }
});

