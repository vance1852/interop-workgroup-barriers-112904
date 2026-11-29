import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadBundle, adaptBundle, toInputSpec } from '../lib/loader.mjs';
import { compile, run } from '../index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', '..', 'fixtures');

test('从交换目录导入设备规格与分块', async () => {
  const bundle = await loadBundle(fixtures);
  assert.ok(bundle.devices.small);
  assert.equal(bundle.devices.small.group, 4);
  assert.ok(bundle.devices.large.barriers.includes('subgroup'));
  assert.equal(bundle.cases.length, 2);
  assert.equal(bundle.cases[0].uniforms.valid, 3);
});

test('适配内联记录对象', () => {
  const records = {
    devices: { d: { group: 2, sharedSlots: 2, barriers: ['all'] } },
    cases: [{ id: 'c', valid: 1, input: [7, null], inactiveSlice: [1, 2] }]
  };
  const b = adaptBundle(records, 'group width 2\nview t [0:2] shared\nbarrier all');
  assert.equal(b.devices.d.capabilities.pureSync, true);
  assert.deepEqual(toInputSpec(b.cases[0]).inactiveSlice, [1, 2]);
});

test('端到端：导入 fixture -> 编译 -> 合成执行 -> 取走结果', async () => {
  const bundle = await loadBundle(fixtures);
  const edge = bundle.cases.find(c => c.id === 'edge');
  const spec = toInputSpec(edge);
  const target = compile(bundle.source, bundle.devices.small, spec);
  const result = run(target, spec, { seed: 7 });
  assert.ok(result.ok);
  assert.equal(result.outputs.length, 3);
  assert.deepEqual([...new Set(result.outputs.map(o => o.value))], [13]);
  // 失效槽始终为空。
  assert.equal(result.sharedSnapshot.tmp[3], null);
});

test('large 设备（8 宽、支持 subgroup）可承载更宽工作组', async () => {
  const bundle = await loadBundle(fixtures);
  const src = `group width 8
view scratch [0:12] shared
store scratch[lane] input[lane]
barrier all
emit scratch[lane]`;
  const spec = { input: [1, 2, 3, 4, 5, 6, 7, 8], uniforms: { valid: 8 } };
  const target = compile(src, bundle.devices.large, spec);
  const result = run(target, spec, { seed: 1 });
  assert.ok(result.ok);
  assert.equal(result.outputs.length, 8);
});

test('设备容量不足时编译给出可定位错误而非执行期崩溃', async () => {
  const bundle = await loadBundle(fixtures);
  const src = `group width 4
view big [0:12] shared
store big[lane] input[lane]
barrier all
emit big[lane]`;
  assert.throws(
    () => compile(src, bundle.devices.small, { input: [1, 2, 3, 4], uniforms: { valid: 4 } }),
    e => e.diagnostics.some(d => d.code === 'E_SHARED_CAPACITY' && d.loc)
  );
});
