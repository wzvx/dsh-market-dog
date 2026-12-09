// 客户端与宿主共用一份筛选语义（0.6.0）：lib/compat.js 是权威实现，
// client.js 里那份是浏览器包内无法 import 的镜像副本。这份测试用同一张表
// 钉住两者输出一致，防止以后只改一边导致"列表和徽标互相打脸"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { deriveHostCompatibility, filterByCompat } from '../lib/compat.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Pull one top-level function out of the client bundle by brace matching. */
function extract(name) {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  const start = source.indexOf('function ' + name + '(')
  assert.ok(start !== -1, 'client.js 里找不到 ' + name + '（改名要同步这份测试）')
  const open = source.indexOf('{', start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) {
        // eslint-disable-next-line no-new-func
        return new Function(source.slice(start, index + 1) + '; return ' + name)()
      }
    }
  }
  assert.fail('函数体括号不配对：' + name)
}

const local = extract('filterByCompatLocal')

const rows = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, owner: 'o' }))
const tables = [
  { a: { status: 'compatible' }, b: { status: 'incompatible' }, c: { status: 'unknown', basis: 'undeclared' } },
  { a: { status: 'incompatible' }, b: { status: 'incompatible' }, c: { status: 'incompatible' }, d: { status: 'incompatible' }, e: { status: 'incompatible' } },
  {},
  null,
  { a: { status: 'compatible' }, b: { status: 'compatible' }, c: { status: 'compatible' }, d: { status: 'compatible' }, e: { status: 'compatible' } },
]
const modes = ['all', 'hide', 'only', undefined, 'garbage']

test('镜像副本与宿主实现逐表逐模式输出一致', () => {
  for (const table of tables) {
    for (const mode of modes) {
      assert.deepEqual(
        local(rows, table, mode),
        filterByCompat(rows, table, mode),
        'mode=' + String(mode) + ' table=' + JSON.stringify(table),
      )
    }
  }
})

test('未知与在途永不隐藏（这条规则两边都必须成立）', () => {
  const table = { a: { status: 'unknown', basis: 'no-npm' }, b: undefined }
  const result = filterByCompat(rows.slice(0, 2), table, 'hide')
  assert.equal(result.visible.length, 2)
  assert.equal(result.hidden, 0)
  assert.equal(result.pending, true)
})

test('只有确认不兼容才会被隐藏', () => {
  const result = filterByCompat(rows.slice(0, 2), { a: { status: 'incompatible' }, b: { status: 'compatible' } }, 'hide')
  assert.deepEqual(result.visible.map((row) => row.name), ['b'])
  assert.equal(result.hidden, 1)
  assert.equal(result.pending, false)
})

// 0.6.0 起，不兼容的行不再写「不兼容」三个字，而是直接把宿主要求区间画成红色
// 胶囊（仿市场卡片：DSH >=0.2.3-alpha.4 <0.2.4）。文本由判定结果推导，所以这里
// 用宿主同一个 deriveHostCompatibility 造 verdict，钉住两边不会各说各话。
const badge = extract('compatBadgeText')
const HOST = '0.2.2-rc.5'

test('徽标文本 = 宿主不满足的要求区间（数据来自宿主同一套判定）', () => {
  const failing = deriveHostCompatibility({ enginesDsh: '>=0.2.3-alpha.4 <0.2.4' }, HOST)
  assert.equal(failing.status, 'incompatible')
  assert.equal(badge(failing), 'DSH >=0.2.3-alpha.4 <0.2.4')

  const ok = deriveHostCompatibility({ enginesDsh: '>=0.2.0 <0.3.0' }, HOST)
  assert.equal(ok.status, 'compatible')
  assert.equal(badge(ok), '')

  assert.equal(badge(deriveHostCompatibility({}, HOST)), '')
  assert.equal(badge(deriveHostCompatibility(null, HOST)), '')
})

test('多条要求用空格并列，胶囊里不出现交集符号，也不出现「不兼容」字样', () => {
  const two = deriveHostCompatibility({
    enginesDsh: '>=0.2.0 <0.3.0',
    dependencies: { '@deepseek-ai/dsh-app-boot': '>=0.2.3' },
  }, HOST)
  assert.equal(two.status, 'incompatible')
  assert.ok(two.requirement.includes('∩'), '宿主侧仍以交集符号连接')
  const text = badge(two)
  assert.equal(text, 'DSH >=0.2.0 <0.3.0 >=0.2.3')
  assert.ok(!text.includes('∩'))
  assert.ok(!text.includes('不兼容'))
})

test('缺 requirement 的畸形 verdict 画不出空胶囊', () => {
  assert.equal(badge({ status: 'incompatible' }), '')
  assert.equal(badge({ status: 'incompatible', requirement: '   ' }), '')
  assert.equal(badge(null), '')
  assert.equal(badge(undefined), '')
})
