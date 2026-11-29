// 资料导入：把外部分块（cases）与设备规格（devices）适配成编译器/执行器输入。
// 兼容仓库根 fixtures/records.json 的交换格式，也接受同结构的任意目录或内联对象。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function loadBundle(folder) {
  const records = JSON.parse(await readFile(join(folder, 'records.json'), 'utf8'));
  const source = await readFile(join(folder, 'program.txt'), 'utf8');
  return adaptBundle(records, source);
}

export function adaptBundle(records, source) {
  const devices = {};
  for (const [name, d] of Object.entries(records.devices ?? {})) {
    devices[name] = {
      name,
      group: d.group,
      sharedSlots: d.sharedSlots,
      barriers: d.barriers ?? ['all'],
      capabilities: d.capabilities ?? defaultCapabilities(d)
    };
  }
  const cases = (records.cases ?? []).map(c => ({
    id: c.id,
    valid: c.valid,
    input: c.input,
    inactiveSlice: c.inactiveSlice ?? null,
    // 把 valid 作为组一致量注入，供程序中的条件引用。
    uniforms: { valid: c.valid }
  }));
  return { source, devices, cases, raw: records };
}

function defaultCapabilities(device) {
  // 设备未显式声明能力时，按屏障类型推断保守默认。
  return {
    predication: true,
    pureSync: device.barriers?.includes('all') ?? true,
    hoist: true
  };
}

// 把单个 case 转成执行器输入规格。
export function toInputSpec(c) {
  return {
    id: c.id,
    input: c.input,
    inactiveSlice: c.inactiveSlice,
    uniforms: c.uniforms ?? { valid: c.valid }
  };
}
