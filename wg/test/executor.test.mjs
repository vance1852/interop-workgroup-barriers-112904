import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../lib/source.mjs';
import { compile, run, traceReport, summarizeTrace, compareWithFieldTrace } from '../index.mjs';

const small = { name: 'small', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: {} };

function build(src, device, inputSpec) {
  return compile(new Source(src), device, inputSpec);
}

test('部分覆盖：无数据 lane 参与纯同步但不触碰共享槽', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit sum tmp[0:valid] }`;
  const target = build(src, small, { input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } });
  const result = run(target, { input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } }, { seed: 7 });
  assert.ok(result.ok);
  // 屏障集齐四条 lane。
  const passed = result.events.find(e => e.kind === 'barrier' && e.state === 'passed');
  assert.deepEqual(passed.reach, [0, 1, 2, 3]);
  // lane3 没有任何 store，且对失效槽零访问。
  assert.equal(result.events.some(e => e.kind === 'store' && e.lane === 3), false);
  const skips3 = result.events.filter(e => (e.kind === 'skip') && e.lane === 3);
  assert.ok(skips3.length >= 1);
  // 共享槽 3 保持空（未写入无效数据）。
  assert.equal(result.sharedSnapshot.tmp[3], null);
  // 取走结果只来自活跃 lane，且值正确。
  const emits = result.outputs.map(o => o.value);
  assert.deepEqual([...new Set(emits)], [13]);
  assert.equal(result.outputs.length, 3);
});

test('全覆盖用例四条 lane 都读写，sum 正确', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit sum tmp[0:valid] }`;
  const spec = { input: [1, 5, 7, 2], uniforms: { valid: 4 } };
  const target = build(src, small, spec);
  const result = run(target, spec, { seed: 11 });
  assert.ok(result.ok);
  assert.equal(result.outputs.length, 4);
  assert.deepEqual([...new Set(result.outputs.map(o => o.value))], [15]);
});

test('无屏障的跨 lane 写后读在随机交错下产生 stale 可见性事件', () => {
  // 故意构造：lane0 写 tmp[0]，lane1 读 tmp[0]，中间无屏障。
  const src = `group width 4
view tmp [0:4] shared
if lane == 0 { store tmp[0] input[0] }
if lane == 1 { emit tmp[0] }`;
  const spec = { input: [9, 0, 0, 0], uniforms: { valid: 4 } };
  // 该程序编译期就应报竞态；用 allowErrors 取目标片做执行演示。
  const target = compile(new Source(src), small, spec, { allowErrors: true });
  // 多 seed 下，读者要么读到未初始化，要么读到同 phase 的 stale 写——二者都不是可见值。
  let sawBadVisibility = false;
  for (let seed = 1; seed <= 30; seed++) {
    const r = run(target, spec, { seed });
    const vis = r.events.filter(e => e.kind === 'visibility');
    if (vis.some(v => v.status === 'stale' || v.status === 'uninitialized')) sawBadVisibility = true;
  }
  assert.ok(sawBadVisibility, '无屏障跨 lane 读必须能被轨迹捕获为 stale/uninitialized');
});

test('事件序列区分 barrier / 真实读写 / 外部取走三类', () => {
  const src = `group width 4
view tmp [0:4] shared
store tmp[lane] input[lane]
barrier all
emit tmp[lane]`;
  const spec = { input: [1, 2, 3, 4], uniforms: { valid: 4 } };
  const target = build(src, small, spec);
  const result = run(target, spec, { seed: 3 });
  const kinds = new Set(result.events.map(e => e.kind));
  assert.ok(kinds.has('barrier'));
  assert.ok(kinds.has('store'));
  assert.ok(kinds.has('emit'));
  // store 携带 writePhase，emit 携带 readCount，可审计。
  assert.ok(result.events.every(e => e.kind !== 'store' || Number.isInteger(e.writePhase)));
});

test('读取失效输入槽被执行器拦截为错误而非写入脏数据', () => {
  const src = `group width 4
view tmp [0:4] shared
store tmp[lane] input[lane]
barrier all
emit tmp[lane]`;
  const spec = { input: [1, 2, 3, null], inactiveSlice: [3, 4], uniforms: { valid: 4 } };
  const target = compile(new Source(src), small, spec, { allowErrors: true });
  const result = run(target, spec, { seed: 5 });
  assert.ok(result.events.some(e => e.kind === 'error' && (e.code === 'E_NULL_INPUT' || e.code === 'E_INACTIVE_ACCESS')));
});

test('轨迹报告列出同期活跃者、可见性与尚需验证条件', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit sum tmp[0:valid] }`;
  const spec = { id: 'edge', input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } };
  const target = build(src, small, spec);
  const result = run(target, spec, { seed: 7 });
  const report = traceReport(target, result, spec);
  assert.match(report.text, /同期活跃者/);
  assert.match(report.text, /可见性/);
  assert.match(report.text, /尚需验证的条件/);
  assert.ok(report.pending.length >= 1, '分歧条件应被列为待验证');
  const summary = summarizeTrace(result);
  assert.deepEqual(summary.barriers[0].passed, [0, 1, 2, 3]);
});

test('与外部实测轨迹对照：识别旧规程部分到达与修复后全到达', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all
if lane < valid { emit sum tmp[0:valid] }`;
  const spec = { id: 'edge', input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } };
  const target = build(src, small, spec);
  const result = run(target, spec, { seed: 7 });
  const fieldTraces = [{ case: 'edge', barrier: 1, reach: [0, 1, 2], state: 'waiting' }];
  const cmp = compareWithFieldTrace(target, result, fieldTraces);
  assert.equal(cmp[0].fieldReach.length, 3);
  assert.equal(cmp[0].syntheticReach.length, 4);
  assert.match(cmp[0].note, /纯同步/);
});

test('随机交错不改变合法程序的最终输出（确定性结果）', () => {
  const src = `group width 4
view tmp [0:4] shared
store tmp[lane] input[lane]
barrier all
emit tmp[lane]`;
  const spec = { input: [1, 2, 3, 4], uniforms: { valid: 4 } };
  const target = build(src, small, spec);
  const ref = run(target, spec, { seed: 1 }).outputs.map(o => o.value).sort();
  for (let seed = 2; seed < 12; seed++) {
    const got = run(target, spec, { seed }).outputs.map(o => o.value).sort();
    assert.deepEqual(got, ref);
  }
});
