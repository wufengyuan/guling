---
status: draft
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
  - `acquire(tenantId, spaceConfig) → { instanceId, driver }`：按路由键找 ready 且未满的实例；否则启动（`adapter.plan` → `launch` → `connect`），实例 id = `t<租户前 8 位>-<哈希前 8 位>-<序号>`（符合 LaunchPlan 格式）。
  - 驱动注册表：instanceId → `KernelDriver`（进程内；单副本）。
  - 监听 `instance.exited`：标记 failed、通知 SessionService 中断会话、按退避重启（同路由键起新实例）。
  - `drain(instanceId)`、`restart(instanceId)`；会话数归零的 draining 实例经 runtime-host 删除。
- `sessions.ts`：`SessionService`
  - `create(principal, { spaceId, purpose, preset? })`：`assertCanEnterSpace` → 准备工作目录 → `pool.acquire` → 签发会话凭据（绑定实例）→ `driver.openSession({ workingDirectory, toolMounts })` → 写 sessions 表；任一步失败回滚（关闭内核会话、吊销凭据）。
  - `prompt` / `cancel` / `close` / `list` / `get`：先做归属检查（`member_id = principal.memberId`，否则 404）。每会话一个串行队列，排队上限 4。
  - 内核事件 → `EventLog.append(sessionId, event)`。
- `workspace.ts`：`WorkspaceService`：路径 `/data/ws/<tenantId>/<spaceId>/<memberId>`（只用 UUID，避免路径注入），租户目录写 `.guling-root`，渲染三级 AGENTS.md；渲染内容先经 `InstructionGuard`（规则：证件号、手机号、病历号模式）检查。
- `events.ts`：`EventLog { append, after(sessionId, seq) }` + 订阅；持久化后再发布。

### 数据（迁移 0002_sessions）

| 表 | 关键列 | RLS |
|---|---|---|
| `kernel_instances` | tenant_id, id(text), route_key, kernel_version, dialect, host, status(starting/ready/draining/failed/stopped), active_sessions, restarts, started_at, updated_at | 是 |
| `sessions` | tenant_id, id(uuid), space_id, member_id, instance_id, kernel_session_id, purpose, preset, status(active/interrupted/closed), title, created_at, updated_at, closed_at | 是 |
| `session_events` | tenant_id, session_id, seq(bigint), type, payload jsonb, created_at；主键 (session_id, seq) | 是 |

`kernel_session_id` 为 L1（只在服务端使用，不出现在接口响应中）；`session_events.payload` 为 L2（可能含工具结果，3.x 起已句柄化）。

### 接口（internal.yaml 新增）

- `POST /api/sessions`、`GET /api/sessions`、`GET /api/sessions/{sessionId}`、`POST /api/sessions/{sessionId}/messages`（202，异步执行）、`POST /api/sessions/{sessionId}/cancel`、`DELETE /api/sessions/{sessionId}`
- `GET /api/sessions/{sessionId}/events`：SSE（`text/event-stream`，`id: <seq>`，`Last-Event-ID` / `?after=`），OpenAPI 中标 `x-sse: true`，事件载荷 Schema 见 AsyncAPI。
- `GET /api/admin/instances`、`POST /api/admin/instances/{instanceId}/restart`
- AsyncAPI `docs/04-api/asyncapi/session-events.yaml`：`HarnessEvent` 各类型 + `session.interrupted`。

### 运行与部署

- server 组合根：`DshAdapter`（运行时镜像内 bin 路径）、`RuntimeHostPort`（`RUNTIME_HOSTS` 配置：`<内核版本>=<url>`）、`RUNTIME_HOST_SECRET`。
- compose：新增卷 `workspaces`（server 挂 `/data/ws` 读写，runtime-dsh 挂 `/data/ws` 只读）；新增 `sim-model` 服务（kernel 网络，临时模型后端，3.4 由模型网关取代）；server 环境 `MODEL_GATEWAY_URL=http://sim-model:18900/v1`。
- 运行时容器中 DSH 进程以只读方式看到 `/data/ws`：本地工具已禁用（ADR-0014），只读挂载是纵深防御。

## 接口改动
internal.yaml 新增上列 8 个操作；新增 AsyncAPI 文档。

## 数据改动
迁移 0002_sessions：3 张表（每列 L0–L3 与加密注释，RLS）。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 会话归属 | 每个会话操作先校验 member_id；他人会话 404 | 隔离测试 |
| 凭据 | 每会话签发、绑定实例；关闭即吊销；事件与响应扫描无凭据 | 隔离测试 AC7 |
| 工作目录 | 路径只由 UUID 组成；运行时只读挂载；AGENTS.md 渲染前规则检查 | 单测 |
| 实例 | 不跨租户；runtime-host 认证与启动策略（规格 001） | 单测 + 冒烟 |
| SSE | 需认证且校验归属；只推送本会话事件 | 隔离测试 |

## 被否决的更简单方案
- 每会话一个实例：资源不可接受（ADR-0003）。
- 事件只走内存不落库：断线续传与审计无法实现。

## 验证方式

测试名以 REQ 编号开头。
- `pnpm test`：`packages/core/test/runtime-pool.test.ts`（假内核 + 内存端口：路由、上限、退避重启、draining、跨租户不共用）、`packages/core/test/sessions.test.ts`（归属、队列、回滚、关闭吊销）、`packages/core/test/workspace.test.ts`、`apps/server/test/sse.test.ts`。
- `pnpm test:isolation`：`apps/server/test/sessions.isolation.test.ts`（真实数据库 + 假内核：跨成员 404、跨租户、SSE 续传、凭据扫描）。
- `pnpm test:contract` 不变。
- `pnpm stack:up && pnpm stack:smoke`：新增"建会话 → 发消息 → SSE 收到回复 → 关闭"（真实 DSH + 脚本化模型）。
