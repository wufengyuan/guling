---
description: 从已批准的 design.md 生成有序、可验证的 tasks.md
argument-hint: <specs 目录名>
---
目标：specs/$ARGUMENTS

1. 确认 spec.md 与 design.md 状态为 approved。
2. 生成 tasks.md（模板 docs/templates/tasks.md）：
   - 第一批任务是"改接口 YAML / 写迁移 / 运行生成器"；
   - 每个任务：编号 T001…、涉及路径、关联 REQ、验证命令；
   - 测试任务排在对应实现任务之前；
   - 最后一个任务是"运行完成的定义中的全部检查并更新路线图与进展日志"。
