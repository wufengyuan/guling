---
status: approved (autonomous, 2026-11-14)
spec: 010-tool-bus-pep
adrs: [ADR-0018, ADR-0006, ADR-0010, ADR-0012, ADR-0013, ADR-0016]
---

# 工具总线与 PEP 设计

## 方案

```
DSH 会话 ──mount guling──▶ data-plane 172.30.20.30:8091（只绑定 kernel 网络地址）  POST /mcp/i/<instanceId>
                              │ ToolBusService（core）：凭据 → 目录 → PDP → 审计 → 连接器 / 审批 → 裁剪 → 输入防护挂接点
                              ├──▶ 连接器（mcp-kit，app 网络）  每次调用一个 60 秒服务令牌（typ connector）
                              └──▶ server 172.30.10.20:8081（只绑定 app 网络地址）/internal/v1/approvals、/internal/v1/events
server ──写操作获批（后台）──▶ data-plane 172.30.10.30:8092（只绑定 app 网络地址）/internal/v1/writes/<approvalId>/execute
edge ──▶ server 172.30.10.20:8080 /api
```

### 名称

- 连接器名：`^[a-z][a-z0-9-]{1,30}$`（不含 `_`），保留前缀 `guling` 不可用（防止受众冒用，见"服务令牌"）。
- 连接器内工具名：`^[a-z][a-z0-9_]{0,47}$`。
- 总线工具名（模型看到 `mcp__guling__<总线工具名>`）：`<连接器>_<工具>`。连接器名不含 `_`，第一个 `_` 即分隔点，名称唯一可解析。内置工具 `ask_user` 不带连接器前缀（`ask` 不是合法连接器名的冲突：连接器名至少 2 字符且不含 `_`，`ask_user` 会被解析为连接器 `ask`——因此 `ask` 也列为保留连接器名）。
- 两个条目解析出同一总线工具名时两者都不收录并告警。
- 空间配置的 `toolAllowlist` 中写总线工具名（`lab_query`）。`forbiddenTool` 增加一条（规格 007 的控制台校验随之变严，接受这种误杀：失败即拒绝）：名称形如 `<连接器>_<工具>` 时也检查 `<工具>` 部分（连接器声明的 `bash`、`run_code` 变成 `x_bash`、`x_run_code` 仍被拒绝）；总线收录时对连接器内工具名做同样检查，命中即不收录；mcp-kit 启动校验也拒绝这些名称，README 列出保留词（平台禁止清单）。

### 领域（packages/core）

**`tool-policy.ts`（纯函数，PDP）**

```ts
type DataLevel = 'L0' | 'L1' | 'L2' | 'L3';
interface ToolDescriptor { name: string; connector: string | null; tool: string; kind: 'read' | 'write'; level: DataLevel; fieldLevels?: Record<string, DataLevel>; title: string }
interface PolicyInput { tool: ToolDescriptor; spaceRoles: readonly string[]; toolAllowlist: Record<string, string[]>; purpose: Purpose; executor: boolean }
interface Decision { decision: 'allow' | 'redact' | 'deny' | 'needs_approval'; reason: string; allowedLevel: DataLevel }
decide(input): Decision
redact(structured: unknown, tool, allowedLevel): { value: unknown; redacted: number }
```

`fieldLevels` 的键是**路径**：点分隔，数组元素用 `[]`，例如 `patients[].name`、`summary.department`。路径指向对象或数组节点时，该级别作用于整棵子树（子树内更具体的路径可以给出更高级别，取两者较高者），所有级别仍受"≤ 工具级别"约束。目录收录时校验：每个级别在枚举内、**每个字段级别 ≤ 工具级别**（否则工具不收录并告警——工具级别是该工具可能返回的最高级别，PDP 只看工具级别就不会漏掉字段）。

规则顺序（先拒绝后放行）：
1. 内置工具（`connector === null`，即 `ask_user`）→ `allow`（"平台内置工具"）。
2. 执行者会话（`executor`，凭据带 `parentSessionId`）调用连接器工具 → `deny`（"执行者会话尚未开放数据工具"，ADR-0012 的执行者会话在 4.10 实现）。
3. 平台禁止清单命中（总线名或连接器内工具名）→ `deny`。
4. 白名单：`spaceRoles` 中任一角色的 `toolAllowlist[role]` 包含总线工具名 → 继续；否则 `deny`（"空间未对你的角色开放此工具"）。没有配置即拒绝。
5. 允许级别：`research` → L1；`clinical`、`qc_audit` → L2；L3 本步一律不对内核开放（只在域内执行者可见，4.10）。工具级别 ≤ 允许级别 → 继续；否则工具声明了 `fieldLevels` 且存在 ≤ 允许级别的字段 → 记为 `redact`；否则 `deny`（"用途不允许访问该级别的数据"）。
6. `kind === 'write'` → `needs_approval`（第 5 步为 `redact` 时，写操作的执行结果同样裁剪）；否则 `allow` 或 `redact`。

