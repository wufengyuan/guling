---
status: approved (autonomous, 2026-11-13)
spec: 002-tenancy-identity
adrs: [ADR-0005, ADR-0006, ADR-0007, ADR-0008, ADR-0010, ADR-0015]
---

# 租户、身份与凭据基础 设计

## 方案

### 数据访问（ADR-0015）

- `packages/db`：`pg` 连接池两个：`owner`（只用于迁移）与 `app`（角色 `guling_app`，受 RLS 约束）。
- `withTenant(tenantId, fn)`：在事务内 `select set_config('app.tenant_id', $1, true)` 后执行；仓储方法只接受事务客户端，不暴露裸池；只用参数化 SQL。`withPlatform(fn)` 用于平台级表。
- 迁移：`packages/db/migrations/NNNN_<名称>.sql`，`schema_migrations(version, checksum, applied_at)`；已应用迁移的校验和变化即报错。
- RLS 模板（每个业务表）：
  ```sql
  alter table t enable row level security;
  alter table t force row level security;
  create policy tenant_isolation on t
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  grant select, insert, update, delete on t to guling_app;
  ```
- 数据字典：`pnpm db:docs` 用 tbls 容器连接 compose 数据库生成 `docs/05-database/generated/`，并写入迁移目录哈希；docs-gate 校验哈希与"每列都有 L0–L3 注释"。

### 表（迁移 0001_tenancy）

| 表 | 关键列 | RLS / 权限 |
|---|---|---|
| `tenants` | id, code（唯一，登录用）, name, status | 平台级，无 RLS；`guling_app` 只有 select 与 insert / update（name, status）列权限，`code` 创建后不可改；接口层只有平台管理员能调用 |
| `members`（`unique (tenant_id, login)`） | tenant_id, id, login, display_name, password_hash, tenant_roles text[], platform_admin bool, status, failed_logins, locked_until | RLS；`guling_app` 的 insert / update 列权限**不含** `platform_admin` |
| `spaces` | tenant_id, id, name, status, config jsonb, config_revision int | RLS |
| `space_members` | tenant_id, space_id, member_id, roles text[] | RLS |
| `web_sessions` | tenant_id, token_hash, member_id, current_space_id, created_at, last_seen_at, expires_at, revoked_at | RLS |
| `kernel_credentials` | tenant_id, credential_hash, member_id, space_id, session_id, instance_id, parent_session_id, created_at, revoked_at | RLS |

### 无租户上下文的查找（security definer 函数）

所有者创建、`set search_path = pg_catalog, public, pg_temp`（`pg_temp` 最后）且函数体内对象全部带 schema 限定、`revoke execute ... from public`、只 `grant execute` 给 `guling_app`，只按哈希或（租户代码, 登录名）精确查找，只返回必要字段：

| 函数 | 用途 | 返回 |
|---|---|---|
| `auth_login_lookup(tenant_code, login)` | 登录 | tenant_id, member_id, password_hash, status, locked_until, failed_logins（找不到返回空） |
| `auth_web_session(token_hash)` | 每个请求认证 | tenant_id, member_id, current_space_id（未吊销、未过期、成员启用时） |
| `auth_kernel_credential(credential_hash)` | 数据平面每次工具调用（3.1） | tenant_id, member_id, space_id, session_id, instance_id, parent_session_id（未吊销、成员启用时） |

拿到 tenant_id 后，后续读写一律在 `withTenant` 中执行，受 RLS 约束。

### 初始化与提权防护

- `pnpm guling:bootstrap --tenant-code <c> --tenant-name <n> --admin <login>`：以 `guling_owner` 连接创建首个租户与首个管理员（`platform_admin = true`、`tenant_roles = {tenant_admin}`），密码从标准输入或随机生成并只打印一次。
- `platform_admin` 只能由 bootstrap（所有者连接）设置：数据库列权限保证应用角色无法写入。
- 授权规则：`tenant_admin` 可管理本租户成员与空间、授予 `tenant_admin` / `auditor`；不能授予 `platform_admin`；`space_owner` 只能管理本空间成员与空间级角色；`auditor` 只读审计。

### 领域（packages/core）

- `authz.ts`：`can(principal, action, resource)`，动作清单如 `tenant.create`、`space.create`、`space.member.manage`、`audit.read`；纯函数，单测覆盖全部角色。
- `identity.ts`：`IdentityProvider` 接口 `{ authenticate(tenantCode, login, password) }`；`LocalIdentityProvider`（scrypt：N=2^15、r=8、p=1、16 字节盐，常量时间比较；账号不存在时对固定假哈希执行一次 scrypt；所有失败统一 `invalid-credentials`；失败 5 次锁定 15 分钟）。`LoginRateLimiter`：按 IP 令牌桶（内存实现，接口可换 Valkey）。
- `web-sessions.ts`：登录总是签发新令牌；绝对 12 小时、空闲 2 小时；吊销；停用成员时吊销全部。
- `credentials.ts`：内核会话凭据签发、校验、吊销、轮换（ADR-0010）；校验中任何异常返回 `{ ok: false, reason }`；停用成员时吊销全部。
- `admin.ts`：租户 / 空间 / 成员管理用例；角色变更与停用写结构化日志（2.8 改写审计）。〔已由规格 005 取代：与业务变更同事务写入哈希链审计。〕

