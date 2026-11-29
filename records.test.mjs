import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("边缘有失效槽且完整与部分组的屏障集合不同。", async () => {
  const { records } = await readInput();
  assert.equal(records.cases[0].input[3],null);
  assert.ok(records.traces[0].reach.length<records.devices.small.group);
  assert.equal(records.traces[2].reach.length,records.devices.small.group);
});
