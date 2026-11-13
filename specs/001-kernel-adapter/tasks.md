---
spec: 001-kernel-adapter
---

# 任务

- [x] T001 ADR-0010~0014 改为 accepted（ADR-0010 补"会话凭据"决策，ADR-0014 改述为"kernel-dsh 编译、runtime-host 执行"）；arc42 8.2 同步；新增依赖规则 runtime-host ↛ kernel-dsh / DSH（验证：pnpm check）
- [x] T002 kernel-port：类型、zod 模式、错误码（REQ-KER-001；验证：pnpm test）
- [x] T003 runtime-launcher：路径防护、命令与环境白名单、空环境（REQ-KER-008；验证：pnpm test）
- [x] T004 kernel-contract：测试工具服务、契约套件、假内核；假内核通过（REQ-KER-006；验证：pnpm test:contract）
- [x] T005 kernel-dsh：方言 v0_2_2 与编译器，单测先行（REQ-KER-005；验证：pnpm test）
- [x] T006 kernel-dsh：ACP 驱动、事件归一化、权限拒绝、脱敏，单测先行（REQ-KER-004、REQ-SES-006；验证：pnpm test）
- [x] T007 kernel-dsh 契约测试：经 runtime-launcher 驱动真实 DSH 0.2.2-rc.1（REQ-KER-002/003/005、NFR-SEC-002；验证：pnpm test:contract）
- [x] T008 runtime-host 应用与内部接口文档，单测先行（REQ-KER-008；验证：pnpm test）
- [x] T009 运行时镜像 runtime/dsh-0.2.2-rc.1，加入 compose kernel 网络；冒烟增加 runtime-host 健康检查与外网隔离检查（AC11；验证：pnpm stack:up && pnpm stack:smoke）
- [x] T010 kernel-surface、路线图、进展日志更新；审查子 agent 复核；pnpm check
