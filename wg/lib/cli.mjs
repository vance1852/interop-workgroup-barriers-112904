#!/usr/bin/env node
// 命令行：
//   wg compile <bundleDir> [--device small] [--case edge]
//   wg run     <bundleDir> [--device small] [--case edge] [--seed N]
//   wg trace   <bundleDir> [--device small] [--case edge]
//   wg check   <sourceFile> --device <jsonFile>      独立源码 + 设备规格
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { compile } from './compiler.mjs';
import { run } from './executor.mjs';
import { loadBundle, adaptBundle, toInputSpec } from './loader.mjs';
import { traceReport, compareWithFieldTrace } from './trace.mjs';
import { Source } from './source.mjs';
import { CompileFailure } from './diag.mjs';

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args.flags[key] = true;
      else { args.flags[key] = next; i++; }
    } else args._.push(a);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, target2] = args._;
  if (!cmd || ['help', '--help', '-h'].includes(cmd)) return usage();
  if (cmd === 'check') return doCheck(args);

  const bundle = await loadTarget(resolve(target2 ?? 'fixtures'), args.flags.data);
  const deviceName = args.flags.device ?? Object.keys(bundle.devices)[0];
  const device = bundle.devices[deviceName];
  if (!device) throw new Error(`设备 ${deviceName} 不存在，可选：${Object.keys(bundle.devices).join(', ')}`);

  const caseId = args.flags.case ?? bundle.cases[0]?.id;
  const c = bundle.cases.find(x => x.id === caseId) ?? bundle.cases[0];
  const inputSpec = c ? toInputSpec(c) : { input: [], uniforms: {} };

  const source = new Source(bundle.source, bundle.sourceFile);

  if (cmd === 'compile') return doCompile(source, device, inputSpec);
  if (cmd === 'run' || cmd === 'trace') return doRun(source, device, inputSpec, bundle, Number(args.flags.seed ?? 7), cmd === 'trace');
  usage();
}

// 支持两种布局：
//   1. 资料目录（含 program.txt + records.json）
//   2. 独立源码 .wgl（同名 .json 作为分块/设备资料；或用 --data 指定）
async function loadTarget(path, dataFlag) {
  if (extname(path) === '.wgl') {
    const source = await readFile(path, 'utf8');
    const dataPath = resolve(dataFlag ?? path.replace(/\.wgl$/, '.json'));
    const records = JSON.parse(await readFile(dataPath, 'utf8'));
    const b = adaptBundle(records, source);
    b.sourceFile = path;
    return b;
  }
  const b = await loadBundle(path);
  b.sourceFile = `${path}/program.txt`;
  return b;
}

function doCompile(source, device, inputSpec) {
  try {
    const target = compile(source, device, inputSpec);
    console.log(JSON.stringify({
      ok: true,
      device: target.device.name,
      width: target.width,
      views: target.views,
      barriers: target.barriers.map(b => ({
        id: b.barrierId, structuralUniform: b.structuralUniform,
        legalization: b.legalization?.mode,
        divergeCond: b.divergeCondText, perLane: b.perLane, unresolved: b.unresolved
      })),
      transforms: target.transforms.map(t => t.message),
      diagnostics: target.diagnostics.map(d => `[${d.code}] ${d.message}`)
    }, null, 2));
  } catch (e) {
    if (e instanceof CompileFailure) return reportFailure(source, e);
    throw e;
  }
}

function doRun(source, device, inputSpec, bundle, seed, withReport) {
  let target;
  try {
    target = compile(source, device, inputSpec);
  } catch (e) {
    if (e instanceof CompileFailure) return reportFailure(source, e);
    throw e;
  }
  const result = run(target, inputSpec, { seed });
  if (withReport) {
    const report = traceReport(target, result, inputSpec);
    console.log(report.text);
    if (bundle.raw.traces) {
      console.log('\n[与外部实测轨迹对照]');
      for (const cmp of compareWithFieldTrace(target, result, bundle.raw.traces.filter(t => t.case === inputSpec.id))) {
        console.log(`  屏障 #${cmp.barrier}：实测 reach [${cmp.fieldReach.join(',')}]（${cmp.fieldState}） vs 合成 [${cmp.syntheticReach.join(',')}]，匹配=${cmp.reachMatch}${cmp.note ? '\n    ' + cmp.note : ''}`);
      }
    }
    console.log('\n[事件序列]');
    for (const e of result.events) console.log('  ' + JSON.stringify(e));
    return;
  }
  console.log(JSON.stringify({
    ok: result.ok,
    error: result.error,
    phases: result.phases,
    outputs: result.outputs,
    events: result.events,
    shared: result.sharedSnapshot,
    laneFinal: result.laneFinal
  }, null, 2));
}

async function doCheck(args) {
  const sourceFile = args._[1];
  const deviceFile = args.flags.device;
  const text = await readFile(resolve(sourceFile), 'utf8');
  const device = JSON.parse(await readFile(resolve(deviceFile), 'utf8'));
  try {
    const target = compile(new Source(text, sourceFile), device, null);
    console.log(JSON.stringify({ ok: true, barriers: target.barriers.map(b => ({ id: b.barrierId, mode: b.legalization?.mode })) }, null, 2));
  } catch (e) {
    if (e instanceof CompileFailure) return reportFailure(new Source(text, sourceFile), e);
    throw e;
  }
}

function reportFailure(source, failure) {
  for (const d of failure.diagnostics) console.error(d.render(source));
  console.error(`\n${failure.message}`);
  process.exitCode = 1;
}

function usage() {
  console.log(`工作组语言编译器与合成执行器

用法：
  wg compile <资料目录> [--device small] [--case edge]   编译并输出分歧/合法化分析
  wg run     <资料目录> [--device small] [--case edge] [--seed N]  合成执行，输出事件与结果
  wg trace   <资料目录> ...                               执行并生成可读轨迹复核报告
  wg check   <源码文件> --device <设备json>              独立源码可编译性检查`);
}

main().catch(e => { console.error(e); process.exit(1); });
