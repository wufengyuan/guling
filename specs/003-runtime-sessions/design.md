---
status: approved (autonomous, 2026-11-13)
spec: 003-runtime-sessions
adrs: [ADR-0003, ADR-0004, ADR-0006, ADR-0009, ADR-0010, ADR-0012, ADR-0014, ADR-0015]
---

# 运行时池、会话代理与事件流 设计

## 方案

```
apps/server
  routes(sessions, events SSE, admin instances)
    └─ core/SessionService ──▶ core/RuntimePool ──▶ RuntimeHostPort（launchRemote）──▶ runtime-dsh 容器
            │                        │                 KernelAdapter（组合根注册 DshAdapter）
            │                        └─ instances 表
            ├─ CredentialService（会话凭据，2.3）
            ├─ Workspace（/data/ws 共享卷，渲染 AGENTS.md）
            └─ EventLog（events 表 + 进程内发布 → SSE）
```

### 领域（packages/core）

- `runtime-pool.ts`：`RuntimePool`
  - 依赖端口：`InstanceStore`（instances 表）、`RuntimeLauncher { launch(host, plan): Promise<StdioChannel>; remove(host, id) }`、`KernelRegistry { adapterFor(kernelVersion): KernelAdapter }`、`Clock`。
  - `acquire(tenantId, spaceConfig) → { instanceId, driver }`：按路由键找 ready 且未满的实例；否则启动（`adapter.plan` → `launch` → `connect`）（实例 id 格式见下）。
  - 驱动注册表：instanceId → `KernelDriver`（进程内；单副本）。
  - 监听 `instance.exited`；健康检查：每 10 秒对每个 ready 实例调用 `driver.healthCheck()`（kernel-port 新增可选方法，DSH 方言实现为 ACP `session/list`，超时 5 秒），连续 3 次失败即 `channel.kill()` 并按退出处理。退出处理：标记 failed、通知 SessionService 中断会话（吊销凭据）、按退避重启（同路由键起新实例）。
  - 实例 id：`g<租户 id 前 8 位>-<路由键前 8 位>-<6 位随机>`，满足 LaunchPlan 格式且全局唯一（随机部分冲突时重试）；它同时是 runtime-host 的实例目录名，因此用文本主键。
  - `reconcileOnStartup()`：经受控函数 `ops_live_instances()` 取得全部租户的存活实例，逐一经 runtime-host 删除，并在各自租户上下文中把会话标为 interrupted、吊销凭据（进程内驱动注册表与 attach 令牌在重启后已丢失，这些实例无法再驱动）。
  - `drain(instanceId)`、`restart(instanceId)`；会话数归零的 draining 实例经 runtime-host 删除。
- `sessions.ts`：`SessionService`
  - `create(principal, { spaceId, purpose, preset? })`：`assertCanEnterSpace` → 准备工作目录 → `pool.acquire` → 签发会话凭据（绑定实例）→ `driver.openSession({ workingDirectory, toolMounts })` → 写 sessions 表；任一步失败回滚（关闭内核会话、吊销凭据）。
  - `prompt` / `cancel` / `close` / `list` / `get`：先做归属检查（`member_id = principal.memberId`，否则 404）。每会话一个串行队列，排队上限 4。
  - 内核事件 → `EventLog.append(sessionId, event)`。
- `workspace.ts`：`WorkspaceService`：路径 `/data/ws/<tenantId>/<spaceId>/<memberId>`（只用 UUID，避免路径注入），租户目录写 `.guling-root`，渲染三级 AGENTS.md；文本来自 `instruction_texts`，保存与渲染时都经 `InstructionGuard`（规则：证件号、手机号、病历号模式；3.4 与出域规则共用实现）检查。
- `instructions.ts`：`InstructionService`：按 scope（tenant / space / member）读写；授权：tenant → tenant_admin，space → space_owner 或 tenant_admin，member → 本人。
- 路由键：`routeKey = sha256(tenantId, kernelVersion, JSON(compiled KernelProfile))`；空间内核版本存于 `spaces.config.kernelVersion`（缺省为支持矩阵生产版本）；`KernelRegistry` 只接受支持矩阵中且配置了 runtime-host 的版本。配置变更后 `RuntimePool.reconcileRoutes(tenantId)`：不再被任何空间映射的路由键下的 ready 实例转为 draining。
- 会话最长 7 天：后台任务每 10 分钟关闭到期会话（与凭据 `expires_at` 一致）。
- `events.ts`：`EventLog { append, after(sessionId, seq) }` + 订阅；持久化后再发布。