### packages/crypto

- `ServiceTokenSigner` 接口：`sign(claims, ttl)` / `verify(token, audience)`；默认 Ed25519（node:crypto，JWS compact，`alg: EdDSA`）；国密实现在 4.3 加入。
- `randomToken(prefix)`、`sha256Hex`、`scryptHash` / `scryptVerify`。

### 接口与服务端

- `docs/04-api/openapi/internal.yaml`：`POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/me`、`PUT /api/me/space`、`GET/POST /api/admin/tenants`、`GET/POST /api/admin/spaces`、`GET /api/admin/spaces/{spaceId}/members`、`PUT /api/admin/spaces/{spaceId}/members/{memberId}`、`PUT /api/admin/spaces/{spaceId}/status`、`GET/POST /api/admin/members`、`PUT /api/admin/members/{memberId}/status`、`PUT /api/admin/members/{memberId}/roles`。
- `pnpm gen:contracts`：openapi-typescript 生成 `packages/contracts/src/generated/internal.ts`。
- `apps/server`：Fastify；启动时读取 YAML，按 operationId 注册处理器，请求体 / 参数 / 响应 Schema 取自文档（文档限定在 JSON Schema draft-07 与 2020-12 的共同子集，Fastify 默认 Ajv 可直接使用，Spectral 规则检查）；统一错误 `{ code, message, details?, traceId }`，`message` 中文。Cookie 名 `guling_session`。日志用 pino，脱敏路径：`req.headers.authorization`、`req.headers.cookie`、`req.headers["x-guling-session"]`、`res.headers["set-cookie"]`、`*.password`、`*.token`、`*.credential`。
- compose 新增 `server` 服务（app + kernel 网络），edge 反向代理 `/api`。

## 接口改动
新增 `docs/04-api/openapi/internal.yaml`（上列操作，`x-req` 标注）。

## 数据改动
迁移 `0001_tenancy.sql`：上表 6 张与 3 个 security definer 函数（每列注释 `L<n> 加密:<是|否>`；`password_hash`、`token_hash`、`credential_hash` 为 L3 凭据，存哈希）。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 租户隔离 | RLS + FORCE；应用角色非所有者；仓储强制事务内设置租户 | AC1 隔离测试（compose 数据库，不可用时失败） |
| 无租户查找 | security definer 函数：固定 search_path、撤销 public、只按哈希 / 精确键查找、最少返回字段 | 隔离测试 |
| 账号枚举 | 必须提供租户代码；统一错误；不存在账号也跑 scrypt；IP 限流 | 单测 |
| 提权 | `platform_admin` 列无应用写权限；授权规则单测 | 隔离测试 + 单测 |
| 密码 | scrypt + 盐 + 常量时间比较 + 锁定 | 单测 |
| Web 会话 | 不透明、存哈希、HttpOnly、SameSite=Strict、过期、吊销 | 单测 + 集成 |
| 内核凭据 | 存哈希、绑定会话与实例、失败即拒绝 | AC7、AC9 |
| 服务令牌 | EdDSA、过期、受众 | AC8 |

## 被否决的更简单方案
- 只在应用层过滤 `tenant_id`：一处疏漏即跨租户泄露；RLS 兜底成本低。
- Drizzle ORM：需要维护第二份 Schema 定义，且 RLS 与 `set_config` 仍要手写 SQL（ADR-0015）。

## 验证方式

- `pnpm test`（测试名以 REQ 编号开头）：
  - `packages/core/test/authz.test.ts`（AC4）
  - `packages/core/test/identity.test.ts`（AC5：哈希、常量时间、假哈希、锁定、限流）
  - `packages/core/test/web-sessions.test.ts`、`packages/core/test/credentials.test.ts`（AC5、AC7、AC9：用内存仓储与故障注入）
  - `packages/crypto/test/tokens.test.ts`（AC8）
  - `apps/server/test/openapi-routes.test.ts`（AC10）、`apps/server/test/log-redaction.test.ts`（AC7b）
- `pnpm test:isolation`（连接 compose PostgreSQL；数据库不可用时**失败**而不是跳过）：
  - `packages/db/test/rls.isolation.test.ts`（AC1、AC2、security definer 函数、列权限）
  - `apps/server/test/auth.isolation.test.ts`（登录、跨租户、停用即失效、403）
- `pnpm docs:check`：迁移列注释、数据字典哈希、Spectral。
- `pnpm stack:up && pnpm stack:smoke`：新增登录冒烟。

## 修订记录

- 2026-11-22 注记（[规格 048](../048-platform-admin-authz/spec.md)，步骤 9.7b）：平台角色不隐含任何租户角色。平台标志只保护带平台标志成员的**状态**（`platform.admin-member.status`，实际需要平台身份与 `member.status` 两者）；其租户角色由租户管理员治理（写 `member.tenant-roles` 审计）；任何人不能修改自己的租户角色，平台管理员不再豁免（审查 H1 的含义随之改为此义）；`guling:bootstrap --reset` 恢复 `{tenant_admin}`（去掉审计员）并在 `member.break-glass-reset` 审计中记录前后值。AC5b（首次引导）不变。
