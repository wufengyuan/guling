---
status: draft
---

# 数据库设计

## 原则

- PostgreSQL 17 + pgvector；SQL 保持 PG 兼容子集（ADR-0007）。
- 所有业务表带 `tenant_id uuid not null`，启用 RLS：`using (tenant_id = current_setting('app.tenant_id')::uuid)`；应用以非超级用户、非表所有者角色连接；每个事务 `set local app.tenant_id`。
- 平台级表（租户本身、平台管理员）不带 RLS，只允许平台管理接口访问。
- 迁移为手写 SQL（`packages/db/migrations/NNNN_<名称>.sql`），只进不退；数据字典由 tbls 生成到 `generated/`。
- 每个字段在迁移注释中标注数据级别 `L0`–`L3` 与是否加密，例如 `comment on column … is 'L3 加密：患者真实 id'`。
- 时间一律 `timestamptz`；主键 `uuid`（应用生成 v7）。
- 审计表只追加：撤销 UPDATE / DELETE 权限 + 触发器拒绝。

## 表清单

步骤 2.1 起随迁移补全。
