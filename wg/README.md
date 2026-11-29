# 工作组语言（WGL）：屏障编译与合成执行器

一门面向边端工作组（work-group）的小型语言、编译器与本地合成执行器。它解决的核心问题是：

> 一个工作组并行处理多个小块，临近边缘时部分工作项没有有效像素。旧规程让这些工作项直接跳出，但其余工作项随后要经过一次共享缓冲屏障。如何在**所有工作项都参加屏障**的同时，保证被屏蔽的工作项**绝不触碰没有映射的槽**，也不把无效数据写进共享结果。

本项目仅依赖 Node.js 标准库。

## 它做什么

- **语言**：声明组宽、共享视图、组一致（uniform）与工作项局部（lane）条件、读写阶段、屏障与提前结束（exit）。
- **编译器**：
  - 分析在何种输入下屏障参与者会**分歧**（归纳出全到达 / 全不到 / 分歧三类条件，按 lane 给出到达谓词）；
  - 检查同一屏障区间（phase）内是否存在**没有确定顺序的读写**（跨 lane 写后读、写后写）；
  - 在受共享容量、组宽、同步能力约束时，给出**带源码定位的不可编译范围**；
  - 通过 **重排（hoist）/ 纯同步（pure-sync）/ 谓词化（predication）** 合法化，绝不为统一控制而写入无效数据。
- **合成执行器**：随机交错调度逐 lane 解释目标片，产生区分 **屏障经过 / 真实读写 / 外部取走** 的事件流，并标注每次共享读取的**可见性**（visible / self / stale / uninitialized）——仅比较输出数组会漏掉的那类问题在这里可见。
- **轨迹复核**：从一次部分覆盖的实测/合成轨迹查看同期活跃者、跨 lane 可见性，以及哪些条件仍需更多用例验证；可与外部实测轨迹对照。

## 目录

```
lib/
  lexer.mjs       词法
  parser.mjs      递归下降解析（节点带 loc）
  source.mjs      源码定位与诊断片段
  diag.mjs        诊断码与 CompileFailure
  semantics.mjs  词法作用域展平为带谓词的指令
  divergence.mjs 屏障分歧归纳、lane 替换、未解析符号
  races.mjs       phase 内读写顺序 / 竞态分析
  safety.mjs      越界与无映射槽静态检查
  transforms.mjs hoist / pure-sync 合法化
  evaluator.mjs   表达式求值（带 onRead 可见性钩子）
  executor.mjs    随机交错合成执行器
  trace.mjs       轨迹报告与外部轨迹对照
  loader.mjs      导入分块与设备规格
  compiler.mjs    编译主管线
  cli.mjs         命令行
examples/         可编译与不可编译示例规程
test/             node:test 测试（38 项）
```

## 语言一览

```
group width 4
view tmp [0:4] shared

if lane < valid {
  store tmp[lane] input[lane]     # 仅活跃 lane 写共享视图
} else {
  exit                            # 无数据 lane 提前结束数据工作
}

barrier all                       # 编译后合法化为全组纯同步

if lane < valid {
  emit sum tmp[0:valid]           # 归约后外部取走结果
}
```

语句：`group width N`、`view name [lo:hi] shared`、`uniform`、`let`、`if/else`、
`store v[i] expr`、`barrier [all|subgroup]`、`emit expr`、`exit`。
表达式：整数/布尔算术与比较、`lane`、uniform/let 变量、`input[i]`、视图读 `v[i]`、归约 `sum v[lo:hi]`。

## 命令行

```bash
# 资料目录（含 program.txt + records.json，结构同仓库根 fixtures）
node lib/cli.mjs compile <目录> --device small --case edge
node lib/cli.mjs run     <目录> --device small --case edge --seed 7
node lib/cli.mjs trace   <目录> --device small --case edge

# 独立源码 .wgl（同名 .json 提供 devices/cases，或用 --data 指定）
node lib/cli.mjs trace examples/edge.wgl --device small --case edge
```

`trace` 输出四段：同期活跃者、真实读写、可见性、外部取走结果，外加尚需验证条件与外部实测轨迹对照。

## 作为库使用

```js
import { compile, run, traceReport } from './index.mjs';
import { Source } from './lib/source.mjs';

const device = { name: 'small', group: 4, sharedSlots: 4, barriers: ['all'] };
const spec = { input: [1, 5, 7, null], inactiveSlice: [3, 4], uniforms: { valid: 3 } };

const target = compile(new Source(src), device, spec);   // 失败抛 CompileFailure（带 loc）
const result = run(target, spec, { seed: 7 });           // 随机交错，结果确定、顺序可变
console.log(traceReport(target, result, spec).text);
```

## 合法化策略与设备能力

设备规格可声明能力：

```json
{ "group": 4, "sharedSlots": 4, "barriers": ["all"],
  "capabilities": { "predication": true, "pureSync": true, "hoist": true } }
```

对每个分歧屏障，编译器按序尝试：

1. **structural**：屏障本就组一致，无需改动；
2. **hoist**：屏障与被跳过的数据访问无依赖时，提升为全组屏障（重排/隔离）；
3. **pure-sync**：所有 lane 到达屏障，但无数据 lane 仅参与同步、不读写任何共享槽。

若设备关闭相应能力（如 `pureSync:false, hoist:false`），则该屏障成为**可定位的不可编译范围**（`E_BARRIER_DIVERGED`，带源码行列）。设备不支持谓词化时，任何条件写报 `E_PREDICATION_UNSUPPORTED`。

## 可见性模型

- 同一 phase 内，跨 lane 的共享写入不保证对其它 lane 可见；执行器把同 phase 跨 lane 读标记为 `stale`，把读空槽标记为 `uninitialized`。
- 屏障集齐后相位翻转，此前写入转为全组 `visible`。
- 被谓词屏蔽或已 exit 的 lane 只产生 `skip` 事件，绝不触碰共享槽或 `inactiveSlice` 内的失效输入。

## 测试

```bash
node --test 'test/*.test.mjs'
```
