---
status: draft
---

# 数据库设计

## 原则

- PostgreSQL 17 + pgvector；SQL 保持 PG 兼容子集（ADR-0007）。
- 所有业务表带 `tenant_id uuid not null`，`enable` + `force row level security`，策略 `tenant_isolation`：`using` 与 `with check` 均为 `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`（未设置租户时匹配 0 行）；应用以非超级用户、非表所有者角色 `guling_app` 连接；每个事务 `set_config('app.tenant_id', …, true)`；只用参数化 SQL（ADR-0015）。
- 无租户上下文的查找（登录、Web 会话、内核凭据）只能经 security definer 函数：固定 `search_path`、撤销 public 执行权限、只按哈希或精确键查找、只返回必要字段。
- 平台级表（`tenants`）不带 RLS；应用角色只有列级写权限，只允许平台管理接口调用。平台管理员是 `members.platform_admin` 标记，只能由初始化命令设置。
- 迁移为手写 SQL（`packages/db/migrations/NNNN_<名称>.sql`），只进不退；数据字典由 tbls 生成到 `generated/`。
- 每个字段在迁移注释中标注数据级别与是否加密，格式 `L<0-3> 加密:<是|否> <说明>`，例如 `comment on column members.password_hash is 'L3 加密:否 scrypt 哈希（不可逆）'`；docs-gate 检查。
- 时间一律 `timestamptz`；主键 `uuid`（应用生成 v7）。
- 审计表只追加：撤销 UPDATE / DELETE 权限 + 触发器拒绝。

## 表清单

| 迁移 | 表 / 函数 |
|---|---|
| 0001_tenancy | tenants、members、spaces、space_members、web_sessions、kernel_credentials；auth_login_lookup、auth_web_session、auth_kernel_credential |

字段明细见自动生成的 [数据字典](generated/README.md)（`pnpm db:docs`）。

生产部署要求：执行迁移的所有者角色须具备 `BYPASSRLS`（或为超级用户），因为 security definer 查找函数以属主身份运行，而业务表启用了 `FORCE ROW LEVEL SECURITY`。
