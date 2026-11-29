// 本地合成执行器：逐 lane 解释目标片，用随机交错调度模拟真实工作组，
// 记录可审计事件序列：barrier / store / read / load / emit / exit / visibility / error。
//
// 可见性模型：
//   - 同一 phase 内跨 lane 的共享写入不保证对其它 lane 可见；跨 lane 读取同 phase
//     写入的槽时记录 visibility:stale（"仅比输出数组会漏掉"的那类问题）。
//   - barrier 记录实际 reach；全部预期 lane 到达后翻转 phase，写入转为全组可见。
//   - 被谓词屏蔽的工作项只产生 skip 事件，绝不触碰共享槽或无映射输入。
import { evalExpr, evalPred } from './evaluator.mjs';
import { mulberry32, shuffled } from './util.mjs';
import { DIAG } from './diag.mjs';

export function run(target, inputSpec, options = {}) {
  const width = target.width;
  const rand = mulberry32(options.seed ?? 1);
  const shared = Object.fromEntries(target.views.map(v => [v.name, new Array(v.capacity).fill(undefined)]));
  const events = [];
  const outputs = [];
  let seq = 0;
  let phase = 0;
  const emitEvent = e => events.push({ seq: seq++, phase, ...e });

  const lanes = Array.from({ length: width }, (_, lane) => ({
    lane, pc: 0,
    alive: true,       // 仍在推进 pc（参加屏障）
    terminated: false, // 真正走完所有指令
    exited: false,     // 遇到 exit：此后只做纯同步，不碰数据
    waitingOn: null,   // 正在等待的 barrierId
    vars: { lane }
  }));

  // 统一量（uniform）来自输入规格或程序声明，对全组一致，先求值一次。
  const uniformEnv = {
    vars: {},
    inputs: { input: inputSpec.input },
    views: Object.fromEntries(target.views.map(v => [v.name, v])),
    shared,
    flags: {}
  };
  for (const u of target.uniforms) {
    try { uniformEnv.vars[u.name] = evalExpr(u.expr, uniformEnv); }
    catch (e) {
      emitEvent({ kind: 'error', code: e.code ?? DIAG.E_PARSE, message: `uniform ${u.name} 求值失败：${e.message}`, loc: u.loc });
      return finish({ ok: false, error: { code: e.code }, events, outputs, shared, lanes, phase });
    }
  }
  // 输入规格里的统一量（如 valid）并入。
  if (inputSpec.uniforms) Object.assign(uniformEnv.vars, inputSpec.uniforms);
  for (const l of lanes) Object.assign(l.vars, uniformEnv.vars);

  const waits = new Map(); // barrierId -> 到达 lane 列表
  const maxSteps = options.maxSteps ?? width * 400 + 200;
  let steps = 0;

  for (;;) {
    const runnable = lanes.filter(l => l.alive && l.waitingOn === null);
    if (runnable.length === 0) break;
    if (steps++ > maxSteps) {
      emitEvent({ kind: 'error', code: DIAG.E_DEADLOCK, message: '超过最大步数，疑似活锁' });
      return finish({ ok: false, error: { code: DIAG.E_DEADLOCK, reason: 'max-steps' }, events, outputs, shared, lanes, phase });
    }

    let progressed = false;
    for (const idx of shuffled(runnable.length, rand)) {
      const lane = runnable[idx];
      if (!lane.alive || lane.waitingOn !== null) continue;
      const op = target.ops[lane.pc];
      if (!op) { lane.terminated = true; lane.alive = false; progressed = true; continue; }

      if (op.kind === 'barrier') {
        const r = handleBarrier(op, lane, waits, width, emitEvent);
        lane.pc += 1;
        if (r.passed) {
          phase += 1;
          for (const l of lanes) l.waitingOn = null;
        } else {
          lane.waitingOn = op.barrierId;
        }
        progressed = true;
        continue;
      }

      stepLane(lane, op, target, { shared, phase }, inputSpec, emitEvent, outputs);
      lane.pc += 1;
      progressed = true;
      if (!lane.alive) break;
    }

    if (!progressed) {
      const stuck = lanes.filter(l => l.alive).map(l => l.lane);
      emitEvent({ kind: 'error', code: DIAG.E_DEADLOCK, message: `工作组在 phase ${phase} 死锁，停滞 lane：${stuck.join(',')}` });
      return finish({ ok: false, error: { code: DIAG.E_DEADLOCK, stuck }, events, outputs, shared, lanes, phase });
    }
  }

  // 仍有 lane 在等待屏障 => 分歧死锁（理论上合法化后不应发生，作为护栏）。
  const waiting = lanes.filter(l => l.waitingOn !== null).map(l => ({ lane: l.lane, barrier: l.waitingOn }));
  if (waiting.length) {
    emitEvent({ kind: 'error', code: DIAG.E_DEADLOCK, message: `屏障未集齐：${JSON.stringify(waiting)}` });
    return finish({ ok: false, error: { code: DIAG.E_DEADLOCK, waiting }, events, outputs, shared, lanes, phase });
  }

  return finish({ ok: true, events, outputs, shared, lanes, phases: phase + 1, inputSpec });
}

function handleBarrier(op, lane, waits, width, emitEvent) {
  const id = op.barrierId;
  if (!waits.has(id)) waits.set(id, []);
  const set = waits.get(id);
  set.push(lane.lane);
  const reach = [...set].sort((a, b) => a - b);
  emitEvent({ kind: 'barrier', barrierId: id, barrierKind: op.barrierKind, lane: lane.lane, reach, state: 'waiting' });
  if (set.length === width) {
    emitEvent({ kind: 'barrier', barrierId: id, barrierKind: op.barrierKind, lane: null, reach, state: 'passed' });
    waits.delete(id);
    return { passed: true };
  }
  return { passed: false };
}

