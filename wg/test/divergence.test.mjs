import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../lib/source.mjs';
import { parse } from '../lib/parser.mjs';
import { analyze } from '../lib/semantics.mjs';
import { analyzeBarrier, reachExprForLane, substituteLane, concreteReach, unresolvedSymbols } from '../lib/divergence.mjs';
import { evalExpr } from '../lib/evaluator.mjs';
import { unparse, simplify } from '../lib/util.mjs';

const small = { name: 'small', group: 4, sharedSlots: 4, barriers: ['all'], capabilities: {} };

function barrierOf(src, inputSpec = { uniforms: { valid: 3 } }) {
  const { ctx, ops, width } = analyze(parse(new Source(src)), small, inputSpec);
  const bop = ops.find(o => o.kind === 'barrier');
  return { summary: analyzeBarrier(bop, width, ctx), ctx, bop, width };
}

test('lane 相关谓词被归纳为结构性分歧', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all`;
  const { summary } = barrierOf(src);
  assert.equal(summary.structuralUniform, false);
  assert.deepEqual(summary.perLaneText, ['0 < valid', '1 < valid', '2 < valid', '3 < valid']);
  assert.equal(summary.unresolved.length, 0, 'valid 是注入 uniform，不应算作未解析');
});

test('分歧条件在 valid=3 时为真、valid=4 时为假', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all`;
  const { summary } = barrierOf(src);
  const evalWith = valid => e => evalExpr(e, { vars: { valid }, inputs: {}, views: {}, shared: {}, flags: {} }) !== 0;
  assert.equal(evalWith(3)(summary.divergeCond), true);  // 部分到达 => 分歧
  assert.equal(evalWith(4)(summary.divergeCond), false); // 全到达 => 不分歧
  assert.equal(evalWith(0)(summary.divergeCond), false); // 全不到 => 不分歧
});

test('具体 uniform 下 concreteReach 给出实际到达 lane', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all`;
  const { bop, width } = barrierOf(src);
  const evalWith = valid => e => evalExpr(e, { vars: { valid }, inputs: {}, views: {}, shared: {}, flags: {} }) !== 0;
  assert.deepEqual(concreteReach(bop, width, evalWith(3)), [0, 1, 2]);
  assert.deepEqual(concreteReach(bop, width, evalWith(4)), [0, 1, 2, 3]);
  assert.deepEqual(concreteReach(bop, width, evalWith(0)), []);
});

test('组一致条件（不引用 lane）结构性不分歧', () => {
  const src = `group width 4
view tmp [0:4] shared
if mode == 1 { store tmp[lane] input[lane] }
barrier all
emit tmp[lane]`;
  const { summary } = barrierOf(src, { uniforms: { valid: 4, mode: 1 } });
  assert.equal(summary.structuralUniform, true);
});

test('substituteLane 把 lane 替换为字面量', () => {
  const e = { kind: 'bin', op: '<', left: { kind: 'var', name: 'lane' }, right: { kind: 'var', name: 'valid' } };
  const got = substituteLane(e, 'lane', 2);
  assert.equal(unparse(got), '2 < valid');
});

test('数据相关谓词收集到 unresolved 符号，留给轨迹验证', () => {
  // 屏障位于依赖共享视图读取的条件内 => 到达条件编译期不可判定。
  const src = `group width 4
view tmp [0:4] shared
store tmp[0] input[0]
if tmp[lane] > 0 { barrier all }
emit tmp[0]`;
  const { ctx, ops, width } = analyze(parse(new Source(src)), small, { uniforms: { valid: 4 } });
  const bop = ops.find(o => o.kind === 'barrier');
  const summary = analyzeBarrier(bop, width, ctx);
  assert.ok(summary.unresolved.length > 0, '视图数据依赖必须标记为未解析');
});

test('simplify 消除双重否定与常量吸收', () => {
  const e = { kind: 'un', op: '!', arg: { kind: 'un', op: '!', arg: { kind: 'var', name: 'x' } } };
  assert.equal(unparse(simplify(e)), 'x');
  const and = { kind: 'bin', op: '&&', left: { kind: 'num', value: 1 }, right: { kind: 'var', name: 'y' } };
  assert.equal(unparse(simplify(and)), 'y');
});

test('reachExpr 同时考虑词法谓词与 exit 谓词', () => {
  const src = `group width 4
view tmp [0:4] shared
if lane < valid { store tmp[lane] input[lane] } else { exit }
barrier all`;
  const { bop } = barrierOf(src);
  const r3 = reachExprForLane(bop, 'lane', 3);
  // lane3 到达条件应包含 !(3>=valid)（exit 否定）。
  assert.match(unparse(simplify(r3)), /valid/);
});
