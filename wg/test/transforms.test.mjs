import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { Source } from '../lib/source.mjs';
import { compile } from '../index.mjs';

const small = { name: 'small', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: {} };
const here = dirname(fileURLToPath(import.meta.url));
const examples = join(here, '..', 'examples');

test('屏障前无同阶段写时选择 hoist 重排而非纯同步', () => {
  const dev = { name: 'd', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: { hoist: true, pureSync: false } };
  const src = `group width 4
view t [0:4] shared
if lane < valid { barrier all }
store t[lane] input[lane]
barrier all
emit t[lane]`;
  const t = compile(new Source(src), dev, { input: [1, 2, 3, null], uniforms: { valid: 3 } }, { allowErrors: true });
  assert.equal(t.barriers[0].legalization.mode, 'hoist');
  assert.ok(t.transforms.some(x => x.code === 'T_BARRIER_HOIST'));
  assert.deepEqual(t.diagnostics.filter(d => d.level === 'error').map(d => d.code), []);
});

test('纯同步被禁用且无法提升时给出可定位不可编译范围', () => {
  const dev = { name: 'locked', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: { hoist: false, pureSync: false } };
  const src = `group width 4
view t [0:4] shared
if lane < valid { store t[lane] input[lane] } else { exit }
barrier all
emit t[0]`;
  assert.throws(
    () => compile(new Source(src), dev, { input: [1, 2, 3, null], uniforms: { valid: 3 } }),
    e => e.diagnostics.some(d => d.code === 'E_BARRIER_DIVERGED' && d.loc)
  );
});

test('示例规程 edge.wgl 可编译为纯同步目标片', async () => {
  const src = await readFile(join(examples, 'edge.wgl'), 'utf8');
  const data = JSON.parse(await readFile(join(examples, 'edge.json'), 'utf8'));
  const t = compile(new Source(src), data.devices.small, { ...data.cases[0], uniforms: { valid: data.cases[0].valid } });
  assert.equal(t.barriers[0].legalization.mode, 'pure-sync');
});

test('示例反例 race-no-barrier.wgl 不可编译', async () => {
  const src = await readFile(join(examples, 'race-no-barrier.wgl'), 'utf8');
  const data = JSON.parse(await readFile(join(examples, 'race-no-barrier.json'), 'utf8'));
  assert.throws(
    () => compile(new Source(src), data.devices.small, null),
    e => e.diagnostics.some(d => d.code === 'E_RACE_RW')
  );
});

test('多视图流水线容量核算与合法化', async () => {
  const src = await readFile(join(examples, 'pipeline.wgl'), 'utf8');
  const data = JSON.parse(await readFile(join(examples, 'pipeline.json'), 'utf8'));
  const t = compile(new Source(src), data.devices.large, { ...data.cases[0], uniforms: { valid: 4 } });
  assert.equal(t.views.reduce((n, v) => n + v.capacity, 0), 12);
  assert.ok(t.barriers.every(b => b.legalization.mode === 'structural'));
});
