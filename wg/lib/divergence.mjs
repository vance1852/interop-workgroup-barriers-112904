// 分歧分析：在每个屏障静态点，求出各 lane 的到达条件，并归纳出
//   fullCond   全组到达的输入条件（不含 lane 的布尔表达式）
//   emptyCond  没有任何 lane 到达的条件
//   divergeCond 两者皆非——参与者分歧的输入条件
// 数据相关、编译期不可判定的谓词成分收集到 unresolved，留给实测轨迹验证。
import { andExpr, simplify, trueExpr, unparse } from './util.mjs';
import { isUniformExpr } from './semantics.mjs';

// 把表达式里的 lane 变量替换为字面量 l，返回新表达式。
export function substituteLane(expr, laneName, l) {
  if (!expr || typeof expr !== 'object') return expr;
  if (expr.kind === 'var' && expr.name === laneName) return { kind: 'num', value: l, loc: expr.loc };
  const copy = { ...expr };
  for (const key of ['arg', 'left', 'right', 'index', 'lo', 'hi', 'value', 'cond']) {
    if (expr[key] && typeof expr[key] === 'object') copy[key] = substituteLane(expr[key], laneName, l);
  }
  return copy;
}

function notExpr(e) {
  return { kind: 'un', op: '!', arg: e, loc: e.loc };
}

// 单个 lane 在屏障点的到达条件 = 词法谓词 AND NOT 退出谓词。
export function reachExprForLane(barrierOp, laneName, l) {
  const lexical = barrierOp.pred ? substituteLane(barrierOp.pred, laneName, l) : trueExpr(barrierOp.loc);
  const exited = barrierOp.exitPred ? substituteLane(barrierOp.exitPred, laneName, l) : null;
  return exited ? andExpr(lexical, notExpr(exited)) : lexical;
}

// 扫描谓词中引用的非 uniform 变量（数据相关），这些是编译期无法判定的部分。
export function unresolvedSymbols(expr, ctx, found = new Set()) {
  if (!expr || typeof expr !== 'object') return found;
  if (expr.kind === 'var') {
    if (expr.name !== 'lane' && !ctx.uniforms.has(expr.name)) found.add(expr.name);
  }
  if (expr.kind === 'index' || expr.kind === 'load' || expr.kind === 'sum') found.add(`<${expr.kind}:${expr.view ?? expr.channel ?? ''}>`);
  for (const key of ['arg', 'left', 'right', 'index', 'lo', 'hi', 'value', 'cond']) {
    if (expr[key] && typeof expr[key] === 'object') unresolvedSymbols(expr[key], ctx, found);
  }
  return found;
}

// 对一个屏障点做完整分歧归纳。
export function analyzeBarrier(barrierOp, width, ctx, laneName = 'lane') {
  const perLane = [];
  const unresolved = new Set();
  for (let l = 0; l < width; l++) {
    const r = reachExprForLane(barrierOp, laneName, l);
    perLane.push(r);
    for (const s of unresolvedSymbols(r, ctx)) unresolved.add(s);
  }

  // 全到达：所有 lane 条件的合取；无到达：所有 lane 条件否定的合取。
  let full = null;
  let empty = null;
  for (const r of perLane) {
    full = andExpr(full, r);
    empty = andExpr(empty, notExpr(r));
  }
  full = simplify(full);
  empty = simplify(empty);
  const diverge = simplify(andExpr(notExpr(full), notExpr(empty)));

  // 结构判定：若每 lane 的到达条件都与 lane 无关且彼此相同，则该点结构性不分歧。
  const keys = new Set(perLane.map(r => unparse(r)));
  const structuralUniform = keys.size === 1 && isUniformExpr(perLane[0], ctx);

  return {
    barrierId: barrierOp.barrierId,
    loc: barrierOp.loc,
    kind: barrierOp.barrierKind,
    perLaneReach: perLane,
    fullCond: full,
    emptyCond: empty,
    divergeCond: diverge,
    structuralUniform,
    unresolved: [...unresolved],
    // 条件文本，便于报告与轨迹对照。
    perLaneText: perLane.map(r => unparse(simplify(r)))
  };
}

// 在具体 uniform 环境下，枚举屏障的实际到达 lane 集合。
export function concreteReach(barrierOp, width, evalWithEnv, laneName = 'lane') {
  const reach = [];
  for (let l = 0; l < width; l++) {
    const r = reachExprForLane(barrierOp, laneName, l);
    if (evalWithEnv(r)) reach.push(l);
  }
  return reach;
}
