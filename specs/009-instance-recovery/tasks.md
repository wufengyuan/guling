---
spec: 009-instance-recovery
---

# 任务

- [ ] T001 kernel-port `LaunchPlan.stateDirs`（子集校验）与 `resume` 能力说明；kernel-dsh 方言 `stateDirs: ['dsh-home']`；runtime-host.yaml `LaunchPlan.stateDirs` 与 `restartInstance`；AsyncAPI `session.recovering` / `session.recovered`；gen:contracts
- [ ] T002 runtime-launcher：`relaunchLocal`（只保留状态目录、符号链接拒绝、共用校验与启动）、`relaunchRemote`；单测
- [ ] T003 runtime-host：`POST /instances/{id}/restart`（保存的计划、先终止、旧连接 4002、新 attach 令牌、404 / 422）；单测
- [ ] T004 kernel-contract：`ContractFactory.relaunch`；假内核状态经占位进程存于实例目录；契约测试"原地重启后恢复会话"与"20 个会话恢复率 ≥ 95%"；三种工厂实现 relaunch
- [ ] T005 core 运行时池：`relaunch` 端口、`Live` 保存适配器与计划、`recover`（退避、60 秒累计、放弃告警）、恢复监听器、`whenRecovered`、待清理重试、健康检查路径；单测（先写）
- [ ] T006 core 会话层：恢复中集合、`session.recovering` / `session.recovered`、凭据轮换与主体复核、单会话失败中断（抽出 `interruptSession`）、恢复中 503、`deliver` 等待恢复、`enqueue` 执行时取驱动、审计 `session.recovered`；单测（先写）
- [ ] T007 server 组合根（本机 / 远程启动器的 relaunch）、db `setRestarts`；隔离测试 `recovery.isolation.test.ts`（真实数据库：事件、审计、凭据、对话继续、故障注入恢复率与就绪时间）
- [ ] T008 工作台：事件清单与时间线提示（不结束会话）；组件测试
- [ ] T009 冒烟 `recoveryCheck`；文档同步（ADR-0017 accepted、kernel-surface、arc42 06 / 11、API README、运维告警、规格 003 遗留项、PRD 注记）
- [ ] T010 全量验证（check、contract、isolation、stack:smoke、e2e）、审查（security、kernel-boundary）、路线图与进展日志、提交；打 tag `v0.2.0-skeleton`
