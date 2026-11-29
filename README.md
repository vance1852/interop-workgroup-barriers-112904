# 边端计算规程的线程屏障编译与共享视图复核

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

view 的 span 为左闭右开。barrier 的 reach 表示实际到达者。读取的 seenPhase 是设备记录的属性，不能由计划产生。inactiveSlice 表示不得读写的输入槽。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