`redact(structured, tool, allowed)`：按路径遍历结果；某路径在 `fieldLevels` 中且级别 > 允许级别 → 值替换为 `[已裁剪：Lx]`；**未被任何路径覆盖的叶子按工具级别处理**（工具级别 > 允许级别时同样替换）——同名键在不同层级不会互相放行。

**结果文本只从结构化结果生成**：连接器返回 `structuredContent` 时，丢弃其 `content` 文本，返回给内核的文本 = 裁剪后的结构化结果的 JSON 序列化。判定为 `redact` 而连接器没有返回结构化结果 → 改判 `deny`（"结果无法按字段裁剪"）。判定为 `allow` 的非结构化结果原样返回（工具级别 ≤ 允许级别，已整体允许）。

**`tool-bus.ts`（PEP 编排，`ToolBusService`）**

端口：`CredentialService.verify`；`TenancyService.principal` / `assertCanEnterSpace`；`SessionStore.get`（用途）；`SpaceConfigStore.read`（白名单、`defaultScope`）；`ToolCatalog`（`list`、`get`）；`ConnectorInvoker.call(connector, tool, args, claims) → { structured?: unknown; text: string }`；`ApprovalGateway.ask` / `requestWrite` → `{ approvalId }`；`DecisionEvents.emit`（尽力而为）；`InputGuard.inspect(text) → text`（本步直通，3.5 接入）；`AuditSink` + `Transactor`；`ToolWriteStore`（见数据）。

`call(instanceId, credential, toolName, args)`：
1. `verify(credential, instanceId)` 失败 → 拒绝（"身份校验失败"），不审计（没有可信租户），记 `credential.rejected` 日志。
2. 上下文：`principal`、`assertCanEnterSpace`、会话（用途）、空间配置。任一失败 → 拒绝（"身份校验失败" / "服务暂不可用"）+ 尽力审计。
3. `catalog.get` 不存在 → `deny`（"工具不存在或暂不可用"）。
4. `decide(...)`。
5. **先审计后动作**（判定已知的路径；转审批时 `approvalId` 由 data-plane 预先生成，作为幂等键随审计与转调一起使用）：`deny`、`needs_approval`、内置工具的 `allow` 在调用 server 之前写 `tool.called`；审计失败 → 拒绝（"服务暂不可用"），不调用 server。随后调用 server（`requestWrite` / `ask`，携带预生成的 `approvalId`；server 对同一 `approvalId` 幂等：已存在则返回该待办）；超时或传输错误时以同一 `approvalId` 重试一次，仍失败 → 补写一条 `tool.called`（`deny`，"服务暂不可用"），并以该 `approvalId` 调用撤销（server 若已创建则取消该待办，`tool_writes` 置 `void`）。这样不会出现"有待办、无审计"，也不会留下模型以为失败、实际仍有效的待办。
6. 连接器读调用（`allow` / `redact`）：调用连接器（claims：租户、空间、成员、会话、用途、数据范围、总线工具名）→ 裁剪 → 输入防护挂接点 → **写 `tool.called`（含 `redacted` 数）**；审计失败 → 结果作废、拒绝。读调用无副作用，作废不留下未审计的变更。连接器失败 → 判定改为 `deny`（"工具暂不可用"）并照写审计。
7. `events.emit(pep.decision)`（失败只记日志）。
8. 返回：`needs_approval` 返回结构化结果 `{ status: 'pending_approval', approvalId }` 与文本"已提交审批（待办 <编号>）……"（ADR-0013）；其余为文本或 `isError` 文本。

任何未预期异常 → 拒绝（"服务暂不可用"）+ 尽力审计。