### 数据（迁移 0003_sessions）

| 表 | 关键列 | RLS |
|---|---|---|
| `kernel_instances` | tenant_id, id(text，见上，全局唯一), route_key, kernel_version, dialect, host, status(starting/ready/draining/failed/stopped), active_sessions, restarts, started_at, updated_at；unique(tenant_id, id) | 是 |
| `sessions` | tenant_id, id(uuid), space_id, member_id, instance_id, kernel_session_id, purpose, preset, status(starting/active/interrupted/closed), title, created_at, updated_at, expires_at, closed_at；FK (tenant_id, space_id)、(tenant_id, member_id)、(tenant_id, instance_id) | 是 |
| `session_events` | tenant_id, session_id, seq(bigint), type, payload jsonb, created_at；主键 (session_id, seq)；FK (tenant_id, session_id) | 是 |
| `instruction_texts` | tenant_id, scope(tenant/space/member), scope_id, content(≤16KB), updated_by, updated_at；主键 (tenant_id, scope, scope_id) | 是 |

另：`kernel_credentials` 增加外键 (tenant_id, session_id) → sessions，以 `not valid` 添加（只约束新行；0001 期间测试数据无对应会话）。受控函数 `ops_live_instances()`（security definer，只返回 tenant_id、id、host、status in (starting, ready, draining)）。

`kernel_session_id` 为 L1（只在服务端使用，不出现在接口响应中）；`session_events.payload` 为 L2（可能含工具结果，3.x 起已句柄化）；`instruction_texts.content` 为 L1（偏好与约定，保存前过规则检查，不得含 L2 以上数据）。

建会话顺序：插入 sessions（starting）→ 签发凭据（外键指向会话）→ `openSession` → 更新为 active；任一步失败：关闭内核会话、吊销凭据、会话标为 closed。

### 接口（internal.yaml 新增）

- `POST /api/sessions`、`GET /api/sessions`、`GET /api/sessions/{sessionId}`、`POST /api/sessions/{sessionId}/messages`（202，异步执行）、`POST /api/sessions/{sessionId}/cancel`、`DELETE /api/sessions/{sessionId}`
- `GET /api/sessions/{sessionId}/events`：SSE（`text/event-stream`，`id: <seq>`，`Last-Event-ID` / `?after=`），OpenAPI 中标 `x-sse: true`，事件载荷 Schema 见 AsyncAPI。
- `GET /api/admin/instances`、`POST /api/admin/instances/{instanceId}/restart`、`PUT /api/admin/spaces/{spaceId}/kernel`
- `GET/PUT /api/instructions/{scope}/{scopeId}`（scope：tenant、space、member）
- 错误码登记：429（会话消息排队已满）、503（runtime-host 不可用）
- AsyncAPI `docs/04-api/asyncapi/session-events.yaml`：`HarnessEvent` 各类型 + `session.interrupted`。

### 运行与部署

