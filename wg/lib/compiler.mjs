// 主编译器：解析 -> 语义展平 -> 分歧分析 -> 竞态/顺序分析 -> 安全分析 -> 合法化。
// 输出 TargetProgram（目标片），或带可定位诊断的 CompileFailure。
import { parse } from './parser.mjs';
import { Source } from './source.mjs';
import { analyze } from './semantics.mjs';
import { analyzeRaces } from './races.mjs';
import { analyzeSafety } from './safety.mjs';
import { legalize } from './transforms.mjs';
import { analyzeBarrier } from './divergence.mjs';
import { CompileFailure, Diagnostic, DIAG } from './diag.mjs';
import { unparse } from './util.mjs';

export function compile(sourceTextOrSource, device, inputSpec = null, opts = {}) {
  const source = sourceTextOrSource instanceof Source ? sourceTextOrSource : new Source(sourceTextOrSource, opts.file ?? '<string>');
  const deviceNorm = normalizeDevice(device);

  let ast;
  try {
    ast = parse(source);
  } catch (e) {
    throw new CompileFailure([new Diagnostic(e.code ?? DIAG.E_PARSE, 'error', e.message, e.loc ?? null)]);
  }

  const { ctx, ops, width } = analyze(ast, deviceNorm, inputSpec);

  // 屏障结构完整性：所有屏障静态点的分析。
  const barrierSummaries = ops.filter(o => o.kind === 'barrier').map(b => analyzeBarrier(b, width, ctx));

  const raceResult = analyzeRaces(ops, width, ctx);
  const safetyResult = analyzeSafety(ops, ctx, inputSpec);
  const legal = legalize(ops, width, ctx, deviceNorm);

  const diagnostics = [
    ...ctx.diagnostics,
    ...raceResult.diagnostics,
    ...safetyResult.diagnostics,
    ...legal.diagnostics
  ];

  const target = {
    kind: 'TargetProgram',
    source: source.file,
    device: deviceNorm,
    width,
    views: [...ctx.views.values()].map(v => ({ name: v.name, lo: v.lo, hi: v.hi, capacity: v.capacity })),
    uniforms: [...ctx.uniforms.entries()].map(([name, u]) => ({ name, expr: u.expr, loc: u.loc })),
    lets: [...ctx.lets.entries()].map(([name, u]) => ({ name, expr: u.expr, loc: u.loc })),
    ops: legal.ops,
    barriers: legal.barrierSummaries.map(s => ({
      barrierId: s.barrierId,
      kind: s.kind,
      structuralUniform: s.structuralUniform,
      fullCond: s.fullCond,
      divergeCond: s.divergeCond,
      emptyCond: s.emptyCond,
      fullCondText: s.fullCond ? unparse(s.fullCond) : 'true',
      divergeCondText: s.divergeCond ? unparse(s.divergeCond) : 'false',
      emptyCondText: s.emptyCond ? unparse(s.emptyCond) : 'false',
      perLane: s.perLaneText,
      unresolved: s.unresolved,
      loc: s.loc,
      legalization: legal.ops.find(o => o.kind === 'barrier' && o.barrierId === s.barrierId)?.legalization
    })),
    transforms: legal.transforms,
    deferredChecks: safetyResult.deferred,
    diagnostics
  };

  const errors = diagnostics.filter(d => d.level === 'error');
  if (errors.length && !opts.allowErrors) {
    throw new CompileFailure(diagnostics);
  }
  return target;
}

function normalizeDevice(d) {
  return {
    name: d.name ?? 'device',
    group: d.group ?? d.width ?? 4,
    sharedSlots: d.sharedSlots ?? d.shared ?? 0,
    barriers: d.barriers ?? ['all'],
    capabilities: d.capabilities ?? {}
  };
}

export { CompileFailure, Diagnostic, DIAG };
