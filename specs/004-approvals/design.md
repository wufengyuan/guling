---
status: approved (autonomous, 2026-11-13)
spec: 004-approvals
adrs: [ADR-0010, ADR-0012, ADR-0013, ADR-0015]
---

# 审批与待办 设计

## 方案

```
DSH 实例 ──mcp__guling__ask_user──▶ server /mcp/i/<instanceId>（MCP Streamable HTTP；不经 edge）
                                        │ 传输层：会话凭据 → CredentialService.verify(凭据, 实例) → CredentialContext
                                        ▼
                                  core/ApprovalService.ask(context, input) ──▶ 审计 → approvals 表 → 事件 approval.requested
工作台 ──GET /api/approvals、POST /api/approvals/{id}/decision──▶ ApprovalService.decide
                                        │ 条件更新 pending → answered/rejected → 审计（失败则撤销）
                                        ├─▶ 会话事件 approval.resolved
                                        └─▶ SessionService.deliver（同一串行队列）──▶ driver.prompt
后台清扫（每分钟）── ops_approvals_to_expire ──▶ expired → 事件 → 按拒绝投递
会话关闭 / 中断 ── SessionService.onSessionEnded ──▶ pending 标 cancelled（只写审计）
```

### 为什么由 server 临时提供 `guling` 工具服务

契约要求模型可见工具只来自会话挂载的 `guling` 服务（REQ-KER-005），`ask_user` 必须在这个挂载上。ADR-0013 说提问工具由工具总线提供、ADR-0010 说凭据由数据平面校验，但工具总线（数据平面，步骤 3.1）尚不存在。因此本步由 server 提供只含 `ask_user` 的最小 `guling` 服务；3.1 起数据平面工具总线成为 `guling` 挂载，`ask_user` 由工具总线以服务令牌转调 server 的 `ApprovalService`，server 的 `/mcp` 端点随之移除（写入路线图 3.1）。`ApprovalService.ask` 接收已校验的 `CredentialContext`，凭据校验在传输层，3.1 转调时 core 接口不变。

生产策略：`HITL_URL` 允许用于生产。`TOOL_BUS_URL` 在 3.1 前被拒绝，是因为那会让 DSH 直连没有 PEP 的数据工具；`ask_user` 不访问任何数据源，只写本租户的待办，身份只来自凭据闸门（会话 starting / active、成员 / 空间 / 租户 active、未吊销未到期）与实例比对，因此不违反该守卫。两者同时配置时拒绝启动。

### 依赖

server 新增直接依赖 `@modelcontextprotocol/sdk@1.32.2`、`zod@4.1.12`（复用工作区已锁定的版本，kernel-contract 与 kernel-port 已在用）。理由：MCP Streamable HTTP 的协议细节（初始化、能力协商、工具列表、错误格式）手写易错，且 DSH 用同一 SDK 作客户端。MCP SDK 只出现在 `apps/server`（传输层），不进入 `packages/core`。被否决的更简单方案：把 `ask_user` 放进 kernel-contract 的测试工具服务——那是测试替身，不能进入生产路径。

Fastify 集成：在 `/mcp/i/:instanceId` 注册 POST 路由（请求体上限 64 KB，JSON 由 Fastify 解析）；路由内 `reply.hijack()`，每个请求新建无状态 `StreamableHTTPServerTransport`（`sessionIdGenerator: undefined`、`enableJsonResponse: true`）与 `McpServer`，调用 `transport.handleRequest(req.raw, reply.raw, req.body)`；GET / DELETE 返回 405。`instanceId` 按启动策略格式校验。

### 领域（packages/core）