- server 组合根：`DshAdapter`（运行时镜像内 bin 路径）、`RuntimeHostPort`（`RUNTIME_HOSTS` 配置：`<内核版本>=<url>`）、`RUNTIME_HOST_SECRET`。
- compose：新增卷 `workspaces`（server 挂 `/data/ws` 读写，runtime-dsh 挂 `/data/ws` 只读）；新增 `sim-model` 服务（kernel 网络，临时模型后端，3.4 由模型网关取代）；server 环境 `MODEL_GATEWAY_URL=http://sim-model:18900/v1`、`RUNTIME_HOSTS=0.2.2-rc.1=http://runtime-dsh:7070`。arc42 07-deployment 同步。
- SSE：先订阅进程内事件，再补读 `after` 之后的历史，按 seq 去重后按序发送。
- 运行时容器中 DSH 进程以只读方式看到 `/data/ws`：本地工具已禁用（ADR-0014），只读挂载是纵深防御。

## 接口改动
internal.yaml 新增上列操作（会话 6、事件流 1、实例 2、空间内核版本 1、指令文本读写 2，共 12 个 operationId）；登记 429 / 503；新增 AsyncAPI 文档。

## 数据改动
迁移 0003_sessions：4 张表（kernel_instances、sessions、session_events、instruction_texts；每列 L0–L3 与加密注释，RLS）、kernel_credentials 到 sessions 的外键（NOT VALID）、受控函数 `ops_live_instances()`。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 会话归属 | 每个会话操作先校验 member_id；他人会话 404 | 隔离测试 |
| 凭据 | 每会话签发、绑定实例；关闭即吊销；事件与响应扫描无凭据 | 隔离测试 AC7 |
| 工作目录 | 路径只由 UUID 组成；运行时只读挂载；AGENTS.md 渲染前规则检查 | 单测 |
| 实例 | 不跨租户；runtime-host 认证与启动策略（规格 001） | 单测 + 冒烟 |
| SSE | 需认证且校验归属；只推送本会话事件 | 隔离测试 |
| 实例管理接口 | authz 新增 `instance.list`、`instance.restart`、`space.kernel`，仅 tenant_admin | 单测（权限矩阵）+ 隔离测试（成员 403） |
| 指令文本 | 按 scope 授权；保存前规则检查；只渲染到对应用户目录 | 单测 |
| 运行时容器可读全部工作目录 | 运行时容器只读挂载整个 `/data/ws`，同容器内实例可读其他租户 / 用户的 AGENTS.md（偏好类、L1）——ADR-0014 残余风险；本地工具已禁用，需 DSH 漏洞才能利用；根治：每实例一个 Pod 并只挂载本租户目录（步骤 4.6）；默认一套部署一个租户 | 记录 |

## 被否决的更简单方案
- 每会话一个实例：资源不可接受（ADR-0003）。
- 事件只走内存不落库：断线续传与审计无法实现。

## 验证方式

测试名以 REQ 编号开头。
- `pnpm test`：`packages/core/test/runtime-pool.test.ts`（假内核 + 内存端口：路由键、上限、退避重启、健康检查挂起、draining、跨租户不共用、启动对账、30 秒内恢复）、`packages/core/test/sessions.test.ts`（归属、队列、回滚、中断 / 关闭 / 到期吊销）、`packages/core/test/workspace.test.ts`、`packages/core/test/instructions.test.ts`、`packages/core/test/authz.test.ts`（新动作）、`apps/server/test/sse.test.ts`。
- `pnpm test:isolation`：`apps/server/test/sessions.isolation.test.ts`（真实数据库 + 假内核，会话挂载 kernel-contract 的测试工具服务：跨成员 404、跨租户、SSE 续传、成员访问实例管理 403、凭据扫描）。
- `pnpm test:contract`：kernel-port 的 `KernelDriver` 新增**可选**方法 `healthCheck?(): Promise<void>` 与能力 `healthCheck: boolean`（ADR-0004：按能力分支）；能力为 false 时运行时池只依赖进程退出检测。契约套件新增用例「REQ-SES-002 健康检查在正常实例上成功」（能力为 true 时运行）；假内核与 DSH 方言（ACP `session/list`）各自实现。
- `pnpm stack:up && pnpm stack:smoke`：新增"建会话 → 发消息 → SSE 收到回复 → 关闭"（真实 DSH + 脚本化模型）。