`executeWrite(tenantId, approvalId)`（内部接口，server 在批准后调用）：
1. **领取与审计同事务**：`writes.claim`（`approved` → `executing`，期望原状态）+ 审计 `tool.write-started`；领取不到 → "该待办不可执行"（防重复）；审计失败 → 回滚，不执行。
2. 复核：会话仍为 active、成员可进入空间、`decide(...)` 仍为 `needs_approval`；不通过 → 置 `failed` + 审计 `tool.write-failed`（"执行前校验未通过"），不调用连接器。这一步只是收回执行，按 ADR-0016 例外处理（审计在保存点内，失败只告警，状态照写），避免状态停在 `executing` 被清扫误报"结果未知"。
3. 调用连接器（claims 增加 `approvalId`，超时 30 秒）。
4. 结果处理与读调用相同：按会话用途裁剪（`redact` 或整体），非结构化且超出允许级别 → 结果文本"执行完成（结果超出可见级别，未展示）"；经输入防护挂接点。
5. 结束：以期望原状态 `executing` 置 `executed` / `failed` + 审计 `tool.write-executed` / `tool.write-failed`——**写入已经发生，按 ADR-0016 例外处理**。若条件更新失败（清扫已把它置为 `unknown`），记 `level: alert` 的 `tool.write-late` 日志，仍补写执行审计，保证执行事实留在链中；（保存点内审计，失败记 `audit.write-failed` 告警，状态照写），理由：外部系统的副作用无法回滚，回滚状态只会让记录与事实不符；`tool.write-started` 已在链中记下"开始执行"。
6. 返回结果文本（≤ 2000 字）。

**`approvals.ts` 修改**
- `requestWrite(context, { connector, tool, title, args })`：主体复核同 `ask`；同一事务插入 `write` 类待办（问题文本 = `工具：<title>\n参数：<JSON，截断 1500 字>`，`sensitiveHint` 照常）、插入 `tool_writes`（`awaiting`）、审计 `approval.requested`（`kind: write`）。每会话待回答上限 20 沿用。
- `decide`：`write` 类接受 `approve` / `reject`（`question` 类仍是 `answer` / `reject`）；同一事务把 `tool_writes` 置为 `approved` / `void`。**提交后立即返回**；`approved` 的执行在后台进行（ADR-0016：事务提交之后才派生）：`WriteExecutor.execute`（立即执行；会话在恢复中时只把投递推迟到会话级恢复之后，规格 009）→ 投递 `[古灵待办 <编号>] 已同意，执行结果：<文本>`。
- 执行调用失败（超时、传输错误）：以期望原状态 `approved` CAS 置为 `failed`（成功时补写审计 `tool.write-failed`，例外路径）：成功 → 投递"已同意，但未能执行：<原因>"；不成功（已被领取）→ 读当前状态：`executed` → 投递结果；`executing` / `failed` → 投递"已同意，执行结果未知，请到业务系统核实（待办 <编号>）"。
- 清扫（已有每分钟一次的待办清扫中增加）：`approved` 超过 5 分钟未领取（server 在提交后、调用前崩溃）→ CAS 置 `failed`、审计 `tool.write-failed`（例外路径）并投递"已同意，但未能执行"；`executing` 超过 5 分钟（data-plane 执行中崩溃）→ 置 `unknown` 并投递"执行结果未知，请到业务系统核实"，审计 `tool.write-failed`（原因 unknown，例外路径）。
- 待办超时与取消：`tool_writes` 同事务置为 `void`。

### 数据（迁移 0009_tool_writes）

`tool_writes`（RLS，force）——只记执行阶段；会话、成员、空间、处理人取自 approvals（复合外键，不重复存储）：

| 列 | 说明 | 级别 |
|---|---|---|
| tenant_id, approval_id | 主键；外键 `(tenant_id, approval_id)` → `approvals (tenant_id, id)` | L1，加密：否 |
| connector, tool | 连接器与连接器内工具名 | L1，加密：否 |
| args | jsonb，写操作参数 | L3，加密：否（4.3 列加密，并入 R12） |
| status | `awaiting` / `approved` / `executing` / `executed` / `failed` / `unknown` / `void` | L1，加密：否 |
| result | 执行结果文本（裁剪后，≤ 2000 字） | L3，加密：否（同上） |
| created_at, updated_at | 时间 | L1，加密：否 |

应用角色：`select`、`insert`，`update (status, result, updated_at)` 按列授予；无 `delete`。路线图 4.3 行加入 `tool_writes.args`、`tool_writes.result`。

### 数据库实现（packages/db）

`PgToolWriteStore`：`insert`、`transition(tenantId, approvalId, from[], to, result?)`（带期望原状态的条件更新，返回是否成功）、`get`、`stale(status, olderThan)`（清扫，平台函数 `ops_stale_tool_writes`，security definer，只返回定位字段）。

### mcp-kit（packages/mcp-kit）

