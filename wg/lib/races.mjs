// 屏障区间（phase）内的共享内存顺序分析。
// 每个 phase 是两次屏障之间的直线段。同 phase 内：
//   - 同一 lane 的访问保持程序序；
//   - 不同 lane 之间没有顺序保证，跨 lane 写后读/写后写都是未确定顺序；
// 跨 phase 的访问由屏障建立可见性，合法。
// 索引按 const / affine(a*lane+b) / symbolic 分类，判定是否可能在不同 lane 下别名到同一槽。
import { classifyIndex, exprKey, mayAliasAcrossLanes, unparse } from './util.mjs';
import { DIAG, Diagnostic } from './diag.mjs';
import { substituteLane } from './divergence.mjs';

function collectViewAccesses(op) {
  // 返回该指令涉及的共享视图访问：[{access:'store'|'read', view, indexExpr, loc}]
  if (op.kind === 'store') {
    return [{ access: 'store', view: op.view, indexExpr: op.index, loc: op.loc }].concat(
      collectExprReads(op.value)
    );
  }
  if (op.kind === 'emit') return collectExprReads(op.value);
  return [];
}

function collectExprReads(expr) {
  const out = [];
  const walk = e => {
    if (!e || typeof e !== 'object') return;
    if (e.kind === 'index') out.push({ access: 'read', view: e.view, indexExpr: e.index, loc: e.loc });
    if (e.kind === 'sum') {
      // 区间归约读 [lo,hi)，记录边界表达式供分析。
      out.push({ access: 'read-range', view: e.view, lo: e.lo, hi: e.hi, loc: e.loc });
    }
    for (const key of ['arg', 'left', 'right', 'index', 'lo', 'hi', 'value', 'cond']) {
      if (e[key] && typeof e[key] === 'object') walk(e[key]);
    }
  };
  walk(expr);
  return out;
}

// 谓词合取项拆分（仅顶层 &&），用于判断两个谓词是否结构性互斥。
function conjuncts(pred) {
  if (!pred) return [];
  if (pred.kind === 'bin' && pred.op === '&&') return [...conjuncts(pred.left), ...conjuncts(pred.right)];
  return [pred];
}

function negationKey(e) {
  if (e.kind === 'un' && e.op === '!') return exprKey(e.arg);
  return null;
}

// 两个不同 lane 上的谓词是否可能同时成立。
// 返回 true 表示可能冲突（保守），false 表示结构性互斥。
function predsMayBothHold(p1, p2, width) {
  const c1 = conjuncts(p1).map(exprKey);
  const c2 = new Set(conjuncts(p2).map(exprKey));
  for (const c of conjuncts(p1)) {
    const nk = negationKey(c);
    if (nk && c2.has(nk)) return false;
  }
  // 检查 lane 边界互斥，如 lane<valid 与 lane>=valid 形式。
  // 小宽度枚举：若对所有不同 lane 组合都有互斥字面量，则无冲突。
  let anyPair = false;
  for (let a = 0; a < width; a++) {
    for (let b = 0; b < width; b++) {
      if (a === b) continue;
      const pa = new Set(conjuncts(substituteLane(p1, 'lane', a)).map(exprKey));
      const pbList = conjuncts(substituteLane(p2, 'lane', b)).map(exprKey);
      let conflict = true;
      for (const c of pbList) {
        if (pa.has('!' + c) || pa.has(negOf(c))) { conflict = false; break; }
      }
      if (conflict) anyPair = true;
    }
  }
  return anyPair || width === 0;
}

function negOf(key) {
  return key.startsWith('!') ? key.slice(1) : '!' + key;
}

function pointMayAlias(a, b, width) {
  if (a.access === 'read-range' || b.access === 'read-range') return true; // 区间保守处理
  const i1 = classifyIndex(a.indexExpr);
  const i2 = classifyIndex(b.indexExpr);
  return mayAliasAcrossLanes(i1, i2, width);
}