- `approvals.ts`
  - 类型：`ApprovalKind = 'question' | 'write'`；`ApprovalStatus = 'pending' | 'answered' | 'approved' | 'rejected' | 'expired' | 'cancelled'`；`ApprovalRecord`（见数据）。
  - 端口：`ApprovalStore { insert, get, listByMember(tenantId, memberId, status, limit), countPending(tenantId, sessionId), resolve(tenantId, id, status, decidedBy, answer) → ApprovalRecord | undefined（只从 pending 迁移）, reopen(tenantId, id, fromStatus)（撤销用：回 pending 并清空处理字段）, cancelForSession(tenantId, sessionId) → ApprovalRecord[] }`；`ApprovalSweepSource { toExpire(limit) }`（跨租户受控函数）。
  - `ApprovalService`（依赖：store、sweepSource、SessionService、TenancyService、AuditSink、Clock、日志、超时配置）
    - `ask(context, { question, options? })`：拒绝带 `parentSessionId` 的上下文；以 `TenancyService.principal(context.tenantId, context.memberId)` 从数据库加载成员当前主体后 `assertCanEnterSpace`（离开空间、成员停用都拒绝）；校验参数；`countPending ≥ 20` 拒绝；生成 id → **审计 `approval.requested`（带待办 id；失败即抛错，不建待办）** → 插入 pending（到期 = 现在 + 类型超时；插入失败补记审计 `approval.request-failed`，接受“有请求审计而无待办”的情形，审计按 id 可对照）→ 会话事件 `approval.requested`。
    - `list(principal, status = 'pending')`：本人待办，最多 200 条，过滤掉已不能进入的空间。
    - `decide(principal, id, { action, text? })`：归属（否则 404）→ `assertCanEnterSpace` → 动作与类型校验（`question` 只接受 answer / reject；answer 需 1–2000 字）→ 条件更新（失败 409）→ **审计 `approval.decided`；失败则 `reopen`（状态回 pending，并把 answer、decided_by、decided_at 清回空）并抛 `unavailable`（503），不投递；`reopen` 本身失败记 alert，待办停在已处理状态且不投递** → 事件 `approval.resolved`（含 `delivered`）→ `SessionService.deliver`。
    - `sweep(limit)`：过期待办条件更新为 expired → 审计（失败记 alert）→ 事件 → 投递"已超时（按拒绝处理）"。
    - `cancelForSession(tenantId, sessionId)`：由会话结束监听调用；标 cancelled → 审计（失败记 alert）；不写会话事件。
    - `startSweeper()` / `stopSweeper()`：每分钟。
  - 标题：问题前 40 字，命中敏感规则时为"待回答的问题"。
  - 投递文本：`[古灵待办 <id 前 8 位>] 已回答：<答复>` / `已拒绝` / `已超时（按拒绝处理）`。
- `sessions.ts` 增加：
  - `deliver(tenantId, sessionId, text, origin)`：无主体的内部入口，会话为 active 时与 `prompt` 共用串行队列，`user.message` 事件带 `origin`；会话不在 active 或队列已满返回 false。
  - `onSessionEnded(listener)`：在关闭（含清扫）与中断完成后回调（终止事件已写）；监听在组合根 `composeServices` 中注册，早于 `main.ts` 的 `reconcileOnStartup()`。
  - 挂载：`SessionConfig.hitlUrl`；配置时挂载 `{ name: 'guling', url: <hitlUrl>/mcp/i/<instanceId>, headers: { x-guling-session: 凭据 } }`（与 `toolBusUrl` 互斥，组合根保证）。挂载地址中的实例 id 由 server 在建会话时写入。

### 数据（迁移 0005_approvals）

| 表 | 关键列 | RLS |
|---|---|---|
| `approvals` | tenant_id, id(uuid), session_id, space_id, member_id, kind(question/write), title(L3), question(L3), options jsonb(L3), status, answer(L3), decided_by, created_at, expires_at, decided_at；FK (tenant_id, session_id) → sessions、(tenant_id, space_id) → spaces、(tenant_id, member_id) → members、(tenant_id, decided_by) → members；索引 (tenant_id, member_id, status, created_at)、(tenant_id, session_id) where pending、(expires_at) where pending | 是 |

应用角色：select、insert；update 只限 (status, answer, decided_by, decided_at)。受控函数 `ops_approvals_to_expire(limit)`（security definer，只返回 tenant_id、id，上限 1000，撤销 PUBLIC）。title、question、options、answer 为 L3 自由文本，纳入 R12，列级加密随步骤 4.3。

