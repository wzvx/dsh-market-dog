// 客户端与宿主共用一份筛选语义（0.6.0）：lib/compat.js 是权威实现，
// client.js 里那份是浏览器包内无法 import 的镜像副本。这份测试用同一张表
// 钉住两者输出一致，防止以后只改一边导致"列表和徽标互相打脸"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { filterByCompat } from '../lib/compat.js';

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
