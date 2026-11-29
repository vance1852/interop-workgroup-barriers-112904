// 轨迹复核：从执行记录（合成或外部实测）回答三件事：
//   1. 同期活跃者：每个屏障点实际到达了哪些 lane，谁被谓词屏蔽；
//   2. 可见性：每次共享读取看到的写入来自哪个 phase/哪条 lane，是否 stale；
//   3. 尚需验证条件：编译期数据相关、未被本次轨迹覆盖的谓词与符号访问。
import { unparse } from './util.mjs';
import { evalExpr } from './evaluator.mjs';

export function summarizeTrace(result) {
  const barriers = new Map();
  for (const e of result.events) {
    if (e.kind !== 'barrier') continue;
    if (!barriers.has(e.barrierId)) barriers.set(e.barrierId, { barrierId: e.barrierId, kind: e.barrierKind, waiting: [], passed: null });
    const b = barriers.get(e.barrierId);
    if (e.state === 'waiting') b.waiting.push({ lane: e.lane, reachAtPoint: e.reach });
    if (e.state === 'passed') b.passed = e.reach;
  }

  const skips = result.events.filter(e => e.kind === 'skip');
  const stores = result.events.filter(e => e.kind === 'store');
  const emits = result.events.filter(e => e.kind === 'emit');
  const visibility = result.events.filter(e => e.kind === 'visibility');

  return {
    ok: result.ok,
    phases: result.phases,
    barriers: [...barriers.values()],
    activeLanesByBarrier: [...barriers.values()].map(b => ({
      barrierId: b.barrierId,
      reached: b.passed ?? b.waiting.at(-1)?.reachAtPoint ?? [],
      masked: skips.filter(s => result.events.some(e => e.kind === 'barrier' && e.barrierId === b.barrierId)).map(s => s.lane)
    })),
    memory: {
      storeCount: stores.length,
      emitCount: emits.length,
      staleReads: visibility.filter(v => v.status === 'stale'),
      uninitializedReads: visibility.filter(v => v.status === 'uninitialized')
    },
    outputs: result.outputs,
    sharedSnapshot: result.sharedSnapshot,
    laneFinal: result.laneFinal
  };
}

// 生成结构化 + 可读的轨迹报告。
export function traceReport(target, result, inputSpec) {
  const s = summarizeTrace(result);
  const lines = [];
  lines.push(`=== 轨迹报告（case=${inputSpec?.id ?? '?'}，seed 轨迹，phases=${s.phases}）===`);

  lines.push('\n[同期活跃者]');
  for (const b of s.barriers) {
    const reached = b.passed ?? b.waiting.at(-1)?.reachAtPoint ?? [];
    const legal = target.barriers.find(t => t.barrierId === b.barrierId)?.legalization;
    lines.push(`  屏障 #${b.barrierId}（${b.kind}，合法化=${legal?.mode ?? 'n/a'}）：到达 lane [${reached.join(', ')}]，状态=${b.passed ? 'passed' : 'waiting'}`);
  }

  const maskedLanes = new Set(result.events.filter(e => e.kind === 'skip').map(e => e.lane));
  if (maskedLanes.size) lines.push(`  被谓词屏蔽、未触碰共享槽的 lane：[${[...maskedLanes].sort((a, b) => a - b).join(', ')}]`);

  lines.push('\n[真实读写]');
  for (const e of result.events) {
    if (e.kind === 'store') lines.push(`  phase ${e.phase} store lane${e.lane} ${e.view}[${e.slot}] = ${e.value}`);
    if (e.kind === 'emit') lines.push(`  phase ${e.phase} emit  lane${e.lane} => ${e.value}（${e.readCount} 次共享读）`);
    if (e.kind === 'load') lines.push(`  phase ${e.phase} load  lane${e.lane} input[${e.slot}]`);
  }

  lines.push('\n[可见性]');
  if (s.memory.staleReads.length === 0 && s.memory.uninitializedReads.length === 0) {
    lines.push('  所有跨 lane 读取都来自更早 phase 的写入，无 stale / 未初始化读取。');
  }
  for (const v of s.memory.staleReads) {
    lines.push(`  STALE lane${v.lane} 读 ${v.view}[${v.slot}]，该槽由 lane${v.writtenBy} 在同一 phase ${v.writePhase} 写入，顺序未确定`);
  }
  for (const v of s.memory.uninitializedReads) {
    lines.push(`  UNINITIALIZED lane${v.lane} 读 ${v.view}[${v.slot}]，该槽尚无写入`);
  }
  for (const o of result.outputs) {
    for (const r of o.reads) {
      lines.push(`  emit@lane${o.lane} 读 ${r.view}[${r.slot}] <- ${r.writtenBy === null ? '空槽' : `lane${r.writtenBy}@phase${r.writePhase}`} [${r.visibility}]`);
    }
  }

  lines.push('\n[外部取走结果]');
  for (const o of result.outputs) lines.push(`  lane${o.lane} 取走 ${o.value}`);

  const pending = verifyConditions(target, inputSpec);
  lines.push('\n[尚需验证的条件]');
  if (pending.length === 0) lines.push('  无：本次轨迹覆盖了全部屏障谓词，且无数据相关符号访问。');
  for (const p of pending) lines.push(`  ${p}`);

  return { text: lines.join('\n'), summary: s, pending };
}

