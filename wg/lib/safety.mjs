// 静态索引安全：越界访问、向无映射槽（inactiveSlice / null 输入）的写入。
// 只做编译期可判定的部分；数据相关的索引留给执行器在轨迹中验证。
import { classifyIndex, tryConst } from './util.mjs';
import { DIAG, Diagnostic } from './diag.mjs';
import { substituteLane } from './divergence.mjs';
import { evalExpr } from './evaluator.mjs';

// 判定在给定 uniform 环境下，谓词对 lane l 是否恒为假（即该 lane 被结构性屏蔽）。
function predGuardsLane(pred, lane, valid) {
  if (!pred) return false; // 无条件 => 不保护
  if (valid === undefined) return false;
  try {
    const substituted = substituteLane(pred, 'lane', lane);
    const env = { vars: { lane, valid }, inputs: {}, views: {}, shared: {}, flags: {} };
    return evalExpr(substituted, env) === 0;
  } catch {
    return false; // 数据相关，无法证明
  }
}

export function analyzeSafety(ops, ctx, inputSpec) {
  const diagnostics = [];
  const deferred = []; // 编译期不可判定、需实测验证的访问

  for (const op of ops) {
    if (op.kind !== 'store') continue;
    const view = ctx.views.get(op.view);
    if (!view) continue;
    const cls = classifyIndex(op.index);

    if (cls.t === 'const') {
      if (cls.v < view.lo || cls.v >= view.hi) {
        diagnostics.push(new Diagnostic(DIAG.E_INDEX_OUT_OF_BOUNDS, 'error',
          `存储目标 ${op.view}[${cls.v}] 越出视图区间 [${view.lo}:${view.hi}]`, op.loc));
      }
    } else if (cls.t === 'affine') {
      // 对全部可能 lane 求值域。
      for (let l = 0; l < ctx.width; l++) {
        const slot = cls.a * l + cls.b;
        if (slot < view.lo || slot >= view.hi) {
          diagnostics.push(new Diagnostic(DIAG.E_INDEX_OUT_OF_BOUNDS, 'error',
            `lane ${l} 时存储目标 ${op.view}[${slot}] 越出视图区间 [${view.lo}:${view.hi}]`, op.loc));
          break;
        }
      }
    } else {
      deferred.push({ opId: op.id, reason: 'symbolic-index', loc: op.loc });
    }

    // 无映射槽：若输入规格给出 inactiveSlice，则 store 的值来自该区间即非法写入。
    // 关键：只要能证明 store 谓词在失效 lane 恒为假，就是合法的谓词保护，不报告。
    if (inputSpec?.inactiveSlice && op.value?.kind === 'load' && op.value.channel === 'input') {
      const idxCls = classifyIndex(op.value.index);
      const [lo, hi] = inputSpec.inactiveSlice;
      const valid = inputSpec.uniforms?.valid;
      if (idxCls.t === 'affine' || idxCls.t === 'const') {
        for (let l = 0; l < ctx.width; l++) {
          const slot = idxCls.t === 'const' ? idxCls.v : idxCls.a * l + idxCls.b;
          if (slot >= lo && slot < hi) {
            const guarded = predGuardsLane(op.pred, l, valid);
            if (!guarded) {
              diagnostics.push(new Diagnostic(DIAG.E_INACTIVE_ACCESS, 'error',
                `lane ${l} 可能读取无映射输入 input[${slot}]（inactiveSlice [${lo}:${hi}]），且无条件证明该 lane 被屏蔽`, op.loc));
            }
            break;
          }
        }
      }
    }
  }
  return { diagnostics, deferred };
}