export function analyzeRaces(ops, width, ctx) {
  const diagnostics = [];
  const findings = [];

  // 按 phase 分组（barrier 指令自身分段）。
  const phases = new Map();
  for (const op of ops) {
    if (op.kind === 'barrier') continue;
    if (!phases.has(op.phase)) phases.set(op.phase, []);
    phases.get(op.phase).push(op);
  }

  for (const [phase, group] of [...phases.entries()].sort((a, b) => a[0] - b[0])) {
    const accesses = [];
    for (const op of group) {
      for (const a of collectViewAccesses(op)) {
        accesses.push({ ...a, opId: op.id, pred: op.pred, phase, opKind: op.kind });
      }
    }

    for (let i = 0; i < accesses.length; i++) {
      for (let j = i + 1; j < accesses.length; j++) {
        const a = accesses[i];
        const b = accesses[j];
        if (a.view !== b.view) continue;
        if (a.access === 'read' && b.access === 'read') continue;
        if (!pointMayAlias(a, b, width)) continue;
        if (!predsMayBothHold(a.pred, b.pred, width)) continue;

        const writes = [a, b].filter(x => x.access === 'store');
        const reads = [a, b].filter(x => x.access === 'read' || x.access === 'read-range');
        if (writes.length === 2) {
          findings.push(race(DIAG.E_WAW_RACE, 'error',
            `phase ${phase} 内不同工作项可能写同一共享槽 ${a.view}，写后写顺序未确定`, a, b));
        } else if (writes.length === 1 && reads.length === 1) {
          findings.push(race(DIAG.E_RACE_RW, 'error',
            `phase ${phase} 内共享槽 ${a.view} 存在跨工作项写后读，读者可能看到尚未对全组可见的值`, a, b));
        }
      }
    }
  }

  // 未初始化读取：某视图槽在任何 phase 都没有 store，却被 read/sum。
  const written = new Set();
  const maybeWritten = new Set();
  for (const op of ops) {
    if (op.kind === 'store') {
      const cls = classifyIndex(op.index);
      if (cls.t === 'const') written.add(`${op.view}:${cls.v}`);
      else for (const v of viewSlots(ctx, op.view)) maybeWritten.add(`${op.view}:${v}`);
    }
  }
  for (const op of ops) {
    if (op.kind !== 'emit' && op.kind !== 'store') continue;
    for (const r of collectExprReads(op.kind === 'store' ? op.value : op.value)) {
      const view = ctx.views.get(r.view);
      if (!view) continue;
      if (r.access === 'read-range') {
        for (let s = view.lo; s < view.hi; s++) {
          if (!written.has(`${r.view}:${s}`) && !maybeWritten.has(`${r.view}:${s}`)) {
            diagnostics.push(new Diagnostic(DIAG.R_UNINITIALIZED_READ, 'warning',
              `归约读取的槽 ${r.view}[${s}] 在任何阶段都没有确定写入`, r.loc));
          }
        }
      } else {
        const cls = classifyIndex(r.indexExpr);
        if (cls.t === 'const' && !written.has(`${r.view}:${cls.v}`) && !maybeWritten.has(`${r.view}:${cls.v}`)) {
          diagnostics.push(new Diagnostic(DIAG.R_UNINITIALIZED_READ, 'warning',
            `读取的槽 ${r.view}[${cls.v}] 在任何阶段都没有确定写入`, r.loc));
        }
      }
    }
  }

  for (const f of findings) diagnostics.push(f);
  return { diagnostics, findings };
}

function viewSlots(ctx, viewName) {
  const v = ctx.views.get(viewName);
  if (!v) return [];
  return Array.from({ length: v.hi - v.lo }, (_, i) => v.lo + i);
}

function race(code, level, message, a, b) {
  return new Diagnostic(code, level, message, a.loc, [
    { message: `另一处访问（phase ${b.phase}，${b.access}，谓词 ${b.pred ? unparse(b.pred) : '真'}）`, loc: b.loc }
  ]);
}
