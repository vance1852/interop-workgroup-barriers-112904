// 纯工具：表达式规范化、索引分类、常量折叠、确定性随机数。

// 把表达式还原为规范文本，同时用作结构相等的键（忽略 loc）。
export function unparse(e) {
  if (!e || typeof e !== 'object') return String(e);
  switch (e.kind) {
    case 'num': return String(e.value);
    case 'var': return e.name;
    case 'un': return `${e.op}${unparseParen(e.arg, 1)}`;
    case 'bin': return `${unparseParen(e.left, e.op)} ${e.op} ${unparseParen(e.right, e.op)}`;
    case 'index': return `${e.view}[${unparse(e.index)}]`;
    case 'sum': return `sum ${e.view}[${unparse(e.lo)}:${unparse(e.hi)}]`;
    default: throw new Error('未知表达式 ' + e.kind);
  }
}

const PREC = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };

function unparseParen(child, parentOp) {
  if (child.kind === 'bin' && PREC[child.op] < PREC[parentOp]) return `(${unparse(child)})`;
  if (child.kind === 'un') return `(${unparse(child)})`;
  return unparse(child);
}

export function exprKey(e) {
  return unparse(e);
}

// 尝试在仅含字面量的环境下常量折叠；env 可注入编译期已知的统一量。
export function tryConst(e, env = {}) {
  if (!e) return null;
  switch (e.kind) {
    case 'num': return e.value;
    case 'var': return Number.isFinite(env[e.name]) ? env[e.name] : null;
    case 'un': {
      const v = tryConst(e.arg, env);
      if (v === null) return null;
      return e.op === '-' ? -v : e.op === '!' ? (v ? 0 : 1) : null;
    }
    case 'bin': {
      const l = tryConst(e.left, env);
      const r = tryConst(e.right, env);
      if (l === null || r === null) return null;
      switch (e.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return Math.trunc(l / r);
        case '%': return l % r;
        case '<': return l < r ? 1 : 0;
        case '<=': return l <= r ? 1 : 0;
        case '>': return l > r ? 1 : 0;
        case '>=': return l >= r ? 1 : 0;
        case '==': return l === r ? 1 : 0;
        case '!=': return l !== r ? 1 : 0;
        case '&&': return l && r ? 1 : 0;
        case '||': return l || r ? 1 : 0;
        default: return null;
      }
    }
    default: return null;
  }
}

// 索引分类：
//  {t:'const', v}             与 lane 无关的常量
//  {t:'affine', a, b}         a*lane+b
//  {t:'symbolic'}             其它（数据相关等，按可能别名保守处理）
export function classifyIndex(expr, laneName = 'lane') {
  const c = tryConst(expr);
  if (c !== null) return { t: 'const', v: c };
  const aff = asAffine(expr, laneName);
  if (aff) return { t: 'affine', a: aff.a, b: aff.b };
  return { t: 'symbolic' };
}

function asAffine(expr, laneName) {
  if (!expr) return null;
  if (expr.kind === 'var' && expr.name === laneName) return { a: 1, b: 0 };
  if (expr.kind === 'num') return { a: 0, b: expr.value };
  if (expr.kind === 'un' && expr.op === '-') {
    const inner = asAffine(expr.arg, laneName);
    return inner && { a: -inner.a, b: -inner.b };
  }
  if (expr.kind === 'bin') {
    const L = asAffine(expr.left, laneName);
    const R = asAffine(expr.right, laneName);
    if (L && R) {
      if (expr.op === '+' || expr.op === '-') {
        const s = expr.op === '+' ? 1 : -1;
        return { a: L.a + s * R.a, b: L.b + s * R.b };
      }
      if (expr.op === '*') {
        if (L.a === 0) return { a: L.b * R.a, b: L.b * R.b };
        if (R.a === 0) return { a: R.b * L.a, b: R.b * L.b };
      }
    }
  }
  return null;
}

// 判断两个索引在宽度 width 的组内是否可能被不同 lane 访问到同一槽。
export function mayAliasAcrossLanes(i1, i2, width) {
  if (i1.t === 'const' && i2.t === 'const') return i1.v === i2.v;
  if (i1.t === 'symbolic' || i2.t === 'symbolic') return true;
  const inRange = l => Number.isInteger(l) && l >= 0 && l < width;
  if (i1.t === 'const' && i2.t === 'affine') {
    if (i2.a === 0) return i2.b === i1.v;
    return inRange((i1.v - i2.b) / i2.a);
  }
  if (i2.t === 'const' && i1.t === 'affine') {
    if (i1.a === 0) return i1.b === i2.v;
    return inRange((i2.v - i1.b) / i1.a);
  }
  // 两个 affine：同系数同偏移意味着同一单射函数，不同 lane 不会撞槽。
  if (i1.a === i2.a && i1.b === i2.b && i1.a !== 0) return false;
  // 小宽度下枚举求交，保持精确。
  for (let l1 = 0; l1 < width; l1++) {
    for (let l2 = 0; l2 < width; l2++) {
      if (l1 === l2) continue;
      if (i1.a * l1 + i1.b === i2.a * l2 + i2.b) return true;
    }
  }
  return false;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(n, rand) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function trueExpr(loc) {
  return { kind: 'num', value: 1, loc };
}

export function andExpr(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { kind: 'bin', op: '&&', left: a, right: b, loc: a.loc };
}

// 布尔/算术规范化：消除双重否定、常量吸收、比较反转，便于报告与结构比较。
export function simplify(e) {
  if (!e || typeof e !== 'object') return e;
  switch (e.kind) {
    case 'num':
    case 'var':
      return e;
    case 'un': {
      const arg = simplify(e.arg);
      if (e.op === '!' && arg.kind === 'un' && arg.op === '!') return arg.arg;
      if (e.op === '!' && arg.kind === 'bin') {
        const inv = { '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>', '&&': '||', '||': '&&' };
        if (inv[arg.op]) {
          if (arg.op === '&&' || arg.op === '||') {
            const op2 = arg.op === '&&' ? '||' : '&&';
            return simplify({ kind: 'bin', op: op2, left: { kind: 'un', op: '!', arg: arg.left, loc: e.loc }, right: { kind: 'un', op: '!', arg: arg.right, loc: e.loc }, loc: e.loc });
          }
          return { kind: 'bin', op: inv[arg.op], left: arg.left, right: arg.right, loc: e.loc };
        }
      }
      const c = tryConst({ kind: 'un', op: e.op, arg });
      if (c !== null) return { kind: 'num', value: c, loc: e.loc };
      return { ...e, arg };
    }
    case 'bin': {
      const left = simplify(e.left);
      const right = simplify(e.right);
      const c = tryConst({ kind: 'bin', op: e.op, left, right });
      if (c !== null) return { kind: 'num', value: c, loc: e.loc };
      // 常量吸收
      if (e.op === '&&') {
        if (left.kind === 'num') return left.value ? right : left;
        if (right.kind === 'num') return right.value ? left : right;
      }
      if (e.op === '||') {
        if (left.kind === 'num') return left.value ? left : right;
        if (right.kind === 'num') return right.value ? right : left;
      }
      return { ...e, left, right };
    }
    default:
      return e;
  }
}