- `createConnector({ name, verifyKey, tools })`：`tools` 每项 `{ name, title, description, kind, level, fieldLevels?, inputSchema（zod shape）, handler(args, context) }`；启动时校验名称规则与"字段级别 ≤ 工具级别"（不合规抛错）。传输：MCP Streamable HTTP，无状态，JSON 响应。工具定义写入 `_meta.guling = { kind, level, fieldLevels }`。处理函数返回对象 → 作为 `structuredContent`（并附同一 JSON 的文本）；返回字符串 → 文本。
- 中间件：每个请求先校验 `Authorization: Bearer <服务令牌>`：Ed25519 签名、未过期、`aud` = 连接器名、`sub` = `data-plane`、`typ` ∈ {`catalog`, `connector`}；失败 401，不进入 MCP 处理。`tools/call` 只接受 `typ: connector` 且带会话 claims 的令牌（目录令牌调用工具 → 401）。
- 处理函数收到 `context = { tenantId, spaceId, memberId, sessionId, purpose, scope, approvalId? }`。
- 测试桩：`startTestConnector(def)`、`testSigner()`。
- 文档 `packages/mcp-kit/README.md` 与可执行示例 `packages/mcp-kit/examples/hello-connector.ts`（测试中启动并经总线调用，保证文档示例可用）。

依赖：`@modelcontextprotocol/sdk` 1.32.2（已锁定）、`zod`（已锁定）、`@guling/crypto`、`@guling/core`（复用 `toolMetaProblem` 声明校验与平台禁止清单，避免连接器端与总线端两份规则漂移；见修订记录）。不新增第三方依赖。

### 服务令牌

- 两对 Ed25519 密钥：data-plane 私钥（server 与连接器持公钥）、server 私钥（data-plane 持公钥）。`Ed25519TokenSigner.fromPem(kid, privatePem?, publicPem)`；`verify(token, { aud, sub, typ })` 同时校验三者（扩展现有接口，旧调用方按 `aud` 校验不变）。
- 类型：`internal`（data-plane ↔ server 内部接口）、`connector`（工具调用）、`catalog`（`tools/list`）。连接器名不能是 `guling` 开头或 `ask`，因此连接器拿到的令牌受众不可能是 `guling-server` / `guling-data-plane`；即使受众被冒用，`typ` 与 `sub` 也不匹配。
- data-plane 内部写执行接口额外要求 `jti` 一次性使用（120 秒内的已见集合），防止 app 网络上的重放触发重复写入（领取 CAS 本就防重复，此为纵深）。
- `pnpm stack:up` 生成密钥（PEM，`deploy/compose/.generated/secrets/`，已忽略）。

### data-plane（apps/data-plane，新进程）

- 组合根：数据库（应用角色）、core 服务、`HttpConnectorInvoker`、`RegistryCatalog`、`ServerApprovalGateway`、`ServerDecisionEvents`。
- MCP 监听（`MCP_HOST:MCP_PORT`）：`POST /mcp/i/:instanceId`；每请求新建 `McpServer`。`tools/list`：凭据无效 → 空列表；有效 → 只列出该会话 PDP 不会直接拒绝的工具（第 1–5 步不为 `deny`）；判定仍在每次调用时重做。批量 JSON-RPC 拒绝；请求体上限 64 KiB。
- 内部监听（`INTERNAL_HOST:INTERNAL_PORT`）：`GET /healthz`；`POST /internal/v1/writes/:approvalId/execute`（令牌 `aud: guling-data-plane`、`sub: guling-server`、`typ: internal`、`jti` 一次性；请求体 `{ tenantId }`）。
- 连接器注册：`CONNECTORS`（JSON：`[{ "name": "…", "url": "…" }]`，启动时校验名称与 URL）；`RegistryCatalog` 启动时与每 60 秒以 `catalog` 令牌调用 `tools/list`，只收录 `_meta.guling` 合法（枚举、路径、字段级别 ≤ 工具级别、名称规则、平台禁止清单）的工具；下线的连接器其工具从目录移除。
- `HttpConnectorInvoker`：每次调用签发 60 秒 `connector` 令牌，JSON-RPC `tools/call` 直接 POST（无状态；连接器为 mcp-kit 无状态服务，测试验证无需先 `initialize`），超时 30 秒。

### server 修改（apps/server）

- 内部监听（`INTERNAL_HOST:INTERNAL_PORT`）：
  - `POST /internal/v1/approvals`：`{ approvalId, context, kind: 'question', question, options? }` 或 `{ approvalId, context, kind: 'write', connector, tool, title, args }` → `{ approvalId }`（同一 `approvalId` 幂等）；
  - `POST /internal/v1/approvals/:approvalId/withdraw`：撤销（待办存在且仍为 pending 时取消，审计 `approval.cancelled`；不存在则 204）；
  - `POST /internal/v1/events`：`{ tenantId, sessionId, type: 'pep.decision', payload }` → 204；
  - 令牌 `aud: guling-server`、`sub: data-plane`、`typ: internal`；server 复核 `context` 中的会话属于该租户、为 active、实例一致（失败即拒绝）。
