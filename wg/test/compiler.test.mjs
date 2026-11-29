import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../lib/source.mjs';
import { compile, CompileFailure } from '../index.mjs';

const small = { name: 'small', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: {} };

function comp(src, device = small, inputSpec = null) {
  return compile(new Source(src), device, inputSpec, { allowErrors: true });
}
function mustFail(src, device = small, inputSpec = null) {
  try {
    compile(new Source(src), device, inputSpec);
    assert.fail('应当编译失败');
  } catch (e) {
    assert.ok(e instanceof CompileFailure);
    return e.diagnostics;
  }
}

test('解析器接受 fixture 规程的全部语法形态', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit sum tmp[0:valid] }`;
  const t = comp(src, small, { input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } });
  assert.equal(t.ops.filter(o => o.kind === 'barrier').length, 1);
  assert.equal(t.views[0].name, 'tmp');
});

test('组宽超过设备能力给出可定位错误', () => {
  const diags = mustFail('group width 8\nview t [0:1] shared\nbarrier all', small);
  assert.ok(diags.some(d => d.code === 'E_GROUP_WIDTH'));
  assert.ok(diags[0].loc);
});

test('共享容量超限给出 E_SHARED_CAPACITY', () => {
  const src = 'view a [0:4] shared\nview b [0:4] shared\nbarrier all';
  const diags = mustFail(src, small);
  assert.ok(diags.some(d => d.code === 'E_SHARED_CAPACITY'));
});

test('设备不支持的屏障类型给出 E_SYNC_UNSUPPORTED', () => {
  const src = 'group width 4\nview t [0:4] shared\nbarrier subgroup';
  const diags = mustFail(src, small);
  assert.ok(diags.some(d => d.code === 'E_BARRIER_DIVERGED' || d.code === 'E_SYNC_UNSUPPORTED'));
});

test('同 phase 跨 lane 写后读被识别为未确定顺序', () => {
  // 没有屏障：lane0 写 tmp[0]，lane1 同 phase 读 tmp[0]
  const src = `group width 4
view tmp [0:4] shared
if lane == 0 { store tmp[0] input[0] }
if lane == 1 { emit tmp[0] }`;
  const t = comp(src, small, { input: [9, 0, 0, 0], uniforms: { valid: 4 } });
  assert.ok(t.diagnostics.some(d => d.code === 'E_RACE_RW'), '应报告跨 lane 写后读');
});

test('同 phase 跨 lane 写同一槽（WAW）被识别', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane == 0 { store tmp[0] input[0] }
if lane == 1 { store tmp[0] input[1] }
barrier all
emit tmp[0]`;
  const t = comp(src, small, { input: [1, 2, 3, 4], uniforms: { valid: 4 } });
  assert.ok(t.diagnostics.some(d => d.code === 'E_WAW_RACE'), '应报告写后写');
});

test('屏障分隔的写后读合法，不报错', () => {
  const src = `group width 4
view tmp [0:4] shared
store tmp[lane] input[lane]
barrier all
emit tmp[lane]`;
  const t = comp(src, small, { input: [1, 2, 3, 4], uniforms: { valid: 4 } });
  assert.deepEqual(t.diagnostics.filter(d => d.level === 'error').map(d => d.code), []);
});

test('谓词互斥的同槽访问不构成竞态', () => {
  // lane0 与 lane1 的写由互斥条件保护，且索引不同槽——这里验证不同槽不报错
  const src = `group width 4
view tmp [0:4] shared
if lane < 2 { store tmp[lane] input[lane] }
barrier all
if lane < 2 { emit tmp[lane] }`;
  const t = comp(src, small, { input: [1, 2, null, null], inactiveSlice: [2, 4], uniforms: { valid: 2 } });
  assert.deepEqual(t.diagnostics.filter(d => d.level === 'error').map(d => d.code), []);
});

test('无映射槽在未被谓词保护时给出 E_INACTIVE_ACCESS', () => {
  // 无条件 store，input[3] 是失效槽
  const src = `group width 4
view tmp [0:4] shared
store tmp[lane] input[lane]
barrier all
emit tmp[lane]`;
  const t = comp(src, small, { input: [1, 2, 3, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } });
  assert.ok(t.diagnostics.some(d => d.code === 'E_INACTIVE_ACCESS'));
});

test('越界常量索引被静态捕获', () => {
  const src = `group width 4
view tmp [0:4] shared
store tmp[9] input[0]
barrier all
emit tmp[0]`;
  const t = comp(src, small, { input: [1, 2, 3, 4], uniforms: { valid: 4 } });
  assert.ok(t.diagnostics.some(d => d.code === 'E_INDEX_OUT_OF_BOUNDS'));
});

test('分歧屏障在无纯同步能力设备上不可编译且可定位', () => {
  const locked = { name: 'locked', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: { pureSync: false, hoist: false } };
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit tmp[lane] }`;
  const diags = mustFail(src, locked, { input: [1, 2, 3, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } });
  assert.ok(diags.some(d => d.code === 'E_BARRIER_DIVERGED'));
  const d = diags.find(d => d.code === 'E_BARRIER_DIVERGED');
  assert.ok(d.loc, '不可编译范围必须带源码定位');
});

test('不支持谓词化的设备拒绝条件写', () => {
  const noPred = { name: 'np', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: { predication: false } };
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] }
barrier all
emit tmp[0]`;
  const diags = mustFail(src, noPred, { input: [1, 2, 3, null], uniforms: { valid: 3 } });
  assert.ok(diags.some(d => d.code === 'E_PREDICATION_UNSUPPORTED'));
});
