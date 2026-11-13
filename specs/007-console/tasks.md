---
spec: 007-console
---

# 任务

- [x] T001 迁移 0007_model_catalog（RLS、key_ref 与出域约束）与 db:docs；OpenAPI 8 个新操作与 listSpaceMembers 字段；gen:contracts
- [x] T002 core ConsoleService（空间配置先读后写、模型目录加锁顺序、审计查询）、authz 新动作、待办审计载荷补 sessionId；单测
- [x] T003 db 仓储与 server 处理器、组合根；Ajv 关闭 removeAdditional（未声明字段 400）；隔离测试（console、RLS）
- [ ] T004 控制台前端（React.lazy、各页面、组件测试）
- [ ] T005 冒烟、文档同步、审查、路线图与进展日志
