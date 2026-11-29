# 边端计算规程的线程屏障编译与共享视图复核

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 工作组语言、编译器与合成执行器

完整实现位于 `wg/`（仅用 Node.js 标准库）：一门小型工作组语言，可声明组一致与工作项局部条件、共享视图、读写阶段、屏障与提前结束；编译器分析屏障参与者分歧与同相位未确定顺序的读写，并在共享容量/组宽/同步能力受限时给出可定位的不可编译范围；本地合成执行器以随机交错产生区分屏障经过、真实读写、外部取走的轨迹，并标注跨 lane 可见性（visible/self/stale/uninitialized）。

- 文档与库用法：`wg/README.md`
- 轨迹复核：`node wg/lib/cli.mjs trace fixtures --device small --case edge`
- 测试：`cd wg && node --test 'test/*.test.mjs'`（38 项）
- 可编译/不可编译示例：`wg/examples/`

## 交换约定

view 的 span 为左闭右开。barrier 的 reach 表示实际到达者。读取的 seenPhase 是设备记录的属性，不能由计划产生。inactiveSlice 表示不得读写的输入槽。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
