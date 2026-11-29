// 语义分析与谓词化：把嵌套词法作用域的 AST 展平成带条件的指令序列，
// 同时收集每个 work-item 在每一点上的活跃条件、退出条件和数据依赖。
//
// 关键概念：
//   pred: 该指令对某个 lane 实际执行所需的条件表达式（组内可因 lane/数据而异）
//   uniformPred: 全组一致条件（只引用 uniform/字面量，不引用 lane 或视图数据）
//   exitPred: lane 已提前结束的条件
import { andExpr, trueExpr, tryConst, unparse } from './util.mjs';
import { DIAG, Diagnostic } from './diag.mjs';

export const LANE = 'lane';

// 收集变量绑定信息：uniform（组一致）、let（lane 局部，可能数据相关）、内建。
export function analyze(ast, device, inputSpec = null) {
  const ctx = {
    device,
    width: null,
    views: new Map(),      // name -> {name, lo, hi, loc, capacity}
    uniforms: new Map(),   // name -> {expr, loc}
    lets: new Map(),       // name -> {expr, loc}
    stages: new Map(),
    diagnostics: [],
    nextOpId: 0,
    nextBarrierId: 0
  };

  // 输入规格注入的组一致量（如 valid）登记为 uniform，使分歧分析可静态判定。
  if (inputSpec?.uniforms) {
    for (const [name, value] of Object.entries(inputSpec.uniforms)) {
      if (!ctx.uniforms.has(name)) {
        ctx.uniforms.set(name, { expr: { kind: 'num', value, loc: null }, loc: null, injected: true });
      }
    }
  }

  for (const node of ast.body) {
    if (node.kind === 'group') {
      if (ctx.width !== null) ctx.diagnostics.push(new Diagnostic(DIAG.E_PARSE, 'error', 'group width 只能声明一次', node.loc));
      ctx.width = node.width;
    } else if (node.kind === 'view') {
      if (ctx.views.has(node.name)) ctx.diagnostics.push(new Diagnostic(DIAG.E_UNDECLARED, 'error', `视图 ${node.name} 重复声明`, node.loc));
      ctx.views.set(node.name, { name: node.name, lo: node.lo, hi: node.hi, loc: node.loc, capacity: node.hi - node.lo });
    } else if (node.kind === 'uniform') {
      ctx.uniforms.set(node.name, { expr: node.value, loc: node.loc });
    } else if (node.kind === 'let') {
      ctx.lets.set(node.name, { expr: node.value, loc: node.loc });
    } else if (node.kind === 'stage') {
      ctx.stages.set(node.name, node);
    }
  }

  if (ctx.width === null) {
    ctx.diagnostics.push(new Diagnostic(DIAG.E_GROUP_WIDTH, 'error', '缺少 group width 声明', ast.loc));
    ctx.width = device.group;
  }
  if (ctx.width > device.group) {
    ctx.diagnostics.push(new Diagnostic(DIAG.E_GROUP_WIDTH, 'error',
      `程序要求组宽 ${ctx.width}，超过设备 ${device.name ?? ''} 支持的 ${device.group}`, ast.loc));
  }

  // 共享容量约束：所有视图槽位之和不得超过设备共享容量。
  let totalShared = 0;
  for (const v of ctx.views.values()) totalShared += v.capacity;
  if (totalShared > device.sharedSlots) {
    const first = [...ctx.views.values()][0].loc;
    ctx.diagnostics.push(new Diagnostic(DIAG.E_SHARED_CAPACITY, 'error',
      `视图共需 ${totalShared} 个共享槽，超过设备容量 ${device.sharedSlots}`, first));
  }

  // 展平指令。
  const ops = [];
  const state = {
    pred: null,       // 当前词法条件（null = 全真）
    exitPred: null,   // 当前已退出条件
    phase: 0
  };
  flattenBlock(ast.body, ctx, state, ops);

  return { ctx, ops, width: ctx.width };
}

function flattenBlock(nodes, ctx, state, ops) {
  for (const node of nodes) flattenNode(node, ctx, state, ops);
}

function freshId(ctx, prefix) {
  ctx.nextOpId += 1;
  return `${prefix}${ctx.nextOpId}`;
}

