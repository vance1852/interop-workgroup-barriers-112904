// 包入口：导出语言、编译器、执行器、分析与导入能力。
export { Source } from './lib/source.mjs';
export { parse } from './lib/parser.mjs';
export { tokenize } from './lib/lexer.mjs';
export { compile, CompileFailure, Diagnostic, DIAG } from './lib/compiler.mjs';
export { run } from './lib/executor.mjs';
export { evalExpr, evalPred, EvalError } from './lib/evaluator.mjs';
export { analyzeBarrier, concreteReach, reachExprForLane, substituteLane, unresolvedSymbols } from './lib/divergence.mjs';
export { analyzeRaces } from './lib/races.mjs';
export { analyzeSafety } from './lib/safety.mjs';
export { legalize } from './lib/transforms.mjs';
export { loadBundle, adaptBundle, toInputSpec } from './lib/loader.mjs';
export { traceReport, summarizeTrace, verifyConditions, compareWithFieldTrace } from './lib/trace.mjs';