- 删除 `src/mcp.ts`、`/mcp/i/*` 路由与 `HITL_URL`（配置中出现即拒绝启动并提示改用 `TOOL_BUS_URL`）。
- `TOOL_BUS_URL` 必填：形如 `http(s)://<主机>[:端口]/mcp`（无凭据、查询、片段；路径必须恰为 `/mcp`）；挂载地址 `${TOOL_BUS_URL}/i/<instanceId>`。`DATA_PLANE_INTERNAL_URL` 必填（基础 URL）。
- `HOST`（`/api`）与 `INTERNAL_HOST` 监听地址可配置。
- `WriteExecutor`：调用 data-plane 内部接口（令牌 `typ: internal`、新 `jti`），超时 60 秒。
- 审批处理接口 `decideApproval.action` 增加 `approve`（只对 `write` 类有效，其余组合 400）。

### compose

- 动态分配范围：app 与 kernel 的 ipam 增加 `ip_range`（`172.30.10.128/25`、`172.30.20.128/25`）只供动态分配，固定地址都在其外，避免与其他容器撞车。
- 固定地址：edge app 172.30.10.10；server app 172.30.10.20（仍接入 kernel 网络以出站访问 runtime-host，但两个监听端口都只绑定 172.30.10.20）；data-plane app 172.30.10.30、kernel 172.30.20.30。
- 服务之间一律用固定地址，不用服务名：server 与 data-plane 同在两个网络上，服务名可能解析到对方的 kernel 地址（那里没有监听）。环境变量：server `TOOL_BUS_URL=http://172.30.20.30:8091/mcp`、`DATA_PLANE_INTERNAL_URL=http://172.30.10.30:8092`、`HOST=172.30.10.20`、`INTERNAL_HOST=172.30.10.20`；data-plane `MCP_HOST=172.30.20.30`、`INTERNAL_HOST=172.30.10.30`、`SERVER_INTERNAL_URL=http://172.30.10.20:8081`。edge 只与 server 共享 app 网络，`server:8080` 只会解析到 app 地址，保持不变。
- 健康检查改为访问固定地址（server `http://172.30.10.20:8080/healthz`、data-plane `http://172.30.10.30:8092/healthz`）。
- `TRUSTED_PROXIES` 收窄为 edge 的 `172.30.10.10/32`（连接器与 data-plane 同在 app 网络，不能被当作可信代理）。
- data-plane 镜像：`deploy/docker/node-app.Dockerfile`，`read_only`、`cap_drop: ALL`、非 root。

### 事件与工作台

- AsyncAPI `pep.decision`：`{ tool, decision: allow|redact|deny|needs_approval, reason, redacted?, approvalId? }`。
- 时间线：`pep.decision` 挂到当前轮中最近一个以 `__<tool>` 结尾且尚无判定的工具调用上，显示标签（允许 / 已裁剪 n 项 / 已拒绝 / 待审批）与原因；找不到对应工具调用时作为该轮的一条步骤。
- 待办：`write` 类显示"写操作审批"、问题文本、"同意""拒绝"按钮（`action: approve / reject`）。

### 冒烟

- 网络：runtime-dsh 容器内访问 `http://172.30.10.20:8080/healthz`、`http://172.30.20.x`（server 的 kernel 地址，经 DNS `server` 解析）`:8080`、`http://172.30.10.30:8092/healthz` 失败；`http://172.30.20.30:8091/mcp/i/x` 有 HTTP 响应。
- 原有 ask_user 检查经 data-plane 走通（compose 不放示例连接器：合成临床数据连接器是 3.2）。

### 基准（AC9）

独立命令 `pnpm bench:pep`（不放进隔离套件，避免机器负载导致的不稳定）：真实数据库，**单租户**（最坏情况：审计按租户串行），预热 500 次，随后以 500 次 / 秒的固定速率发起 5000 次调用（内置连接器桩，耗时不计入），测量 PEP 判定耗时（凭据校验、上下文查询、PDP、审计）。P95 ≥ 20 ms 时以非零退出；结果写入进展日志。运行环境：本机 compose 数据库。

## 接口改动

- 新文件 `docs/04-api/openapi/data-plane-internal.yaml`（`executeWrite`）与 `docs/04-api/openapi/server-internal.yaml`（`createApproval`、`postSessionEvent`）；`gen:contracts`。
- `internal.yaml`：`decideApproval.action` 增加 `approve`。
- `asyncapi/session-events.yaml`：`pep.decision`。
- `docs/04-api/mcp/guling-tools.md`：提供方改为 data-plane；连接器工具命名、判定结果文本、`pending_approval` 结构化结果。

## 数据改动

