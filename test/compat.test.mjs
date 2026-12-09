// 兼容性判定的纯函数层回归（0.6.0）。
// 判定规则与宿主 loader gate 保持一致（dsh-app-boot/src/plugin-compatibility.ts）：
// 顶层 engines.dsh 单独定论，否则 lockstep 线的 peer/dependency 全部要满足。
// 这里不联网、不读盘，只喂 manifest 事实。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HOST_PACKAGE_SEED,
  compareSemver,
  deriveHostCompatibility,
  filterByCompat,
  isLockstep,
  manifestFacts,
  satisfiesRange,
} from '../lib/compat.js';

const HOST = '0.2.2-rc.5';
const hostPackages = new Set(HOST_PACKAGE_SEED);

function facts(extra = {}) {
  return { version: '1.0.0', enginesDsh: null, peerDependencies: {}, dependencies: {}, ...extra };
}

test('manifestFacts：两种 engines 写法都读，顶层赢', () => {
  assert.equal(manifestFacts({ engines: { dsh: '>=0.2.0' } }).enginesDsh, '>=0.2.0');
  assert.equal(manifestFacts({ dsh: { engines: { dsh: '>=0.1.0' } } }).enginesDsh, '>=0.1.0');
  assert.equal(
    manifestFacts({ engines: { dsh: '>=0.2.0' }, dsh: { engines: { dsh: '>=0.1.0' } } }).enginesDsh,
    '>=0.2.0',
    '两者都有时顶层声明赢（与宿主 gate 一致）',
  );
  assert.equal(manifestFacts({ engines: { dsh: 42 } }).enginesDsh, null, '非字符串声明丢弃');
  assert.equal(manifestFacts(null).enginesDsh, null);
});

test('manifestFacts：只留 @deepseek-ai 前缀，超长 range 丢弃', () => {
  const value = manifestFacts({
    version: '1.2.3',
    peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0', '@deepseek-ai/cordis': '^4.0.0', lodash: '^4' },
    dependencies: { '@deepseek-ai/dsh-settings': '^0.1.0', 'js-yaml': '^4' },
  });
  assert.deepEqual(value.peerDependencies, { '@deepseek-ai/dsh-tools': '^0.2.0', '@deepseek-ai/cordis': '^4.0.0' });
  assert.deepEqual(value.dependencies, { '@deepseek-ai/dsh-settings': '^0.1.0' });
  assert.equal(value.version, '1.2.3');
  const long = '>=' + '0'.repeat(300) + '.0';
  assert.deepEqual(manifestFacts({ peerDependencies: { '@deepseek-ai/dsh': long } }).peerDependencies, {});
});

test('satisfiesRange：合取、区间、预发布都按 node-semver includePrerelease 语义', () => {
  assert.equal(satisfiesRange(HOST, '>=0.2.0-rc.2 <0.3.0-0'), true);
  assert.equal(satisfiesRange(HOST, '>=0.3.0'), false);
  assert.equal(satisfiesRange(HOST, '>=0.2.0 <0.3.0'), true);
  assert.equal(satisfiesRange('0.2.2', '^0.2.0'), true);
  assert.equal(satisfiesRange('0.3.0', '^0.2.0'), false);
  assert.equal(satisfiesRange('1.2.9', '~1.2'), true);
  assert.equal(satisfiesRange('1.3.0', '~1.2'), false);
  assert.equal(satisfiesRange('0.2.2-rc.5', '^0.1.0 || ^0.2.0'), true, '|| 分支任一满足即可');
  assert.equal(satisfiesRange('0.4.0', '^0.1.0 || ^0.2.0'), false);
  assert.equal(satisfiesRange('0.2.2', '>= 0.2'), true, '部分号补零');
  assert.equal(satisfiesRange('0.1.9', '>= 0.2'), false);
});

test('satisfiesRange：无信息与不可解析都返回 null，绝不猜', () => {
  assert.equal(satisfiesRange(HOST, '*'), null, '* 对宿主版本没有任何信息量');
  assert.equal(satisfiesRange(HOST, ''), null);
  assert.equal(satisfiesRange(HOST, '   '), null);
  assert.equal(satisfiesRange(HOST, 'not a range'), null);
  assert.equal(satisfiesRange(HOST, '1.2'), null, '裸部分号不是合法比较器');
  assert.equal(satisfiesRange(HOST, null), null);
  assert.equal(satisfiesRange('nope', '>=0.2.0'), null, '宿主版本本身不可用');
});

