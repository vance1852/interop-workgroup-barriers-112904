// 合法化变换：让屏障点满足"参与者集合与设备同步能力一致"，同时保证
// 被屏蔽的工作项绝不触碰没有映射的槽（不会为统一控制写入无效数据）。
//
// 三种合法手段（按优先级尝试）：
//   1. structural  屏障本就组一致，无需改动。
//   2. hoist       把分歧屏障提升到分歧条件之外（重排/隔离），仅当屏障与被跳过的
//                  数据访问之间没有依赖时成立。
//   3. pure-sync   无数据 lane 参与纯同步：执行屏障但不做任何共享读写。
// 设备若不支持谓词化执行，则任何剩余条件访问都不可编译（E_PREDICATION_UNSUPPORTED）。
import { DIAG, Diagnostic } from './diag.mjs';
import { unparse } from './util.mjs';
import { analyzeBarrier } from './divergence.mjs';

export function legalize(ops, width, ctx, device) {
  const diagnostics = [];
  const transforms = [];
  const out = ops.map(op => ({ ...op }));

  const barrierOps = out.filter(op => op.kind === 'barrier');
  for (const bop of barrierOps) {
    const summary = analyzeBarrier(bop, width, ctx);
    bop.divergence = summary;

    // 设备不支持该屏障类型本身（优先于任何合法化判断）。
    if (!device.barriers.includes(bop.barrierKind)) {
      diagnostics.push(new Diagnostic(DIAG.E_SYNC_UNSUPPORTED, 'error',
        `设备 ${device.name ?? ''} 不支持 ${bop.barrierKind} 屏障（支持：${device.barriers.join(', ')}）`, bop.loc));
      bop.legalization = { mode: 'rejected', reason: 'unsupported-barrier' };
      continue;
    }

    if (summary.structuralUniform) {
      bop.legalization = { mode: 'structural', reach: 'all-or-none' };
      continue;
    }

    // 尝试提升：屏障之前的同 phase 内，是否存在被同一分歧条件保护、且屏障后被读取的写。
    const hoistable = canHoist(bop, out);
    if (hoistable.ok && device.capabilities?.hoist !== false) {
      bop.legalization = { mode: 'hoist', reach: 'all', note: hoistable.note };
      transforms.push({ code: DIAG.T_BARRIER_HOIST, level: 'note', barrierId: bop.barrierId, loc: bop.loc,
        message: `屏障 #${bop.barrierId} 提升为全组屏障：${hoistable.note}` });
      bop.pred = null;
      continue;
    }

    // 纯同步：所有 lane 都到达，但数据访问仍由各自谓词保护。
    if (device.barriers.includes('all') && device.capabilities?.pureSync !== false) {
      bop.legalization = { mode: 'pure-sync', reach: 'all', inactiveBehavior: 'arrive-and-wait-no-memory' };
      bop.pred = null; // 全组到达
      transforms.push({ code: DIAG.T_PURE_SYNC, level: 'note', barrierId: bop.barrierId, loc: bop.loc,
        message: `屏障 #${bop.barrierId} 改为全组纯同步：无数据工作项仅参与同步，不读写共享槽` });
      continue;
    }

    diagnostics.push(new Diagnostic(DIAG.E_BARRIER_DIVERGED, 'error',
      `屏障 #${bop.barrierId} 在条件 ${summary.perLaneText.join(' / ')} 下参与者分歧，且设备能力不足以合法化`,
      bop.loc, summary.unresolved.length
        ? [{ message: `数据相关、需实测验证的条件成分：${summary.unresolved.join(', ')}`, loc: bop.loc }]
        : []));
    bop.legalization = { mode: 'rejected', reason: 'diverged-no-capability' };
  }

  // 谓词化能力检查：仍带条件的 store/emit，要求设备支持谓词执行，否则给出可定位范围。
  if (device.capabilities?.predication === false) {
    for (const op of out) {
      if ((op.kind === 'store' || op.kind === 'emit') && op.pred) {
        diagnostics.push(new Diagnostic(DIAG.E_PREDICATION_UNSUPPORTED, 'error',
          `设备不支持谓词化执行，但该 ${op.kind} 仅在条件 ${unparse(op.pred)} 下执行`, op.loc));
      }
    }
  }

  return { ops: out, diagnostics, transforms, barrierSummaries: barrierOps.map(b => b.divergence) };
}

// 提升可行性：屏障之前、同一 phase 的 store 若在屏障之后被读，则不能简单提升
// （提升会让无数据 lane 也要面对这些写的可见性，但写本身已谓词化，真正的约束是
//  屏障不能越过"只在部分 lane 执行、却服务于屏障后全组读取"的写）。
function canHoist(barrier, ops) {
  const priorWrites = ops.filter(o => o.kind === 'store' && o.phase === barrier.phase && o.id !== barrier.id);
  if (priorWrites.length === 0) {
    return { ok: true, note: '屏障与数据访问之间无同阶段写，可安全提升' };
  }
  const laterReads = new Set();
  for (const o of ops) {
    if (o.phase <= barrier.phase || o.kind === 'barrier') continue;
    collectReads(o, laterReads);
  }
  const blocking = priorWrites.filter(w => laterReads.has(w.view));
  if (blocking.length > 0) {
    return { ok: false, note: '屏障前的写在屏障后被读取，提升会改变可见性' };
  }
  return { ok: true, note: '屏障前的写不被屏障后读取，可提升' };
}

function collectReads(op, set) {
  const walk = e => {
    if (!e || typeof e !== 'object') return;
    if (e.kind === 'index' || e.kind === 'sum') set.add(e.view);
    for (const key of ['arg', 'left', 'right', 'index', 'lo', 'hi', 'value', 'cond']) {
      if (e[key] && typeof e[key] === 'object') walk(e[key]);
    }
  };
  if (op.value) walk(op.value);
}