迁移 `0009_tool_writes.sql`：`tool_writes` 表与 `ops_stale_tool_writes` 函数（见上）。

迁移 `0010_tool_context.sql`（实现中新增，见修订记录）：PL/pgSQL security definer 函数 `auth_tool_context(hash)`，按会话凭据哈希一次返回租户、成员、空间、会话、实例、父会话、用途、该成员在空间内的角色与空间配置；闸门与 `auth_kernel_credential` 相同（凭据未吊销未过期、租户与成员启用、会话 starting / active），另要求成员仍在该空间（`space_members`）。只授予应用角色执行权。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 令牌 | 会话凭据只在 data-plane 校验，不发给连接器；连接器令牌 60 秒、受众为连接器名、`typ connector`；内部接口校验 `aud`、`sub`、`typ`，写执行接口 `jti` 一次性；保留连接器名 | crypto、mcp-kit 单测；隔离测试 |
| PEP | 逐次判定；未知、白名单外、平台禁止、级别超出、执行者会话一律拒绝；`tools/list` 只隐藏不判定 | PDP 单测（每种判定）；隔离测试 |
| 裁剪 | 字段级别 ≤ 工具级别；按路径裁剪，未覆盖叶子按工具级别；文本只从裁剪后的结构化结果生成；无法裁剪即拒绝；写操作结果同样裁剪 | PDP 单测；tool-bus 单测 |
| 失败即拒绝 | 凭据、上下文、PDP、审计、server、连接器异常 → 拒绝；读调用审计失败结果作废；先审计后转调 | 故障注入单测（NFR-SEC-003） |
| 审计 | 每次调用一条 `tool.called`；写操作 `tool.write-started`（失败即不执行）与 `executed` / `failed`（例外路径） | 单测 + 隔离测试 |
| 写操作 | 只在审批后执行；原子领取；执行前复核；超时 / 崩溃状态如实告知 | 单测 + 隔离测试 |
| 网络（R13） | 按网络绑定监听地址；服务间固定地址；可信代理收窄 | 冒烟 |
| 残余风险 | 服务令牌在 app 网络明文传输、60 秒内可重放（读调用与内部事件接口不做一次性校验）；登记 R17，4.6 以 mTLS / NetworkPolicy 消除 | 记录 |
| 敏感数据 | 日志不含参数与结果；写操作参数与结果为 L3（R12） | 代码审查 |

## 被否决的更简单方案

- 继续由 server 提供 `guling` 挂载：权限执行点与控制面同一故障域，违反 ADR-0006。
- data-plane 直接写 approvals 与事件表：server 进程内的事件订阅与会话队列收不到（ADR-0018）。
- 连接器复用会话凭据：连接器可冒充会话。
- `tools/list` 列出全部工具：模型会反复尝试不可用的工具；只隐藏不影响安全。
- 每次调用建立 MCP 客户端会话：额外初始化往返。
- `tool_writes` 复制审批状态与会话字段：两处状态会不一致；只记执行阶段并以复合外键关联。

## 偏离

- REQ-DP-003"角色 × 空间生成工具白名单写进 preset"：空间实例由空间内不同角色的成员共享，profile 中无法按成员区分白名单；改为 `tools/list` 按会话过滤（等效于"写进该会话可见的工具集"）+ 每次调用 PEP 再校验。PRD 加注记。
- 流水线顺序：REQ-DP-002 / arc42 8.3 写"行过滤与字段裁剪 → 写操作转审批"；实际写操作在调用连接器之前转审批（没有结果可裁剪），其执行结果在执行时裁剪。行过滤由连接器按数据范围执行。
- 时间线子 agent 展示推迟到 4.10（执行者会话），路线图新增该步骤。

## 需要同步的文档