test('compareSemver：预发布低于同号正式版，数字段按数值比', () => {
  assert.equal(compareSemver('0.2.2', '0.2.2-rc.5'), 1);
  assert.equal(compareSemver('0.2.2-rc.4', '0.2.2-rc.5'), -1);
  assert.equal(compareSemver('0.10.0', '0.9.0'), 1);
  assert.equal(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.9'), 1);
});

test('deriveHostCompatibility：engines.dsh 单独定论，peer 不参与', () => {
  const verdict = deriveHostCompatibility(
    facts({ enginesDsh: '>=0.3.0', peerDependencies: { '@deepseek-ai/dsh': '>=0.1.0' } }),
    HOST,
    hostPackages,
  );
  assert.equal(verdict.status, 'incompatible');
  assert.equal(verdict.basis, 'manifest');
  assert.equal(verdict.requirement, '>=0.3.0');
  assert.deepEqual(verdict.declarations, [{ kind: 'engine', range: '>=0.3.0' }]);
});

test('deriveHostCompatibility：无 engine 时 lockstep peer 合取', () => {
  const ok = deriveHostCompatibility(
    facts({ peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0', '@deepseek-ai/dsh-tools': '^0.2.0' } }),
    HOST,
    hostPackages,
  );
  assert.equal(ok.status, 'compatible');
  assert.equal(ok.requirement, '>=0.2.0 ∩ ^0.2.0');
  const bad = deriveHostCompatibility(
    facts({ peerDependencies: { '@deepseek-ai/dsh': '>=0.2.0', '@deepseek-ai/dsh-tools': '^0.1.0' } }),
    HOST,
    hostPackages,
  );
  assert.equal(bad.status, 'incompatible');
  assert.deepEqual(bad.declarations.map((item) => item.package), ['@deepseek-ai/dsh', '@deepseek-ai/dsh-tools']);
});

test('deriveHostCompatibility：cordis / schemastery 不在 lockstep 线上，一律忽略', () => {
  const verdict = deriveHostCompatibility(
    facts({ peerDependencies: { '@deepseek-ai/cordis': '^4.0.0', '@deepseek-ai/schemastery': '^3.18.1' } }),
    HOST,
    hostPackages,
  );
  assert.equal(verdict.status, 'unknown');
  assert.equal(verdict.basis, 'undeclared');
  assert.deepEqual(verdict.declarations, []);
  assert.equal(isLockstep('@deepseek-ai/cordis'), false);
  assert.equal(isLockstep('@deepseek-ai/dsh-settings'), true);
  assert.equal(isLockstep('@deepseek-ai/dsh'), true);
});

test('deriveHostCompatibility：宿主包作为普通 dependency 也参与判定', () => {
  const verdict = deriveHostCompatibility(
    facts({ dependencies: { '@deepseek-ai/dsh-settings': '^0.1.0-rc.5' } }),
    HOST,
    hostPackages,
  );
  assert.equal(verdict.status, 'incompatible', 'pnpm 会把声明的副本 hoist 到宿主那份之上');
  assert.equal(verdict.declarations[0].kind, 'dependency');
});

test('deriveHostCompatibility：workspace: 系列按当前运行时算，与宿主 gate 一致', () => {
  for (const range of ['workspace:^', 'workspace:~', 'workspace:*']) {
    assert.equal(deriveHostCompatibility(facts({ peerDependencies: { '@deepseek-ai/dsh': range } }), HOST, hostPackages).status, 'compatible', range);
  }
});

test('deriveHostCompatibility：未知输入全部落到 unknown，且各 basis 分明', () => {
  assert.deepEqual(
    { ...deriveHostCompatibility(null, HOST, hostPackages) }.status,
    'unknown',
  );
  assert.equal(deriveHostCompatibility(null, HOST, hostPackages).basis, 'unavailable');
  assert.equal(deriveHostCompatibility(facts({ enginesDsh: '>=0.2.0' }), null, hostPackages).basis, 'host-unknown');
  assert.equal(deriveHostCompatibility(facts(), HOST, hostPackages).basis, 'undeclared');
});

test('deriveHostCompatibility：畸形声明只会让自己变未知，不能抹掉别人的确定结论', () => {
  const mixed = deriveHostCompatibility(
    facts({ peerDependencies: { '@deepseek-ai/dsh': 'nonsense', '@deepseek-ai/dsh-tools': '>=0.9.0' } }),
    HOST,
    hostPackages,
  );
  assert.equal(mixed.status, 'incompatible');
  const onlyBad = deriveHostCompatibility(facts({ peerDependencies: { '@deepseek-ai/dsh': 'nonsense' } }), HOST, hostPackages);
  assert.equal(onlyBad.status, 'unknown');
  assert.equal(onlyBad.basis, 'manifest');
  const star = deriveHostCompatibility(facts({ peerDependencies: { '@deepseek-ai/dsh': '*' } }), HOST, hostPackages);
  assert.equal(star.status, 'unknown', '* 不构成兼容承诺');
});

function entry(name) {
  return { name, owner: 'o', npm: name, version: '1.0.0' };
}

test('filterByCompat：只有确认不兼容会被隐藏，未知永远可见', () => {
  const entries = [entry('a'), entry('b'), entry('c'), entry('d')];
  const verdicts = {
    a: { status: 'compatible' },
    b: { status: 'incompatible' },
    c: { status: 'unknown', basis: 'undeclared' },
    // d 还没有结论
  };
  assert.deepEqual(filterByCompat(entries, verdicts, 'all').visible.map((e) => e.name), ['a', 'b', 'c', 'd']);
  const hide = filterByCompat(entries, verdicts, 'hide');
  assert.deepEqual(hide.visible.map((e) => e.name), ['a', 'c', 'd']);
  assert.equal(hide.hidden, 1);
  const only = filterByCompat(entries, verdicts, 'only');
  assert.deepEqual(only.visible.map((e) => e.name), ['a']);
  assert.equal(only.hidden, 3);
  assert.equal(hide.pending, true, 'd 还没落地：列表仍在变化');
  assert.equal(filterByCompat(entries, { ...verdicts, d: { status: 'unknown', basis: 'no-npm' } }, 'hide').pending, false);
});

test('filterByCompat：all 模式永不隐藏，也不报 pending', () => {
  const result = filterByCompat([entry('b')], { b: { status: 'incompatible' } }, 'all');
  assert.deepEqual(result.visible.map((e) => e.name), ['b']);
  assert.equal(result.hidden, 0);
  assert.equal(result.pending, false);
});

test('filterByCompat：非法 mode 退回 all，空输入不炸', () => {
  assert.deepEqual(filterByCompat([], {}, 'nonsense').visible, []);
  assert.deepEqual(filterByCompat([entry('a')], null, undefined).visible.map((e) => e.name), ['a']);
});
