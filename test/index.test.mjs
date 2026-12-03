// 主机半边的冒烟测试：不启动 webServer、不联网，只验证模块能被 ESM 加载、
// cordis 清单声明了装配入口、包元信息与插件名一致。
// 这条正是 publish-gate 体检里「客户端半边/打包内容」最容易在改包结构时悄悄断掉的部分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { apply, inject, name } from '../index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('index.js 导出插件名、inject 声明与 apply 入口', () => {
  assert.equal(name, 'dsh-market-dog');
  assert.deepEqual(inject, ['webServer']);
  assert.equal(typeof apply, 'function');
});

test('package.json 与 index.js 的插件名一致', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.type, 'module', 'ESM 包：改了 type 会连锁炸掉所有 import');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('index.js'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('lib/'), 'lib/ 必须打进 tarball');
});

test('cordis.patch.yml 声明的 bundle 入口与包名一致', () => {
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /^- insert:/mu, 'bundle 清单应以 insert 条目开头');
  assert.ok(patch.includes('dsh-market-dog'), 'insert 条目的 name 必须等于包名');
  // 装配入口由 package.json 的 exports/dsh.bundle.patch 决议，两者都要在
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
});