- ADR-0018 定稿；arc42 `05`（data-plane、mcp-kit 构件与依赖规则）、`06`（工具调用路径）、`07`（部署：data-plane、固定地址）、`08`（8.2 / 8.3）、`11`（R13 消除、R12 扩展、R17 新增）。
- `docs/04-api/README.md`、`docs/04-api/mcp/guling-tools.md`；`docs/05-database/design.md`（0009、0010）、数据字典；`docs/07-operations/README.md`（配置项、密钥、可信代理）。
- `PRD-data-plane.md`（REQ-DP-003 偏离注记）、`PRD-tenancy.md`（REQ-TEN-006 第 1 条由连接器执行）；`glossary.md` 会话凭据条目；规格 004 设计（临时 `/mcp` 已移除）。
- `.dependency-cruiser.cjs`：`apps/data-plane` 只依赖 core / db / crypto / contracts / mcp-kit 与 MCP SDK（允许名单）；`packages/mcp-kit` 只依赖 core、crypto、MCP SDK 与 zod（arc42 05 "允许依赖"列同步）。
- 路线图：3.1 REQ 列补 REQ-APR-001/002/003；4.3 行加入 `tool_writes`；新增 4.10 执行者会话；进展日志。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `apps/data-plane/test/catalog.test.ts`（合法 `_meta.guling`、名称规则、保留名、重名两者都不收录、字段级别 > 工具级别不收录、平台禁止、刷新与下线移除）；`apps/data-plane/test/mcp.test.ts`（`tools/list` 按会话过滤、凭据无效返回空列表、批量拒绝）；`apps/server/test/tool-bus.isolation.test.ts` |
| AC2 | `packages/core/test/tool-bus.test.ts`（顺序、四种判定、先审计后转调、审计内容；故障注入：凭据存储、上下文、PDP、审计、server、连接器异常 → 拒绝；读调用审计失败结果不返回；转调失败补 deny 审计） |
| AC3 | `packages/core/test/tool-policy.test.ts`（规则逐条、执行者会话、路径裁剪与同名键、未覆盖叶子、文本只从结构化结果生成、无结构化结果改判拒绝） |
| AC4 | `packages/core/test/approvals.test.ts`（`requestWrite` 同事务、`approve` 后台执行与投递、执行失败 CAS、清扫 `approved` / `executing`、超时 `void`、恢复中先等会话）；`tool-bus.test.ts`（`executeWrite` 领取与 `write-started` 同事务、审计失败不执行、复核失败、重复执行被拒、结果裁剪、结束审计例外）；`apps/server/test/tool-bus.isolation.test.ts`（端到端：写工具 → 待办 → 同意 → 连接器收到写入 → 结果投递） |
| AC5 | `packages/mcp-kit/test/connector.test.ts`（模板、`_meta.guling`、启动校验、令牌中间件、测试桩）；`packages/mcp-kit/test/example.test.ts`（示例连接器按数据范围过滤）；`apps/server/test/tool-bus.isolation.test.ts`（README 示例连接器原样注册到总线并经总线调用） |
| AC6 | `packages/crypto/test/crypto.test.ts`（`sub`、`typ`、有效期上限、密钥配对）；`connector.test.ts`（过期 / 受众 / 签名 / `typ` 拒绝，目录令牌不能 `tools/call`）；`apps/server/test/tool-bus.isolation.test.ts`（连接器收到的 claims 与会话一致、不含会话凭据）；`apps/data-plane/test/internal.test.ts`（写执行令牌绑定待办与租户、一次性 `jti`、按 `data-plane-internal.yaml` 比对响应） |
| AC7 | `apps/server/test/config.test.ts`（`TOOL_BUS_URL` 必填与形态、`HITL_URL` 拒绝）；`apps/server/test/tool-bus.isolation.test.ts`（内部接口令牌 `aud` / `sub` / `typ`、复核会话）；`apps/server/test/approvals.isolation.test.ts`（`/mcp/i/*` 返回 404；ask_user 经 data-plane）；冒烟（网络可达性）。`config.test.ts` 中 `HITL_URL` 用例改为"拒绝" |
| AC8 | `apps/workbench/test/timeline.test.ts`（判定挂到工具调用）；`ApprovalList.test.tsx`（写操作同意 / 拒绝）；`event-types.test.ts` |
| AC9 | `pnpm bench:pep`（`e2e/bench/pep.bench.ts`）；`packages/core/test/tool-bus.test.ts`（单次上下文查询） |

## 修订记录（实现偏离，2026-11-14）

实现与审查中的偏离，均经文档一致性审查与安全审查：

