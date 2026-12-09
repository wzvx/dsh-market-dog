// 宿主版本解析（0.6.0 兼容性检测的地基）的离线回归：不碰真实文件系统，
// 全部依赖注入。核心契约是「分层顺序 + 解析不到就 null」，绝不猜版本。
import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';

import { parseHostVersion, resolveHostVersion } from '../lib/host-version.js';

const MANIFEST = (version) => JSON.stringify({ name: '@deepseek-ai/dsh', version });

function files(map) {
  return (path) => (Object.prototype.hasOwnProperty.call(map, path) ? map[path] : null);
}

test('parseHostVersion：完整三段号与预发布都接受', () => {
  assert.equal(parseHostVersion(MANIFEST('0.2.2-rc.5')), '0.2.2-rc.5');
  assert.equal(parseHostVersion(MANIFEST('1.0.0')), '1.0.0');
});

test('parseHostVersion：asar 残渣、部分号、坏 JSON 一律 null', () => {
  // asar 条目尾部会带两个 pickle 残渣字节，读取方必须从第一个 { 起截。
  assert.equal(parseHostVersion('};' + MANIFEST('0.2.2-rc.5')), '0.2.2-rc.5');
  assert.equal(parseHostVersion(MANIFEST('0.2')), null, '部分号不能当宿主版本用');
  assert.equal(parseHostVersion(MANIFEST(undefined)), null);
  assert.equal(parseHostVersion('not json'), null);
  assert.equal(parseHostVersion(null), null);
});

test('resolveHostVersion：config 覆盖赢，且不再读文件', () => {
  let reads = 0;
  const result = resolveHostVersion({
    configVersion: '0.9.9',
    readFile: () => { reads += 1; return MANIFEST('0.2.2-rc.5') },
  });
  assert.deepEqual(result, { version: '0.9.9', source: 'config' });
  assert.equal(reads, 0);
});

test('resolveHostVersion：pluginPackages 命中（宿主自己的包解析服务）', () => {
  const result = resolveHostVersion({
    ctx: { get: () => ({ packageOf: () => ({ manifestPath: '/host/dsh/package.json' }) }) },
    readFile: files({ '/host/dsh/package.json': MANIFEST('0.2.2-rc.5') }),
  });
  assert.deepEqual(result, { version: '0.2.2-rc.5', source: 'pluginPackages' });
});

test('resolveHostVersion：半挂载 ctx 读取抛错必须继续下一层', () => {
  const result = resolveHostVersion({
    ctx: { get: () => { throw new Error('service not mounted') } },
    resolvePackage: () => '/via/require/package.json',
    readFile: files({ '/via/require/package.json': MANIFEST('0.2.1-rc.3') }),
  });
  assert.deepEqual(result, { version: '0.2.1-rc.3', source: 'require' });
});

test('resolveHostVersion：argv 逐级向上能找到 asar 内的宿主包', () => {
  // 候选路径由实现用 path.join 拼出，夹具必须用同一个 join 生成键名。
  const hit = join('/app/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh', 'package.json');
  const result = resolveHostVersion({
    ctx: { get: () => undefined },
    resolvePackage: () => { throw new Error('not resolvable') },
    realpath: (value) => value,
    argv1: '/app/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    readFile: files({ [hit]: MANIFEST('0.2.2-rc.5') }),
  });
  assert.deepEqual(result, { version: '0.2.2-rc.5', source: 'argv' });
});

test('resolveHostVersion：Desktop 布局从 execPath 的 resources 命中', () => {
  const unpacked = join('C:\\app', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  const result = resolveHostVersion({
    ctx: { get: () => undefined },
    resolvePackage: () => null,
    realpath: (value) => value,
    argv1: 'C:\\app\\DeepSeek Harness.exe',
    execPath: 'C:\\app\\DeepSeek Harness.exe',
    readFile: files({ [unpacked]: MANIFEST('0.2.2-rc.5') }),
  });
  assert.deepEqual(result, { version: '0.2.2-rc.5', source: 'desktop' });
});

test('resolveHostVersion：Electron resourcesPath 下的扁平宿主包（Desktop 实测布局）', () => {
  const resources = 'C:\\Users\\Administrator\\DeepSeek Harness\\resources'
  const maps = {
    [join(resources, 'app.asar', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')]:
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }),
  }
  const found = resolveHostVersion({
    resourcesPath: resources,
    execPath: '',
    argv1: '',
    pluginUrl: 'file:///C:/plugins/dsh-market-dog/index.js',
    readFile: (path) => maps[path] ?? null,
    realpath: (path) => path,
    env: {},
  })
  assert.deepEqual(found, { version: '0.2.2-rc.5', source: 'desktop' })
})

test('resolveHostVersion：env 兜底，全落空则 null/none 且不抛', () => {
  const envOnly = resolveHostVersion({
    ctx: { get: () => undefined },
    resolvePackage: () => null,
    realpath: (value) => value,
    argv1: undefined,
    execPath: undefined,
    env: { DSH_VERSION: '0.3.0-alpha.1' },
    readFile: files({}),
  });
  assert.deepEqual(envOnly, { version: '0.3.0-alpha.1', source: 'env' });

  const nothing = resolveHostVersion({
    ctx: { get: () => undefined },
    resolvePackage: () => null,
    realpath: (value) => value,
    argv1: undefined,
    execPath: undefined,
    env: {},
    readFile: files({}),
  });
  assert.deepEqual(nothing, { version: null, source: 'none' });
});

test('resolveHostVersion：命中但版本号不可用时继续往下找', () => {
  const bad = '/host/dsh/package.json';
  const good = '/via/require/package.json';
  const result = resolveHostVersion({
    ctx: { get: () => ({ packageOf: () => ({ manifestPath: bad }) }) },
    resolvePackage: () => good,
    readFile: files({ [bad]: MANIFEST('0.2'), [good]: MANIFEST('0.2.2-rc.5') }),
  });
  assert.deepEqual(result, { version: '0.2.2-rc.5', source: 'require' });
});