function makeEnv(lane, target, snap, inputSpec, onRead) {
  return {
    vars: lane.vars,
    inputs: { input: inputSpec.input },
    views: Object.fromEntries(target.views.map(v => [v.name, v])),
    shared: snap.shared,
    phase: snap.phase,
    flags: {},
    onRead
  };
}

function stepLane(lane, op, target, snap, inputSpec, emitEvent, outputs) {
  // 已 exit 的 lane：只推进控制流并参加屏障，绝不执行任何数据访问（纯同步维持）。
  if (lane.exited) {
    if (op.kind === 'store' || op.kind === 'emit') {
      emitEvent({ kind: 'skip', lane: lane.lane, opId: op.id, reason: 'exited-pure-sync' });
    }
    return;
  }

  // let 绑定（lane 局部，可能依赖 lane）。
  for (const l of target.lets) {
    const e = makeEnv(lane, target, snap, inputSpec, null);
    lane.vars[l.name] = evalExpr(l.expr, e);
  }

  const env = makeEnv(lane, target, snap, inputSpec, null);
  let active;
  try {
    active = evalPred(op.pred, env);
  } catch (e) {
    emitEvent({ kind: 'error', code: e.code ?? DIAG.E_PARSE, lane: lane.lane, message: e.message, loc: op.loc });
    lane.alive = false;
    return;
  }

  if (op.kind === 'exit') {
    if (active) {
      lane.exited = true;
      emitEvent({ kind: 'exit', lane: lane.lane, opId: op.id });
    }
    return;
  }

  if (!active) {
    emitEvent({ kind: 'skip', lane: lane.lane, opId: op.id, reason: 'predicate-false' });
    return;
  }

  if (op.kind === 'store') doStore(lane, op, target, snap, inputSpec, emitEvent);
  else if (op.kind === 'emit') doEmit(lane, op, target, snap, inputSpec, emitEvent, outputs);
}

function doStore(lane, op, target, snap, inputSpec, emitEvent) {
  const env = makeEnv(lane, target, snap, inputSpec, null);
  let index, value;
  try {
    index = evalExpr(op.index, env);
    value = evalExpr(op.value, env);
  } catch (e) {
    emitEvent({ kind: 'error', code: e.code ?? DIAG.E_PARSE, lane: lane.lane, opId: op.id, message: e.message, loc: e.loc ?? op.loc });
    lane.alive = false;
    return;
  }
  const view = env.views[op.view];
  if (index < view.lo || index >= view.hi) {
    emitEvent({ kind: 'error', code: DIAG.E_INDEX_OUT_OF_BOUNDS, lane: lane.lane, opId: op.id, message: `存储越界 ${op.view}[${index}]`, loc: op.loc });
    lane.alive = false;
    return;
  }
  snap.shared[op.view][index - view.lo] = { value, writtenBy: lane.lane, writePhase: snap.phase, opId: op.id };
  emitEvent({ kind: 'store', lane: lane.lane, opId: op.id, view: op.view, slot: index, value, writePhase: snap.phase });
}

function doEmit(lane, op, target, snap, inputSpec, emitEvent, outputs) {
  const reads = [];
  const env = makeEnv(lane, target, snap, inputSpec, r => reads.push({ ...r, readerPhase: snap.phase }));
  let value;
  try {
    value = evalExpr(op.value, env);
  } catch (e) {
    emitEvent({ kind: 'error', code: e.code ?? DIAG.E_PARSE, lane: lane.lane, opId: op.id, message: e.message, loc: e.loc ?? op.loc });
    lane.alive = false;
    return;
  }
  for (const r of reads) emitVisibility(r, lane, snap, emitEvent, op);
  outputs.push({
    lane: lane.lane,
    opId: op.id,
    value,
    reads: reads.map(r => ({
      view: r.view, slot: r.slot,
      writtenBy: r.cell?.writtenBy ?? null,
      writePhase: r.cell?.writePhase ?? null,
      visibility: classifyVisibility(r, lane, snap.phase)
    }))
  });
  emitEvent({ kind: 'emit', lane: lane.lane, opId: op.id, value, readCount: reads.length });
}

function classifyVisibility(r, readerLane, currentPhase) {
  if (!r.cell) return 'uninitialized';
  if (r.cell.writtenBy === readerLane.lane) return 'self';
  if (r.cell.writePhase < currentPhase) return 'visible';
  return 'stale';
}

function emitVisibility(r, lane, snap, emitEvent, op) {
  const v = classifyVisibility(r, lane, snap.phase);
  if (v === 'stale' || v === 'uninitialized') {
    emitEvent({ kind: 'visibility', status: v, lane: lane.lane, view: r.view, slot: r.slot,
      writtenBy: r.cell?.writtenBy ?? null, writePhase: r.cell?.writePhase ?? null,
      readPhase: snap.phase, opId: op.id });
  }
}

function finish(result) {
  return {
    ok: result.ok,
    error: result.error ?? null,
    events: result.events,
    outputs: result.outputs ?? [],
    sharedSnapshot: result.shared ? snapshotShared(result.shared) : {},
    phases: result.phases ?? result.phase,
    inputSpec: result.inputSpec ?? null,
    laneFinal: (result.lanes ?? []).map(l => ({ lane: l.lane, alive: l.alive, exited: l.exited, waitingOn: l.waitingOn }))
  };
}

function snapshotShared(shared) {
  const out = {};
  for (const [name, arr] of Object.entries(shared)) {
    out[name] = arr.map(c => c === undefined ? null : { value: c.value, writtenBy: c.writtenBy, writePhase: c.writePhase });
  }
  return out;
}
