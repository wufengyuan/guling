---
spec: 007-console
---

# 任务

- [x] T001 迁移 0007_model_catalog（RLS、key_ref 与出域约束）与 db:docs；OpenAPI 8 个新操作与 listSpaceMembers 字段；gen:contracts
- [x] T002 core ConsoleService（空间配置先读后写、模型目录加锁顺序、审计查询）、authz 新动作、待办审计载荷补 sessionId；单测
- [x] T003 db 仓储与 server 处理器、组合根；Ajv 关闭 removeAdditional（未声明字段 400）；隔离测试（console、RLS）
- [x] T004 控制台前端（React.lazy、各页面、组件测试）
- [x] T005 冒烟、文档同步、审查
- [x] T006 审查修复：职责分离（H1）、key_ref 租户绑定（迁移 0008，M1/M2）、出域路由与禁止工具（M3）、L2–L5；读取错误可见、空间加成员、工具白名单解析；补测试；OpenAPI `ModelEntry` 改为直接列出属性
- [x] T007 全量验证（check、隔离、冒烟）后路线图 2.10 标为完成并提交