// 编译期未决条件 + 本次输入未覆盖的分支。
export function verifyConditions(target, inputSpec) {
  const pending = [];
  const uniformVars = inputSpec?.uniforms ?? {};
  for (const b of target.barriers) {
    if (b.unresolved.length) {
      pending.push(`屏障 #${b.barrierId} 含数据相关成分，编译期不可判定：${b.unresolved.join(', ')}（需多组实测轨迹覆盖）`);
    }
    // 代入当前 uniform 实际求值分歧条件：本输入下若为假，则该屏障实际不分歧，不列待办。
    if (b.divergeCond && !b.unresolved.length) {
      let divergesHere = null;
      try {
        divergesHere = evalExpr(b.divergeCond, { vars: { ...uniformVars }, inputs: {}, views: {}, shared: {}, flags: {} }) !== 0;
      } catch {
        divergesHere = null; // 无法求值则保守处理
      }
      if (divergesHere === true) {
        pending.push(`屏障 #${b.barrierId} 在当前输入（${fmtUniforms(uniformVars)}）下参与者分歧：条件 ${b.divergeCondText}；需补充全到达与全不到用例`);
      } else if (divergesHere === null) {
        pending.push(`屏障 #${b.barrierId} 分歧条件 ${b.divergeCondText} 无法在当前输入下判定，需补充用例`);
      }
    }
  }
  for (const d of target.deferredChecks) {
    pending.push(`符号索引访问 ${d.opId} 无法静态定界，需轨迹验证（${d.reason}）`);
  }
  return [...new Set(pending)];
}

function fmtUniforms(vars) {
  return Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(', ');
}

// 与外部实测轨迹（records.json 的 traces 字段）对照：比较同一屏障的 reach。
export function compareWithFieldTrace(target, result, fieldTraces) {
  const comparisons = [];
  const synthetic = summarizeTrace(result);
  for (const ft of fieldTraces) {
    if (ft.barrier === undefined) continue;
    const mine = synthetic.barriers.find(b => b.barrierId === ft.barrier);
    const got = mine ? (mine.passed ?? mine.waiting.at(-1)?.reachAtPoint ?? []) : [];
    comparisons.push({
      barrier: ft.barrier,
      fieldReach: ft.reach,
      fieldState: ft.state,
      syntheticReach: got,
      reachMatch: JSON.stringify([...got].sort()) === JSON.stringify([...ft.reach].sort()),
      note: ft.state === 'waiting' && got.length >= ft.reach.length
        ? '实测为部分到达（waiting），合成轨迹在纯同步后可集齐——这正是被修复的分歧'
        : undefined
    });
  }
  return comparisons;
}