function flattenNode(node, ctx, state, ops) {
  switch (node.kind) {
    case 'group':
    case 'view':
    case 'uniform':
    case 'let':
      return; // 声明已在 analyze 处理
    case 'stage':
      return; // 命名阶段在调用点内联
    case 'if':
      return flattenIf(node, ctx, state, ops);
    case 'store':
      return flattenStore(node, ctx, state, ops);
    case 'barrier':
      return flattenBarrier(node, ctx, state, ops);
    case 'emit':
      return flattenEmit(node, ctx, state, ops);
    case 'exit':
      // exit: 在当前条件下，把退出条件并进来。
      state.exitPred = andExpr(state.exitPred, effectivePred(state));
      ops.push({ id: freshId(ctx, 'op'), kind: 'exit', pred: clone(state.pred), exitPred: clone(state.exitPred), loc: node.loc, phase: state.phase });
      return;
    default:
      ctx.diagnostics.push(new Diagnostic(DIAG.E_PARSE, 'error', `无法编译的语句 ${node.kind}`, node.loc));
  }
}

function effectivePred(state) {
  return state.pred;
}

function flattenIf(node, ctx, state, ops) {
  const outer = state.pred;
  const thenPred = andExpr(outer, node.cond);
  const saved = state.pred;
  state.pred = thenPred;
  flattenBlock(node.then, ctx, state, ops);
  state.pred = saved;
  if (node.else) {
    const elsePred = andExpr(outer, { kind: 'un', op: '!', arg: node.cond, loc: node.cond.loc });
    state.pred = elsePred;
    flattenBlock(node.else, ctx, state, ops);
    state.pred = saved;
  }
}

function flattenStore(node, ctx, state, ops) {
  const viewName = node.target.view;
  if (!ctx.views.has(viewName) && viewName !== 'input') {
    ctx.diagnostics.push(new Diagnostic(DIAG.E_UNDECLARED, 'error', `未声明的视图 ${viewName}`, node.target.loc));
  }
  ops.push({
    id: freshId(ctx, 'op'),
    kind: 'store',
    view: viewName,
    index: node.target.index,
    value: node.value,
    pred: clone(state.pred),
    exitPred: clone(state.exitPred),
    loc: node.loc,
    phase: state.phase
  });
}

function flattenBarrier(node, ctx, state, ops) {
  ctx.nextBarrierId += 1;
  ops.push({
    id: freshId(ctx, 'op'),
    kind: 'barrier',
    barrierKind: node.barrierKind,
    barrierId: ctx.nextBarrierId,
    pred: clone(state.pred),       // 词法上到达屏障所需条件
    exitPred: clone(state.exitPred),
    loc: node.loc,
    phase: state.phase
  });
  state.phase += 1;
}

function flattenEmit(node, ctx, state, ops) {
  ops.push({
    id: freshId(ctx, 'op'),
    kind: 'emit',
    value: node.value,
    pred: clone(state.pred),
    exitPred: clone(state.exitPred),
    loc: node.loc,
    phase: state.phase
  });
}

function clone(e) {
  return e ? JSON.parse(JSON.stringify(e)) : null;
}

// 判断表达式是否组一致（uniform）：不引用 lane、不引用视图索引/load，只引用 uniform/字面量/算术。
export function isUniformExpr(expr, ctx) {
  if (!expr) return true;
  switch (expr.kind) {
    case 'num': return true;
    case 'var':
      if (expr.name === LANE) return false;
      if (ctx.uniforms.has(expr.name)) return true;
      if (ctx.lets.has(expr.name)) return isUniformExpr(ctx.lets.get(expr.name).expr, ctx);
      return false; // 未知变量按非一致保守处理
    case 'un': return isUniformExpr(expr.arg, ctx);
    case 'bin': return isUniformExpr(expr.left, ctx) && isUniformExpr(expr.right, ctx);
    case 'index': return false;
    case 'load': return false;
    case 'sum': return false;
    default: return false;
  }
}

// 条件是否可能因 lane 而异（用于分歧分析）。
export function predMayDiverge(pred, ctx) {
  if (!pred) return false;
  return !isUniformExpr(pred, ctx);
}

export { unparse, tryConst };
