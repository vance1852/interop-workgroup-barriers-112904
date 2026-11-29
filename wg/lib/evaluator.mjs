// 表达式求值：在给定环境（lane、uniform、let 绑定、视图快照）下求整数/布尔值。
// 视图读取返回 {value, uninitialized}；input 读取遇到 null 槽抛错（由调用方按诊断处理）。
import { DIAG } from './diag.mjs';

export class EvalError extends Error {
  constructor(code, message, loc) {
    super(message);
    this.code = code;
    this.loc = loc;
  }
}

export function evalExpr(expr, env) {
  switch (expr.kind) {
    case 'num':
      return expr.value;
    case 'var': {
      if (!(expr.name in env.vars)) throw new EvalError(DIAG.E_UNDECLARED, `未绑定的变量 ${expr.name}`, expr.loc);
      return env.vars[expr.name];
    }
    case 'un': {
      const v = evalExpr(expr.arg, env);
      return expr.op === '-' ? -v : v ? 0 : 1;
    }
    case 'bin':
      return evalBin(expr, env);
    case 'load':
      return evalLoad(expr, env);
    case 'index':
      return evalViewRead(expr.view, evalExpr(expr.index, env), expr.loc, env);
    case 'sum':
      return evalSum(expr, env);
    default:
      throw new EvalError(DIAG.E_PARSE, `无法求值的表达式 ${expr.kind}`, expr.loc);
  }
}

function evalBin(expr, env) {
  const l = evalExpr(expr.left, env);
  const r = evalExpr(expr.right, env);
  switch (expr.op) {
    case '+': return l + r;
    case '-': return l - r;
    case '*': return l * r;
    case '/': return Math.trunc(l / r);
    case '%': return l - Math.trunc(l / r) * r;
    case '<': return l < r ? 1 : 0;
    case '<=': return l <= r ? 1 : 0;
    case '>': return l > r ? 1 : 0;
    case '>=': return l >= r ? 1 : 0;
    case '==': return l === r ? 1 : 0;
    case '!=': return l !== r ? 1 : 0;
    case '&&': return (l && r) ? 1 : 0;
    case '||': return (l || r) ? 1 : 0;
    default: throw new EvalError(DIAG.E_PARSE, `未知运算符 ${expr.op}`, expr.loc);
  }
}

function evalLoad(expr, env) {
  const idx = evalExpr(expr.index, env);
  const channel = env.inputs[expr.channel];
  if (channel === undefined) throw new EvalError(DIAG.E_UNDECLARED, `缺少输入通道 ${expr.channel}`, expr.loc);
  if (idx < 0 || idx >= channel.length) {
    throw new EvalError(DIAG.E_INDEX_OUT_OF_BOUNDS, `输入槽 ${expr.channel}[${idx}] 越界（长度 ${channel.length}）`, expr.loc);
  }
  const v = channel[idx];
  if (v === null || v === undefined) {
    throw new EvalError(DIAG.E_NULL_INPUT, `输入槽 ${expr.channel}[${idx}] 没有映射（失效槽）`, expr.loc);
  }
  return v;
}

function evalViewRead(viewName, slot, loc, env) {
  const view = env.views[viewName];
  if (!view) throw new EvalError(DIAG.E_UNDECLARED, `未声明的视图 ${viewName}`, loc);
  if (slot < view.lo || slot >= view.hi) {
    throw new EvalError(DIAG.E_INDEX_OUT_OF_BOUNDS, `视图 ${viewName}[${slot}] 越界（区间 [${view.lo}:${view.hi}]）`, loc);
  }
  const cell = env.shared[viewName][slot - view.lo];
  if (env.onRead) env.onRead({ view: viewName, slot, cell, readerPhase: env.phase ?? 0 });
  if (cell === undefined) {
    // 未初始化读取：返回哨兵并记录，由执行器产生可见性事件。
    env.flags.uninitialized = true;
    env.flags.uninitializedSlot = { view: viewName, slot };
    return 0;
  }
  return cell.value;
}

function evalSum(expr, env) {
  const view = env.views[expr.view];
  if (!view) throw new EvalError(DIAG.E_UNDECLARED, `未声明的视图 ${expr.view}`, expr.loc);
  const lo = evalExpr(expr.lo, env);
  const hi = evalExpr(expr.hi, env);
  if (lo < view.lo || hi > view.hi || lo > hi) {
    throw new EvalError(DIAG.E_INDEX_OUT_OF_BOUNDS, `归约区间 ${expr.view}[${lo}:${hi}] 超出视图 [${view.lo}:${view.hi}]`, expr.loc);
  }
  let acc = 0;
  for (let s = lo; s < hi; s++) {
    const cell = env.shared[expr.view][s - view.lo];
    if (env.onRead) env.onRead({ view: expr.view, slot: s, cell, readerPhase: env.phase ?? 0 });
    if (cell === undefined) {
      env.flags.uninitialized = true;
      env.flags.uninitializedSlot = { view: expr.view, slot: s };
    } else {
      acc += cell.value;
    }
  }
  return acc;
}

// 仅做条件真假判断；未绑定变量按符号处理时由分析层走别的路径，这里要求可完全求值。
export function evalPred(pred, env) {
  if (!pred) return true;
  return evalExpr(pred, env) !== 0;
}