1. **单次上下文查询（NFR-PERF-002）**：初版每次调用 5–7 次数据库往返，基准 P95 3.8 秒。新增迁移 `0010_tool_context.sql`（`auth_tool_context`，PL/pgSQL 以缓存执行计划——SQL 函数的 security definer 每次重新规划，约 8.6 ms）与 core 端口 `ToolContextSource`（`packages/db` 的 `PgToolContextSource`）；上文"上下文"一步改为一次查询。不注入 `contexts` 时仍走原多服务路径（单测用）。`Database.transaction` 把 `begin` 与租户 `set_config` 合并为一次往返（租户 id 先按 UUID 校验）；新增 `Database.platformQuery`（单语句、不开事务，只用于平台函数）。
2. **PEP 接受 `starting` 会话**：内核在 `session/new` 期间就列工具，`starting` 时拒绝会导致会话看不到 `ask_user`；与迁移 0004 的凭据闸门一致。**写执行的复核仍只接受 `active`**（安全审查后收紧）。
3. **mcp-kit 依赖 `@guling/core`**：复用声明校验与平台禁止清单（宪章 5：一份规则，避免漂移）；依赖规则与 arc42 05 已同步。
4. **data-plane 两个监听用 node:http 手写校验**，未用 OpenAPI 驱动的 Fastify（只有一个写执行接口与一个 MCP 端点，引入 Fastify 不划算）；`apps/data-plane/test/internal.test.ts` 按 `data-plane-internal.yaml` 比对状态码与响应结构，防止漂移。server 内部接口仍为 OpenAPI 驱动。
5. **`ToolBusService` 的 `tool.called` 审计不包 `inTenant`**：单条审计由审计接收器在自己的租户事务中提交，没有同事务的业务写入，不违反 ADR-0016；写操作的领取与 `tool.write-started` 仍同事务。
6. **测试与基准位置**：基准在 `e2e/bench/pep.bench.ts`（需要 server 组合根建会话；server 包新增 exports `./composition`、`./bootstrap`）；端到端隔离测试在 `apps/server/test/tool-bus.isolation.test.ts`（server 测试以 devDependency 使用 data-plane 与 mcp-kit），内部接口用例并入其中，未单独建 `internal.isolation.test.ts`。
7. **安全审查后的加固**：`redact` 只按自有、合法的声明查级别（原型链属性名如 `constructor` 曾可绕过裁剪），字面键含 `.` / `[]` 等字符时不借用已声明路径的级别；空间配置畸形时拒绝并审计；模型给的不合格式工具名在审计中记为 `<invalid>`；服务令牌有效期上限 300 秒并校验 `iat`、`fromPem` 校验密钥配对；写执行令牌绑定 `approvalId` 与 `tenantId`；目录收录校验名称、标题（≤ 100）与描述类型；写操作参数上限改为 8192 字符（数据库 jsonb 文本 ≤ 16384 兜底）；密钥目录 0700。data-plane 与 server 共用应用数据库角色登记为 R18（4.3 以 OpenBao 动态凭据与专用角色消除）。
8. **连接器错误结果（规格 011）**：`shape` 遇连接器 `isError` 时不再按"无结构化结果"拒绝，而是按工具级别整体放行或屏蔽错误文本（"工具返回错误（详情超出可见级别，未展示）"），判定与审计照旧；`executeWrite` 中同类错误为 `failed` + "详情超出可见级别，未展示"（原先会落到"执行完成（结果超出可见级别，未展示）"，与失败状态矛盾）。mcp-kit 新增 `ToolFailure`（连接器声明的固定失败文本）。
10. **输入防护（规格 014）**：`InputGuard` 端口签名改为 `inspect(value) → { value, hits }`（结构化值在序列化之前检测），默认实现为规则版 `ruleInputGuard`；`tool.called` 与写执行审计载荷增加 `injection`；结果超过 64 KiB 拒绝。
9. **实体句柄（规格 012）**：`ToolDescriptor` 增加 `identifiers` / `handleParams`；`ToolBusService` 增加可选依赖 `HandleService`：读调用、转审批与写执行都在调用连接器（或创建待办）之前解析声明参数中的句柄；`shape` 在裁剪的同一遍历中换句柄并先写映射。

## 验证方式

`pnpm check`、`pnpm test:isolation`、`pnpm test:contract`、`pnpm bench:pep`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。
- 2026-11-16 注记（规格 038 / 步骤 6.4）：插件目录（`PluginCatalog`）与运维连接器目录分开刷新；`mcpRpc` 对所有连接器禁止重定向并按流限制字节数（4 MiB，插件 256 KiB / 目录 128 KiB）；`catalog.tool-skipped` 等日志中的连接器字符串去掉控制字符并截断到 64 个字符（`logSafe`）；`CONNECTORS` 拒绝 `p-` 前缀。
- 2026-11-23 注记（规格 024，步骤 4.10a，ADR-0029）：
  - `auth_tool_context` 对执行者凭据返回执行者闸门字段（执行者编号、委派工具子集、执行模型及其目录 `egress` / `backend`、是否交出过 L3、台账纪元）与回合来源 `turn_origin`；父会话的用途、preset 快照与插件草稿取自根会话（迁移 0039）；共享实例会话也写回合标记，回合来源对共享与个人实例一致（安全审查 M1，迁移 0043）；
  - 每个连接器字符串（任何会话）把 U+27E6 / U+27E7 及其 `\uXXXX` 转义形式中和为 `[` / `]`；带 L3 标记的参数不发往未声明在域内的连接器（`l3-marker-args`）；`delegate_executor` 为平台内置工具（规格 024 AC2）。
