---
status: draft
---

# 数据库设计

## 原则

- PostgreSQL 17 + pgvector；SQL 保持 PG 兼容子集（ADR-0007）。
- 所有业务表带 `tenant_id uuid not null`，`enable` + `force row level security`，策略 `tenant_isolation`：`using` 与 `with check` 均为 `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`（未设置租户时匹配 0 行）；应用以非超级用户、非表所有者角色 `guling_app` 连接；每个事务 `set_config('app.tenant_id', …, true)`；只用参数化 SQL（ADR-0015）。
- 无租户上下文的查找（登录、Web 会话、内核凭据）与跨租户运维查询（server 启动对账 `ops_live_instances`、会话清扫 `ops_sessions_to_close`、待办超时清扫 `ops_approvals_to_expire`、写操作清扫 `ops_stale_tool_writes`、临时授权清扫 `ops_space_grants_to_expire`、紧急访问清扫 `ops_break_glass_to_end`）只能经 security definer 函数：固定 `search_path`、撤销 public 执行权限、只按哈希或精确键查找、只返回必要字段。
- 平台级表（`tenants`）不带 RLS；应用角色只有列级写权限，只允许平台管理接口调用。平台管理员是 `members.platform_admin` 标记，只能由初始化命令设置。
- 迁移为手写 SQL（`packages/db/migrations/NNNN_<名称>.sql`），只进不退；数据字典由 tbls 生成到 `generated/`。
- 每个字段在迁移注释中标注数据级别与是否加密，格式 `L<0-3> 加密:<是|否> <说明>`，例如 `comment on column members.password_hash is 'L3 加密:否 scrypt 哈希（不可逆）'`；docs-gate 检查。
- 时间一律 `timestamptz`；主键默认 `uuid`（应用生成 v7）。例外：`kernel_instances.id` 为文本（它同时是 runtime-host 的实例目录名，格式受启动策略约束）；`session_events` 用复合主键 `(session_id, seq)`（序号即事件流 `id`，按会话单调）；`entity_handles` 用文本复合主键 `(tenant_id, handle)`（句柄本身就是查找键，代理键无用）；`handle_key_fingerprints` 是不含租户数据的平台元数据（无 `tenant_id`、无 RLS，只经 security definer 函数访问）。
- 审计表只追加：应用角色只有 select、insert；触发器拒绝 UPDATE / DELETE / TRUNCATE；序号、时间与哈希由插入触发器在租户咨询锁下计算（ADR-0016，哈希输入见规格 005 设计）。

## 表清单

| 迁移 | 表 / 函数 |
|---|---|
| 0001_tenancy | tenants、members、spaces、space_members、web_sessions、kernel_credentials；auth_login_lookup、auth_web_session、auth_kernel_credential |
| 0002_credential_expiry_and_lockout | kernel_credentials.expires_at（最长 7 天）；auth_kernel_credential 增加到期条件；members 登录失败计数与锁定（原子 SQL） |
| 0003_sessions | kernel_instances、sessions、session_events、instruction_texts；kernel_credentials → sessions 外键（NOT VALID）；ops_live_instances |
| 0004_session_gates | auth_kernel_credential 增加会话存活条件；ops_sessions_to_close；sessions 清扫部分索引；sessions.title、session_events.payload 改标 L3 |
| 0005_approvals | approvals（待办）；ops_approvals_to_expire |
| 0006_audit | audit_events（哈希链、只追加触发器）；tenants 的 id 插入授权（应用生成租户 id） |
| 0007_model_catalog | model_catalog（模型目录：只存 KMS 路径、出域与后端一致的约束） |
| 0008_model_key_ref_tenant | model_catalog.key_ref 改为绑定本行租户的正向结构 `openbao:kv/guling/<tenant_id>/models/<名称>`（规格 007 安全审查） |
| 0009_tool_writes | tool_writes（工具总线写操作的执行阶段：参数、状态、结果；会话等字段经复合外键取自 approvals）与清扫函数 `ops_stale_tool_writes`（规格 010） |
| 0010_tool_context | `auth_tool_context`：工具调用的单次上下文查询（与凭据查询同一闸门，另返回用途、空间角色与空间配置；PL/pgSQL 以缓存计划，NFR-PERF-002） |
| 0011_entity_handles | `entity_handles`（实体句柄映射：句柄、命名空间、方案版本、原值的应用层 AES-256-GCM 密文；只增不改）、`handle_key_fingerprints` 与 `register_handle_key`（主密钥指纹登记与比对，规格 012） |
| 0012_model_gateway | `tenants.egress_allowed`（出域开关，默认否；只能经 `set_tenant_egress` 修改当前租户）、`auth_model_instance`（网关按实例凭据查租户，实例须在运行）、`model_usage`（按租户 / 日期 / 模型 / 后端 / 是否出域 / 结果累计请求与 token）、`model_catalog` 保留名 `guling-default`（规格 013） |
| 0015_grants_break_glass | `space_grants`（跨空间临时授权：申请 / 审批 / 限时生效 / 结束；可授予角色经 `valid_grant_roles` 约束为格式与数量的允许规则并排除 `space_owner`、`developer`；自批、时长与到期不符被约束拒绝）、`break_glass`（紧急访问：复合外键对齐会话、空间、成员；自审约束；`break_glass_initiator_not_auditor` 触发器拒绝审计员发起）；`auth_tool_context` 重建（成员关系 ∪ 有效授权、有效紧急访问，仍一次查询）；`ops_space_grants_to_expire`、`ops_break_glass_to_end`、`break_glass_cap`（规格 017） |
| 0016_session_access_sweep | `ops_sessions_to_close` 另返回成员已不能进入空间（无成员关系、无有效临时授权）的 starting / active 会话（规格 017 安全审查 L4） |

L3 自由文本列（会话标题、事件载荷）的列级加密随步骤 4.3（OpenBao 信封加密）落地；在此之前为明文存储，只有行级安全、应用角色列级授权与数据库网络隔离（只对 app 网段开放）作为补偿，登记为残余风险 R12（[11 风险](../02-architecture/arc42/11-risks.md)）。生产部署要求启用数据盘加密（见[运维文档](../07-operations/README.md#配置项)）。

字段明细见自动生成的 [数据字典](generated/README.md)（`pnpm db:docs`）。

生产部署要求：执行迁移的所有者角色须具备 `BYPASSRLS`（或为超级用户），因为 security definer 查找函数以属主身份运行，而业务表启用了 `FORCE ROW LEVEL SECURITY`。