### 接口

- internal.yaml：`GET /api/approvals?status=`（listApprovals）、`POST /api/approvals/{approvalId}/decision`（decideApproval，body `{ action: 'answer' | 'reject', text? }`，200 返回待办；400 / 401 / 403 / 404 / 409 / 503）。Schema `Approval`、`ApprovalStatus`。
- AsyncAPI：`approval.requested`、`approval.resolved`（approvalId、status、answer?、delivered）；`user.message` 增加可选 `origin`。
- MCP 工具：`docs/04-api/mcp/guling-tools.md` 登记 `ask_user`（MCP 不属于 OpenAPI，单独成文；3.1 工具总线的工具也登记在此）。

### 运行与部署

- server 环境：`HITL_URL`（compose：`http://server:8080`）、`APPROVAL_TIMEOUT_QUESTION`、`APPROVAL_TIMEOUT_WRITE`（秒，60–604800）。启动守卫抽为纯函数 `validateConfig(env)`，便于测试。
- 清扫：进程内每分钟（与会话清扫相同机制）。arc42 5.5 原计划用 pg-boss 处理审批超时；单副本阶段进程内清扫足够且不新增组件（宪章 5），多副本（7.1）时改用 pg-boss 或数据库咨询锁，5.5 同步注明。

### 需要同步的文档（实现时一并更新）

- `docs/02-architecture/arc42/06-runtime.md` 6.3：改为 ADR-0013 异步流程。
- `05-building-blocks.md`：5.4"审批与人工确认"接口改为 MCP `ask_user` + 新消息投递；5.5 审批超时机制说明。
- `07-deployment.md`：server 的 `/mcp` 端点不经 edge。
- `08-crosscutting.md` 8.2 与 `glossary.md`"会话凭据"：3.1 之前由 server 的 `guling` 端点校验。
- `11-risks.md` R12 与 `roadmap.md` 4.3：加入 approvals 的 title、question、options、answer。
- `roadmap.md` 3.1：接管 `guling` 挂载、`ask_user` 转调 `ApprovalService`、移除 server `/mcp`；2.8：内容补"审批记录"。
- `docs/05-database/design.md`：表清单补 0005；受控函数清单补 `ops_approvals_to_expire`。
- `docs/07-operations/README.md` 配置项表：`HITL_URL`、两个超时变量。
- `docs/04-api/README.md`：MCP 一行指向 `mcp/guling-tools.md`。
- 进展日志：记录"3.1 之前由 server 临时提供 `guling` 端点"与 REQ-APR-001"权限请求"收窄。

## 接口改动
internal.yaml 新增 2 个操作与 2 个 Schema；AsyncAPI 新增 2 类事件、`user.message.origin`；新增 MCP 工具文档。

## 数据改动
迁移 0005_approvals：`approvals` 表（RLS、列注释 L 级）、`ops_approvals_to_expire`。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 调用者身份 | 只信会话凭据（数据库闸门）；实例取自挂载地址并比对；执行者凭据拒绝；离开空间拒绝 | 单测 + 隔离测试（无凭据、错实例、已关闭会话、他人凭据） |
| 待办归属 | 只能看 / 处理本人待办；他人 404；离开空间 403 | 单测 + 隔离测试（跨成员、跨租户） |
| 并发处理 | 条件更新，只有一个成功 | 单测 |
| 滥用 | 每会话 pending ≤ 20；参数长度上限；请求体 64 KB | 单测 |
| 会话不挂起 | 工具立即返回；超时按拒绝投递 | 单测 + 冒烟 |
| 审计失败即拒绝 | 创建前审计；处理后审计失败撤销 | 单测 |
| 暴露面 | 不经 edge；无有效凭据不触达业务 | 隔离测试 + 冒烟（经 edge 访问 /mcp 不可达） |
| L3 文本 | 存表（R12）；审计只记编号与结果 | 记录 |
| 实例冒用 | 同 uid 下被攻破的实例可拿到他会话凭据并改写挂载地址中的实例 id，实例比对对此无防护力（R11，步骤 4.6 以网络身份校验） | 记录 |

## 被否决的更简单方案
- 阻塞式等待人工：受 MCP 60 秒超时限制，会话挂起（ADR-0013）。
- 依赖 ACP `request_permission`：只覆盖已禁用的本地工具（ADR-0013）。

## 验证方式

测试名以 REQ 编号开头。
- `pnpm test`：`packages/core/test/approvals.test.ts`（提问、上限、处理、并发 409、超时、取消不写事件、审计失败的两种语义、归属、空间权限、执行者凭据拒绝）；`packages/core/test/sessions.test.ts`（`deliver` 入队与 active 判断、`onSessionEnded`）；`apps/server/test/config.test.ts`（`validateConfig`：同时配置拒绝、超时越界拒绝、生产 sim-model / TOOL_BUS_URL 守卫）。
- `pnpm test:isolation`：`packages/db/test/rls.isolation.test.ts`（approvals 跨租户、受控函数与 PUBLIC 权限）；`apps/server/test/approvals.isolation.test.ts`（真实数据库 + 假内核，挂载 server 自己的 `guling` 服务：模型调用 `ask_user` → 待办 → 回答 → 会话收到消息并回复；跨成员 / 跨租户；无凭据与错实例被拒）。
- `pnpm stack:up && pnpm stack:smoke`：`tools/stack/src/smoke.ts` 新增"真实 DSH 调用 ask_user → 回答 → 会话继续"与"经 edge 访问 /mcp 不可达"。

## 修订记录

- 2026-11-13（实现审查后，autonomous）：
  - 每会话 pending 上限与"会话仍在进行"的检查改为原子：`ApprovalStore.insert` 在一个事务中先取会话级咨询锁，再查会话状态与计数后插入（原设计为先 `countPending` 再插入，并发可越过上限）；`countPending` 端口移除。
  - 用户处理只在到期前生效（`resolve(..., beforeDeadline)`，超时后 409"待办已超时"），不依赖清扫及时运行。
  - `/mcp` 只在配置 `HITL_URL` 时注册；拒绝 JSON-RPC 批量请求；凭据被拒记日志（实例不匹配为 alert，不记凭据）；503 映射为"服务暂不可用"。
  - `HITL_URL` 与 `MODEL_GATEWAY_URL` 启动时校验为普通 http(s) 地址（`HITL_URL` 不得带凭据、路径、查询、片段）。
  - 迁移 0005：`sessions` 增加唯一键 (tenant_id, id, space_id, member_id)，待办以复合外键与其会话的空间、成员一致；`answered` 必须有答复与处理人。
  - 会话队列计数在写事件失败时回退；审计接收器同步抛错也能被捕获（超时清扫曾因此中止）。
  - 新增风险 R13（server 在 kernel 网络上 `/api` 与 `/mcp` 共用端口，3.1 处理）；工作台 2.9 待办标注"由 agent 提出"。
  - `deliver` / `onSessionEnded` 的测试位于 `packages/core/test/approvals.test.ts`。

- 2026-11-13（规格 005）：审计改为与业务同事务（ADR-0016）。`ask` 的“先审计、插入失败补记 request-failed”与 `decide` 的 `reopen` 撤销被取代，`ApprovalStore.reopen` 移除。
- 2026-11-13（规格 007）：`approval.decided`、`approval.expired`、`approval.cancelled` 的审计载荷补 `after.sessionId`，审计查询可按会话命中待办的处理记录。
- 2026-11-14（步骤 3.1，规格 010）：server 的临时 `/mcp/i/<instance>` 与 `HITL_URL` 已删除；`ask_user` 由数据平面工具总线提供，经服务令牌转调 server 内部接口 `POST /internal/v1/approvals`（以 data-plane 预生成的待办编号幂等）。待办语义与本设计相同。
