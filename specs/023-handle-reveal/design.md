---
status: approved (autonomous, 2026-11-15)
spec: 023-handle-reveal
adrs: [ADR-0028, ADR-0019, ADR-0022, ADR-0025, ADR-0018, ADR-0016]
---

# 句柄解析显示 设计

## 方案

### 总览

```
浏览器 ──POST /api/sessions/{id}/handle-reveals──▶ server（登录、会话归属、签内部令牌）
                                                    │ POST /internal/v1/handles/reveal（app 网络，一次性令牌）
                                                    ▼
                                              data-plane
  1 上下文（会话、成员、空间、授权、紧急访问；数据库时间）→ 核实身份、用途规则 reveal
  2 限流（请求频率，键为核实后的身份）
  3 披露记录（本会话、now() − 24 小时之内）
  4 PDP 按原调用 identifyingArgs 对产生句柄的工具重判 + 范围比较
  5 去重句柄预算（先写表再计内存）
  6 读映射 → 句柄 DEK 解密 → 重算 HMAC 核对
  7 人工轮次信号（只告警）
  8 审计 handle.revealed（提交成功才继续）
  9 返回 { results, hideAfterSeconds }
                                                    │
浏览器 ◀──────────── 原样转发（no-store，不记录）─────┘
```

- 第 1、3、6、7 步是只读查询，第 5 步是一次写入，都在租户上下文中执行（RLS）。
- 第 8 步由审计接收器在自己的租户事务中提交（与 `tool.called` 相同）。
- 明文只存在于第 6–8 步的内存与响应体中。

### 策略（`packages/core/src/access-policy.ts`）

- `PurposeRule` 增加 `reveal: 'identifiers' | 'none'`。`checkPolicy` 改为恰 5 个键，未知取值即抛错。
- `ACCESS_POLICY.version = 2`：clinical 为 `identifiers`；qc_audit 与 research 为 `none`。

#### qc_audit 为何拒绝（协调者决定）

- 宪章"拿不准就拒绝"：质控人员查看真实标识，涉及"最小必要"与访问目的，是否正当须由合规（院方）确认，目前没有确认。
- 拒绝的代价可以接受：qc_audit 会话仍按 L2 看到句柄与脱敏事实。写操作待办只显示句柄，但审批人须勾选"我已在业务系统中核实"，即 4.11 之前的状态再加一道确认。
- 后续开放只是策略数据改动：升策略版本、改期望表、补测试，不需要改代码路径（见"后续"）。
- 新导出 `createRevealRule(policy)`：要求策略已登记，返回 `(purpose: string) => 'identifiers' | 'none'`；未知用途为 `none`。另导出 `ruleReveal = createRevealRule(ACCESS_POLICY)`。
- 不改 `Decision` 结构：PEP 对 PDP 输出的校验（规格 017 AC6）不变。
- `access-policy.test.ts` 期望表加 `reveal` 列；66 格判定只改版本号。

### 披露记录

**登记哪些句柄**（安全审查 H1）：

- 收集器在 `redact` 时为声明为标识的结果字段生成句柄，记下"本次新生成的句柄"集合 `minted`（只在内存中）。
- 登记集合：
  - 读调用，且本次 `resolveArgs` 的已解析集合为空时：`disclosed = minted ∩ appearsIn(最终返回值)`；
  - 解析过任何输入句柄的调用，以及全部写执行结果：`disclosed = ∅`（安全审查 H1 残余，严格方案）；
  - `appearsIn` 在序列化前遍历最终返回值的字符串叶子与键，按句柄边界规则取出句柄。
- **理由**：模型可以把任意句柄放进参数。
  - 初稿只排除输入句柄本身，但 `get_patient(mrn: h_A)` 这样的调用还会返回同一患者的其他标识（如身份证号），它们会作为新句柄被登记。一个从未披露给本会话的输入句柄，就这样洗成了该患者全部标识的披露。
  - 只排除"与输入相关"的句柄做不到：data-plane 不知道结果中哪些标识属于同一个人。因此整次调用不登记，失败即拒绝。
  - 写执行的参数同样来自模型，结果属于同一对象，一律不登记。
- **后果**：以句柄为输入的查询所返回的标识不能显示。用户应显示最初披露的那个句柄（按条件查询、不带句柄输入时得到的）；待办显示的正是写参数中的句柄，它通常就是最初披露的那个，不受影响。

**写入时机**（改变规格 012 的顺序）：

- 规格 012 在 `redact` 之后立即 `flush` 映射，再做回显检测与输入防护。本规格把 `flush` 移到最后：
  - 回显检测、输入防护（替换之后）、结果大小检查以及其他拒绝分支全部通过之后，返回之前；
  - 一条语句写映射与披露。
- 任何检查拒绝时，映射与披露都不写（映射只在结果交出时才需要）。
- 语句失败或碰撞时，按规格 012 拒绝（"服务暂不可用"），不新增失败路径。
- 执行者会话也登记（统一路径），显示时按 AC3 第 1 条拒绝。

**参数**：`HandleService.collector(tenantId, connector, disclosure)` 新增第三个参数，类型为 `Disclosure`：

- `sessionId`；
- `tool`（连接器内的工具名）；
- `scope`：`'own' | 'space'`；
- `identifyingArgs`：本次 PDP 输入的原值（安全审查 L3）；
- `grantId?`；
- `breakGlassId?`。

`flush(disclosed)` 接收最终的登记集合（可为空；为空时语句只写映射）。调用方 `ToolBusService.shape` 从 `CallState` 与本次 `Decision` 取得这些值：

- 读调用的 `scope` 为 `Decision.scope`；`breakGlassId` 只在 `scopeRaised` 时带上；
- 写执行不登记披露，传空的登记集合（映射照常写入）。

**语句**：`HandleStore.save(tenantId, rows, disclosure, disclosed)` 仍是一条语句，在规格 020 的 `save` 上增加一个数据修改 CTE：

```sql
disc as (
  insert into handle_disclosures (tenant_id, session_id, handle, connector, tool, scope, identifying_args, grant_id, break_glass_id)
  select $1, $s, h, $c, $t, $scope, $ia, $g, $b from unnest($disclosed::text[]) h
  on conflict (tenant_id, session_id, handle, connector, tool, scope, identifying_args)
    do update set last_at = now()
)
```

`last_at` 每次披露都更新，没有精度放宽（安全审查 L2）。

**读取**：`HandleStore.disclosures(tenantId, sessionId, handles)` 返回 `{ handle, connector, tool, scope, identifyingArgs }[]`。

- 条件为 `last_at > now() - interval '24 hours'`，在数据库内计算，会话接口与待办接口相同；
- 不以待办创建时间放宽（安全审查 L2）。

### 显示服务（`packages/core/src/handle-reveal.ts`，新）

**端口**：

- `RevealContextSource.load(tenantId, memberId, sessionId)` → `RevealContext | undefined`：
  - `RevealContext` 的字段：`sessionMemberId`、`parentSessionId`、`spaceId`、`purpose`、`roles`（成员 ∪ 有效授权）、`config`（空间配置）、`regularMember`、`grantId`、`breakGlass`（id、minutes、elapsedSeconds）；
  - 只在成员、空间、租户为 active，且成员能进入空间（成员关系或有效授权）时返回，否则 `undefined`；
  - 实现 `PgRevealContextSource`：**一条普通查询**，在租户上下文中连接 `sessions`、`members`、`spaces`、`tenants`、`space_members`、`space_grants`、`break_glass`。条件与 `auth_tool_context` 相同，只是以 `(member, session)` 定位而非内核凭据，且不限会话状态。
  - 这些表的所需列在规格 019 矩阵中已授予 `guling_dataplane`，不新增函数（被否决方案见下文）。
- `PendingWriteSource.load(tenantId, memberId, approvalId)` → `{ sessionId, createdAt, connector, tool, args } | 'not-found' | 'not-pending'`：
  - 查 `approvals`（本人、`kind = write`）与 `tool_writes`；
  - `args` 以规格 020 的列密钥环解密（data-plane 已有 `guling-tenant-*` 的 `decrypt`）；
  - 状态不是 `pending` 或已过期（数据库时间）为 `not-pending`。
- `HandleStore`：
  - 上文的 `disclosures`；
  - 现有的 `load`；
  - 规格 020 的 `open` 与 HMAC 核对：新增 `HandleService.reveal(tenantId, handles)`，返回 `Map<handle, { namespace, value } | 'unavailable'>`；与 `resolveArgs` 共用解密与核对代码，不复制。
- `ToolCatalogView.find(connector, tool)` → `ToolDescriptor | undefined`：当前目录（data-plane 的 `RegistryCatalog`）。
- `RevealBudgetStore`（M3）：
  - `record(tenantId, memberId, handles)`：upsert `counted_at = now()`；
  - `snapshot(tenantId)`：近 24 小时的行，供启动重建；
  - `purge()`：删除 24 小时以前的行。
- `HumanTurnSource.lastUserMessageAt(tenantId, sessionId, before?)`（H2）：只读 `session_events` 的 `type = 'user.message'` 与 `created_at`。
- `AuditSink`，以及 `Pdp`、`ruleReveal`、`RevealLimiter`、`log`、`clock`（只供限流计数；授权中的时间一律取数据库时间）。

**`RevealService.inSession({ tenantId, memberId, sessionId, handles })`**：

1. **校验输入**：1–20 个、去重、格式。不合规为 `invalid`（server 已按 OpenAPI 校验，这里再校验一次；令牌的 `hs` 已由路由核对）。
2. **上下文（核实身份）**：`ctx = contextSource.load(...)`。依次判定，每种都写 `handle.reveal-denied` 并返回对应错误：
   - `undefined`，或 `ctx.sessionMemberId !== memberId` → `not-found`（他人会话不区分"不存在"）；
   - `ctx.parentSessionId !== null` → `reveal-forbidden`；
   - `ruleReveal(ctx.purpose) !== 'identifiers'` → `reveal-purpose`。
3. **请求频率**：`limiter.request(tenant, member)`。只在第 2 步核实之后调用（M3）：未核实的成员不创建桶。不通过即 `rate-limited`。
4. **披露**：`rows = store.disclosures(tenant, session, handles)`。没有任何行的句柄 → `not-disclosed`。
5. **重判**：对每个句柄，在它的各条披露记录上逐条尝试，任一条通过即"可显示"；全部失败时，`scope-narrowed` 优先于 `not-permitted`。逐条检查的内容：
   - 映射的实体类型要到第 7 步读映射后才知道，所以这里只判定工具；第 7 步再核对命名空间中的连接器与类型。
   - `tool = catalog.find(row.connector, row.tool)`：不存在、没有声明 `identifiers` → `not-permitted`。
   - `d = pdp({ tool, roles: ctx.roles, toolAllowlist: ctx.config.toolAllowlist, purpose: ctx.purpose, executor: false, identifyingArgs: row.identifyingArgs, scope: … })`（L3：沿用原调用的值）。`scope` 的各项来自 `ctx`，与 `ToolBusService` 组装 `PolicyInput` 的函数共用。
   - `d` 经 PEP 现有的输出校验（规格 017 AC6）。不合法即整个请求 `unavailable`，并记 alert。
   - 要求 `d.decision` 为 allow / redact（披露只来自读工具；工具已变为写工具即不成立），否则 → `not-permitted`；`d.allowedLevel < L2` → `not-permitted`。
   - `row.scope === 'space' && d.scope !== 'space'` → `scope-narrowed`。
6. **预算**：`limiter.reveal(tenant, member, 可显示的句柄)`：
   - 不够即整个请求 `rate-limited`（写 `handle.reveal-limit-hit`，至多每 10 分钟一条）；
   - 够则先 `budgetStore.record` 再计入内存，写失败即 `unavailable`。
7. **解密**：`HandleService.reveal(tenant, 可显示的句柄)`：
   - 映射的命名空间连接器 ≠ 披露记录的连接器，或类型不在该工具声明的标识类型中 → `not-permitted`；
   - 解密或核对失败 → `unavailable`（完整性失败另有 alert，规格 020）。
8. **人工轮次信号**（H2）：`humanTurns.lastUserMessageAt(tenant, session)` 早于 30 分钟或不存在，即发 `no-human-turn` 告警。只告警，不改变结果。
9. **审计**：`audit.record({ type: 'handle.revealed', tenantId, actor: memberId, target: sessionId, after: { path: 'session', purpose, policy, scope: 当前范围, grantId?, breakGlassId?, revealed, withheld } })`。抛错即返回 `unavailable`，丢弃明文。
   - 当前范围取第 5 步判定中最宽的 `d.scope`；
   - `breakGlassId` 只在某个 `space` 披露因紧急访问而通过时带上；
   - `revealed` 为句柄列表；`withheld` 为 `{ handle, reason }`。
10. **返回**：`{ results, hideAfterSeconds: 120 }`；`limiter.observe(...)` 记录 `withheld` 数，用于 `probing` 告警。

**`RevealService.forApproval({ tenantId, memberId, approvalId })`**：

1. **待办**：`w = pendingWrites.load(...)`。`not-found` 与 `not-pending` 各自写 `handle.reveal-denied` 并返回。
2. **上下文**：`ctx = contextSource.load(tenant, member, w.sessionId)`，判定同 `inSession` 第 2 步；然后做请求频率检查（同第 3 步）。
3. **写工具复核**：`wt = catalog.find(w.connector, w.tool)`。
   - 不存在 → 全部 `not-permitted`；
   - `pdp(…wt…, identifyingArgs: true)` 不是 needs_approval → 全部 `not-permitted`（执行前复核也会失败）。
4. **取句柄**：按 `wt.handleParams` 取 `w.args` 中整串匹配句柄格式的顶层参数，至多 10 个。
5. **先查披露**（M4）：
   - `store.disclosures(tenant, w.sessionId, handles)`，只取连接器为 `w.connector` 的行；
   - 没有的 → `not-disclosed`，不读映射、不解密。
6. **重判与预算**：同 `inSession` 第 5–6 步。
7. **所见即所执行**：只对通过第 5–6 步的句柄读映射，按执行时的规则核对：映射存在、命名空间恰为 `<w.connector>:<声明类型>`、解密与核对通过。
   - 映射不存在或命名空间不符 → `not-disclosed`（与未披露同码，M4）；
   - 解密或核对失败 → `unavailable`；
   - 实现与 `resolveArgs` 共用同一函数，只是返回值保留在本服务内，不交给连接器。
8. **人工轮次信号**：待办创建前 30 分钟内本会话没有 `user.message` 即告警（`humanTurns.lastUserMessageAt(tenant, session, before: approvals.created_at)`）。
9. **审计与返回**：同 `inSession` 第 9–10 步；审计 `path: 'todo'`、`approvalId`；结果按参数名返回 `{ param, handle, status, entityType?, value?, reason? }`。

**失败即拒绝**：

- 任一端口抛错 → `unavailable`，不返回任何明文。
- 已解密的值只保存在本次调用的局部变量中，函数返回后不留引用。
- 日志只记成员、会话、计数与原因码，不记句柄以外的任何内容。

### 限流（`packages/core/src/handle-reveal-limits.ts`）

- `RevealLimiter`（注入 `clock` 与 `RevealBudgetStore`）：
  - **租户预检**（复审，低）：`precheck(tenantId)`，令牌桶容量 300、每秒补 10，键为已验证令牌中的 `tenantId`；至多 10000 个桶，满了即拒绝新键、不淘汰。由 data-plane 路由在验证令牌签名之后、读请求体与调用服务之前调用；不通过即 429，不查数据库、不写审计，alert 日志每租户每分钟至多一条。
  - **请求频率**（进程内存）：
    - 复用 `RateLimiter`（`identity.ts`）的令牌桶算法，容量 20、每 3 秒补 1；
    - 键只取核实后的 `(tenant, member)`。每租户至多 5000 个桶，满了即拒绝新键（429，alert `handle.reveal-bucket-full`），**不淘汰**已有的桶（M3）。
    - `RateLimiter` 现有的整体清空行为不用于此处：本类自带按租户分组、有上界的 `Map`。
  - **去重句柄**（持久化，M3）：
    - 表 `handle_reveal_budget` 每个（租户, 成员, 句柄）一行，记 `counted_at`。
    - 每成员 1 小时窗口 = `counted_at` 在 1 小时内的行数，24 小时窗口同理；租户 1 小时窗口 = 该租户 `counted_at` 在 1 小时内的行数。
    - 判定使用内存镜像，写入先落表（`record` 把 `counted_at` 设为现在）再更新内存。
    - 在窗口内已计过的句柄不再计入该窗口；超出 1 小时、未超出 24 小时的句柄，再次显示时只计入 1 小时窗口。
    - 内存有界：每成员 ≤ 300 项，每租户 ≤ 2000 项（1 小时）与成员数 × 300（24 小时，受成员数限制）。
  - **启动重建**：data-plane 启动时对每个 active 租户（租户上下文中）调用 `snapshot`，重建内存镜像。重建失败即拒绝启动显示路由（返回 503），工具总线不受影响。
  - **清理**：维护任务每 10 分钟调用 `purge`。
  - **`reveal(tenant, member, handles)`**：先计算新增数。任一预算不够即返回 `{ ok: false, budget, retryAfter }`，**不计入任何一项**（不部分扣减）；够则一并计入。
  - **异常检测**：
    - `burst`：10 分钟窗口去重 ≥ 50；
    - `probing`：10 分钟窗口 `withheld` ≥ 10；
    - `tenant-volume`：租户 1 小时窗口 ≥ 200（租户预算的 10%，H2 调低）；
    - `no-human-turn`：由服务第 8 步给出。
    - 告警键为 `(kind, tenant, member?)`，1 小时内至多一次。调用方写 `handle.reveal-anomaly`（失败只告警）与 `level: alert` 日志。
- **多副本**：每个副本以表为准、启动时重建，但副本之间的内存不即时一致，最坏为副本数倍的预算（4.6 另定）。
- 数值是常量，不提供配置（spec"不做"）；试点后按需求另定。

### data-plane（`apps/data-plane`）

- **路由**：`internal.ts` 增加 `POST /internal/v1/handles/reveal`。
  - **令牌**：`verifier.verify(token, { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' })`，另要求：
    - `claims.act === 'handle-reveal'`；
    - `tenantId`、`memberId`、`sessionId` / `approvalId` 与请求体逐项相等，否则 401；
    - 会话路径：`claims.hs` 等于按请求体重算的 `hex(suite.hash(sorted(handles).join('\n')))`，否则 401（L1）；待办路径的令牌带 `hs` 即 401；
    - `jti` 经 `OneTimeIds` 一次性；
    - 随后调用 `limiter.precheck(claims.tenantId)`，不通过即 429（不读请求体以外的任何东西）。
  - 两类令牌互不通用：
    - 写执行令牌没有 `act`，因此不能用于本路由；
    - 待办显示令牌带 `approvalId`，若被截获可能被拿去调用写执行路由，因此写执行路由增加检查：带 `act` 声明的令牌一律 401。
  - **请求体**：≤ 2 KiB，`additionalProperties: false`，二选一。
  - **错误映射**：`invalid` 400、`not-found` 404、`reveal-purpose` / `reveal-forbidden` 403、`approval-not-pending` 409、`rate-limited` 429（`Retry-After`）、其余 503。
  - **响应头**：`cache-control: no-store`。
- **组合**（`composition.ts`）：
  - `PgRevealContextSource`、`PgPendingWriteSource`（列密钥环同规格 020）、`PgRevealBudgetStore`、`PgHumanTurnSource`、`HandleService`（已有）、`RegistryCatalog`（已有）、`rulePdp`、`ruleReveal`、`auditSinkWithLog`、`RevealLimiter`；
  - 启动时重建预算镜像，维护任务每 10 分钟清理；
  - 组合根不接受注入的 `pdp`（与规格 017 相同的测试断言）。
- **日志**：
  - 路由的日志与告警只含 `path`、成员、会话 / 待办 id、计数、原因码；
  - 异常对象经 `String(error)` 前须确认不含值：解密路径的错误统一为固定文本，`log-redaction` 类测试覆盖。

### server（`apps/server`）

- **路由**：`POST /api/sessions/{sessionId}/handle-reveals`、`POST /api/approvals/{approvalId}/handle-reveals`，按 OpenAPI 校验（ADR-0015）。
  - **登录**：`requireCtx`。
  - **归属预检**：会话或待办属于本人，否则 404。这只是让错误更早返回；授权仍以 data-plane 为准。
  - **转发**：`DataPlaneRevealClient`（与写执行客户端同一个签名器、同一个 data-plane 地址），令牌 `{ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', act: 'handle-reveal', jti, tenantId, memberId, sessionId | approvalId, hs? }`（`hs` 只在会话路径），有效期 60 秒；超时 5 秒。
  - **原样回传**：data-plane 的状态码与响应体原样回传（只允许 200 / 400 / 403 / 404 / 409 / 429 / 503，其余映射为 503）；`Retry-After` 透传。
  - **响应头**：`cache-control: no-store`（`/api/*` 已统一设置）与 `pragma: no-cache`。
- **不缓存、不记录**：
  - 路由处理函数不把响应体赋给任何长生命周期对象；
  - 路由级关闭请求体与响应体日志（Fastify 默认不记录请求体与响应体，测试断言保持如此）；
  - `REDACT_PATHS` 增加 `*.value` 与 `*.handles`（纵深）；
  - 错误处理器不把 data-plane 的响应体写进日志。
- **可观测**（4.7 接入 OpenTelemetry 时）：这两个路由的 span 不得记录请求体与响应体（写入 4.7 的约束清单）。
- **`getBreakGlassAudit`**：查询的事件类型增加 `handle.revealed`（规格 017 AC16 修订）。
- **核实声明**（M5）：`ApprovalService.decide` 接受可选的 `attestation: 'verified-in-source-system'`，只与写操作待办的 `approve` 同时出现，否则 400；写入 `approval.decided` 审计载荷 `attestation`。server 不据此放行或拒绝。

### 工作台（`apps/workbench`）

- **`api/client.ts`**：
  - 新增 `revealHandles(sessionId, handles)` 与 `revealApprovalHandles(approvalId)`；
  - 不经过任何接口缓存，失败消息只用本地固定文案（不显示服务端返回的消息体以外的内容，且服务端消息本就不含值）。
- **`reveal/RevealStore.ts`**（新，纯 TS，可单测）：
  - 状态：每个视图一个 `Map<handle, { value, entityType, hideAt } | { withheld: reason, retryAt }>`。
  - 清除时机：
    - `hideAt` 到期（`hideAfterSeconds`）；
    - `visibilitychange` 为 hidden；
    - 登出、任何 401（`client.ts` 的现有清缓存钩子同时清它）；
    - 切换会话或空间（视图卸载）。
  - 不使用 Web Storage、IndexedDB、`history.state` 与 URL；单测以替身断言这些接口从未被调用。
- **`components/HandleText.tsx`**（新）：
  - 把文本按 `/(?<![a-z2-7_])h_[a-z2-7]{20}(?![a-z2-7_])/g` 切分，句柄渲染为标记，其余为文本节点。
  - 标记显示类型名（`patient` → "患者"，词表在 `i18n/zh.ts`，未知类型只显示句柄）与缩写句柄 `h_abcd…wxyz`（`title` 为完整句柄）。
  - 用于 `Conversation`（助手与用户消息）、`Timeline`（工具输出）、`ApprovalList`（问题文本）。
- **会话视图**：
  - 标记上的"显示"按钮调用 `revealHandles`；一条消息含 2 个及以上句柄时，在消息末尾提供"显示本条全部"（≤ 20 个）。
  - research 与 qc_audit 会话（`Session.purpose`）不渲染按钮：工作台以常量 `REVEAL_PURPOSES = ['clinical']` 判断，只影响显示；授权以服务端为准（不一致时得 403）。
- **`ApprovalCard`**（写操作）：
  - 挂载时若 `status === 'pending'`、所属会话用途在 `REVEAL_PURPOSES` 中，且本卡片 10 分钟内没有请求过，即调用 `revealApprovalHandles`；qc_audit 会话的待办不请求，直接显示核实警告与复选框；
  - "涉及对象"区按参数列出值与类型；
  - 有 `withheld` 或请求失败时，显示警告与"我已在业务系统中核实"复选框，勾选前"同意"不可用；勾选后 `api.decide` 带 `attestation: 'verified-in-source-system'`（M5）。
- **发送前替换**（`Conversation` 的发送函数）：
  - 对当前视图 `RevealStore` 中已显示且长度 ≥ 4 的值，按长度降序整串替换为句柄；
  - 发生替换时提示一次；
  - 单测覆盖。
- **不做部分遮蔽**：
  - 病历号的部分遮蔽（如 `SYN****5678`）既不能可靠核对，又不减少审计负担；
  - 显示即显示完整值，默认与到期后只显示句柄。
- **复制**：不拦截 `copy` 事件，不提供复制按钮（理由见规格 AC11）。
- **样式**：已显示的值使用醒目底色与"已显示"标签，避免与句柄混淆。不渲染 Markdown（arc42 8.7a 不变）。

### 审计载荷示例（合成）

```json
{ "type": "handle.revealed", "actor": "<member uuid>", "target": "<session uuid>",
  "after": { "path": "todo", "approvalId": "<uuid>", "purpose": "clinical", "policy": 2, "scope": "own",
             "revealed": ["h_aaaaaaaaaaaaaaaaaaaa"], "withheld": [{ "handle": "h_bbbbbbbbbbbbbbbbbbbb", "reason": "not-disclosed" }] } }
```

## 接口改动

- **`docs/04-api/openapi/internal.yaml`**（公共，标签 `handles`）：
  - 两个操作 `revealSessionHandles`、`revealApprovalHandles`，`x-req: [REQ-DP-004, REQ-APR-001]`；
  - Schema：
    - `HandleRevealRequest`：`handles`，`minItems: 1`、`maxItems: 20`、`uniqueItems: true`，元素 `pattern: '^h_[a-z2-7]{20}$'`；
    - `HandleRevealItem`：`handle`、`status`（`revealed` / `withheld`）、`entityType`、`value`（`maxLength: 1024`）、`reason`（`not-disclosed` / `not-permitted` / `scope-narrowed` / `unavailable`）、`param`（仅待办）；
    - `HandleRevealResult`：`results`、`hideAfterSeconds`；
  - 错误码登记：`reveal-purpose`、`reveal-forbidden`、`approval-not-pending`、`reveal-rate-limited`；
  - 响应头 `Cache-Control`、`Pragma`、`Retry-After`（429）；
  - `getBreakGlassAudit` 的描述增加 `handle.revealed`；
  - `decideApproval` 请求体增加可选 `attestation`（`enum: [verified-in-source-system]`），描述写明"只与写操作的 approve 同用，记入 `approval.decided`，是声明不是控制"。
- **`docs/04-api/openapi/data-plane-internal.yaml`**：
  - `POST /internal/v1/handles/reveal`（`operationId: revealHandles`，`x-req: [REQ-DP-004]`）：令牌声明的说明（含 `hs`）、二选一请求体（`oneOf`，两支均 `additionalProperties: false`）、同构响应与错误；
  - 头部说明补"带 `act` 的令牌不能用于写执行"。
- 运行 `pnpm gen:contracts`；`apps/data-plane/test/internal.test.ts` 按 YAML 比对。
- 会话事件（AsyncAPI）：无改动——显示不产生任何会话事件。
- MCP 工具：无改动——总线不提供显示工具，内核与模型无法触发显示。

## 数据改动

迁移 `0023_handle_disclosures.sql`（预计 `0023`，在规格 022 的 `0022` 之后；见规格"顺序与前置"），随后 `pnpm db:docs`。

`handle_disclosures`：

| 列 | 说明 | 级别 / 加密 |
|---|---|---|
| tenant_id | 租户 | L1，加密：否 |
| session_id | 披露给的会话 | L1，加密：否 |
| handle | 句柄 `h_…` | L2，加密：否（不可逆假名，同 `entity_handles.handle`） |
| connector | 产生它的连接器 | L1，加密：否 |
| tool | 产生它的工具（连接器内名称） | L1，加密：否 |
| scope | 披露时的数据范围 `own` / `space` | L1，加密：否 |
| identifying_args | 原调用 PDP 输入的 `identifyingArgs` | L1，加密：否 |
| grant_id | 披露时成员关系来自的授权（可空） | L1，加密：否 |
| break_glass_id | 范围被紧急访问提升时的紧急访问 id（可空） | L1，加密：否 |
| first_at | 首次披露（数据库时间） | L1，加密：否 |
| last_at | 最近披露（数据库时间，每次披露都更新） | L1，加密：否 |

- **键与约束**：
  - 主键 `(tenant_id, session_id, handle, connector, tool, scope, identifying_args)`（文本复合主键，同 0011 的例外理由：本身就是查找键）；
  - `check (handle ~ '^h_[a-z2-7]{20}$')`；`check (scope in ('own','space'))`；
  - `check (break_glass_id is null or scope = 'space')`；`check (last_at >= first_at)`。
- **外键**：`(tenant_id, session_id) references sessions (tenant_id, id) on delete cascade`。`purge_session`（0017）删除会话行时级联删除，函数与 `session.purged` 载荷不变。
- **RLS**：启用并 force，`tenant_id = current_setting('app.tenant_id')::uuid`。
- **授权**（在规格 019 矩阵上新增一行）：

  | 对象 | `guling_app`（server） | `guling_dataplane` | `guling_gateway` | `guling_archiver` |
  |---|---|---|---|---|
  | `handle_disclosures` | — | select、insert、update (`last_at`) | — | — |
  | `handle_reveal_budget` | — | select、insert、update (`counted_at`)、delete | — | — |
  | `session_events` | 不变 | select (`tenant_id, session_id, seq, type, created_at`)——不含 `payload` | 不变 | 不变 |

  - `handle_disclosures` 没有 delete。
  - 索引：主键已覆盖 `(tenant_id, session_id, handle)` 前缀查询。
`handle_reveal_budget`（M3）：

| 列 | 说明 | 级别 / 加密 |
|---|---|---|
| tenant_id | 租户 | L1，加密：否 |
| member_id | 显示者 | L1，加密：否 |
| handle | 句柄 | L2，加密：否 |
| counted_at | 最近一次计入预算的时间（数据库时间） | L1，加密：否 |

- 主键 `(tenant_id, member_id, handle)`；索引 `(tenant_id, counted_at)`；RLS 启用并 force；外键 `(tenant_id, member_id) references members (tenant_id, id) on delete cascade`。
- **数据级别**：迁移注释逐列标注上表的级别与加密。两表都不含 L3，不在规格 020 的加密列清单中。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 租户隔离 | 全部查询在租户上下文中（RLS）；披露记录与映射按租户；内部令牌声明的租户与请求体一致 | `handle-reveal.isolation.test.ts`（他租户句柄、他租户会话）；`rls.isolation.test.ts` |
| 成员 / 会话隔离 | 只显示本人、本会话的披露；他人会话 404；同空间成员借句柄得 `not-disclosed` | 同上 |
| 数据权限不扩大 | 用途规则、成员关系、白名单、级别、范围按当前状态重判；`space` 披露只在当前仍为 `space` 时显示 | `handle-reveal.test.ts` 逐条 |
| research | 策略 `reveal: none`；本就没有句柄与披露 | 策略期望表；单测；冒烟 |
| qc_audit | 策略 `reveal: none`（待合规确认）；有披露记录但不能显示；待办须勾选核实 | 策略期望表；单测；隔离测试；冒烟 |
| 令牌 | 一次性 `jti`、`act` 区分、声明与请求体绑定、会话路径 `hs` 绑定句柄列表；写执行令牌与显示令牌互不通用 | `internal.test.ts` |
| 被攻破的 server | 真实上限：能以任一在职成员身份建会话、驱动内核产生披露，因而取得每个租户、任一在职成员当前范围内、预算以内的真实标识，并看得到经过它的明文；data-plane 对它而言是受预算限制的解密服务。限制与发现：持久化预算、`tenant-volume`（10%）与 `no-human-turn` 告警、data-plane 写的审计（ADR-0028，R35） | 单测（预算持久化与重建、告警）；风险登记 |
| 洗白（H1） | 解析过任何输入句柄的调用、写执行结果与未交出的结果都不登记披露 | `tool-bus.test.ts`（句柄输入查询返回的关联标识、写结果、被拒结果） |
| 未核实请求压垮数据库 | 按令牌租户的预检限流，先于上下文查询、数据库与拒绝审计 | `internal.test.ts` |
| 句柄有效性信号（M4） | 待办路径先查披露再读映射；未披露与无效同码 | `handle-reveal.test.ts` |
| 审计 | 每次请求一条，先审计后返回，失败即拒绝；载荷只有句柄与原因码 | 单测（故障注入）；泄漏测试扫描 `audit_events` |
| 出域 / 内核 | 显示路径不经内核与模型网关；总线不提供显示工具；不产生会话事件 | 泄漏测试；MCP 工具清单测试不变 |
| 敏感数据存储 | server 不写库、不缓存、不记录；data-plane 不缓存明文；浏览器只在内存且定时清除 | 泄漏测试（全库扫描、日志）；工作台单测 |
| 加密 | 解密只用规格 020 的句柄 DEK 与 HMAC 核对；server 对句柄 KEK 仍无任何能力 | 规格 020 的 OpenBao 策略测试不变（H1）；本规格不新增策略 |
| 失败即拒绝 | 端口异常、PDP 输出不合法、审计失败、限流计数异常 → 不显示 | 单测 |
| 枚举 / 试探 | 未知与未披露同一原因码；批量上限、预算、`probing` 告警 | 单测 |
| 用户粘贴回对话 | 发送前替换（便利）；出域仍由 EgressGuard 拦截登记格式（R19 (f) 不变） | 工作台单测；e2e |
| 截屏 / 复制 | 不控制；审计为手段（如实声明） | — |
| 核实声明（M5） | 勾选"已在业务系统核实"随同意请求记入 `approval.decided`；是声明，不是控制（R19 (c)） | `approvals.test.ts`；`ApprovalList.test.tsx` |

## 被否决的更简单方案

见 ADR-0028（只看用途与成员关系、回连接器核对范围、浏览器直连 data-plane、端到端加密、按空间配置）。另：

- **新增 security definer 函数 `auth_reveal_context`**：
  - data-plane 对所需各表已有 select 授权，普通查询即可在 RLS 下完成；
  - 新函数要管理授权与搜索路径，没有带来额外的约束力。否决。
- **由 server 提供待办中的句柄**：被攻破的 server 可以借某个待办的名义提交任意句柄。改由 data-plane 从 `tool_writes.args` 按声明自行取出。
- **以审计表作为披露来源**（`tool.called` 载荷中列出句柄）：
  - server 角色对 `audit_events` 有 insert 权，能伪造来源；
  - 审计按 JSON 查询也慢。否决。
- **限流计数只放进程内存**（初稿方案）：重启即清零，且被攻破的 server 可借未知成员键挤占桶。安全审查 M3 后改为持久化去重计数、只以核实后的身份作键、桶数有上界。
- **披露在映射写入时就登记**（初稿方案）：会把输入句柄的回显与被拒的结果也算作披露（H1）。改为在全部检查之后、按最终返回值登记。
- **不要披露窗口**：责任关系变化（转科、出院）后，句柄在会话历史中可无限期显示。以 24 小时窗口限制陈旧度。
- **待办点击才显示**：仍要多一步操作，盲批会以"懒得点"的形式继续存在；审批人本人自动显示，成本只是一条审计。

## 待决问题

- **预算数值**（每成员 100 / 小时、300 / 天，租户 2000 / 小时）：试点前按目标科室的病区规模复核；调整即改常量并记入进展日志。

## 后续

- **合规确认之后再开放 qc_audit**：
  - 须取得合规（院方）书面确认；
  - 改 `ACCESS_POLICY` 为版本 3（qc_audit `reveal: identifiers`），同步期望表；
  - 补测试：`access-policy.test.ts`（v3 期望表）、`handle-reveal.test.ts`（qc_audit 可显示，审计 `purpose: qc_audit`）、`handle-reveal.isolation.test.ts`、工作台 `REVEAL_PURPOSES`、冒烟；
  - 经安全审查，并记入进展日志。

## 需要同步的文档

- **ADR-0028** 定稿（accepted）。ADR-0019、ADR-0022、ADR-0025 的"补充"段按 ADR-0028"对既有 ADR 的修订"写入（ADR-0025 含"data-plane 对 server 而言是受预算限制的解密服务"）。
- **PRD 数据平面**（REQ-DP-004）验收标准补一句："（4.11）域内会话本人按用途与当前权限，在工作台与写操作待办中显示本会话近期披露的句柄对应的真实值；解析在数据平面，先审计后返回，research 永不解析，明文不进入内核、模型、日志与 server 存储。"
- **arc42**：
  - `05` data-plane 构件增加显示服务；
  - `06` 增加显示的运行时序；
  - `08`：8.4 补"L3 直接标识可经显示路径向域内会话本人显示"，8.7 补 `handle.*` 事件，8.7a 补 `HandleText` 与清除规则；
  - `11`：
    - R19 (c) 改为"由 4.11 消除；显示不出来时的'已在业务系统核实'是审批人声明（记入 `approval.decided`），不是控制"；
    - 新增剩余风险（暂记 R35）："被攻破的 server 能以任一在职成员身份驱动会话产生披露，因而取得每个租户、任一在职成员当前范围内、预算以内的真实标识，并看到经过它的明文；data-plane 对它是受预算限制的解密服务。限制与发现：持久化预算、`tenant-volume` 与 `no-human-turn` 告警、data-plane 写的审计。另：24 小时窗口内的责任关系变化；多副本之间预算镜像不即时一致。"。
- **规格修订注记**：
  - 规格 010（写执行令牌拒绝 `act`）；
  - 规格 012（"不做"中的 4.11 已交付；映射 `flush` 移到回显检测、输入防护与大小检查之后，同一语句登记披露）；
  - 规格 004 / 010（`decideApproval` 的 `attestation`）；
  - 规格 017（策略 v2、`getBreakGlassAudit` 包含 `handle.revealed`、"不做"中紧急访问时查看真实值改为本规格 AC5）；
  - 规格 019（授权矩阵增加 `handle_disclosures`、`handle_reveal_budget` 两行，`session_events` 对 data-plane 的列级 select）。
- **规格 021 设计**：规格 021 原语清单增补：句柄列表杂凑 `hs`，SHA-256 / SM3，经 `CryptoSuite.hash`（测试 `NFR-CMP-001 原语清单：句柄列表杂凑 hs`）。
- **`docs/05-database/design.md`** 与数据字典（`pnpm db:docs`）。
- **`docs/01-requirements/glossary.md`**：新增"披露记录"（data-plane 登记的"某句柄已按某会话当时的权限交给该会话"）与"显示 / reveal"（域内会话本人经数据平面查看句柄对应的真实值，先审计后返回）两条。
- **`docs/04-api/README.md`** 若有接口清单则补两条。
- **`docs/07-operations/README.md`**：`handle.reveal-*` 告警的处置（核实成员、必要时停用成员、检查 server 完整性）。
- **`docs/08-compliance/`**：显示路径对"最小必要"与访问留痕的对照；qc_audit 显示的合规确认事项（见"后续"）。
- **路线图与进展日志**：
  - 4.11 行补"规格 023、ADR-0028，在 4.3b 之后实现"；
  - 进展日志记录本规格的起草与审查结论。

## 验收标准 → 测试

测试名以 REQ-DP-004（及对应的 REQ / NFR）开头。

| AC | 测试 |
|---|---|
| AC1 | `packages/core/test/access-policy.test.ts` · `REQ-DP-002 策略 v2 的 reveal 列：clinical identifiers、qc_audit 与 research none，66 格判定不变、版本号 2`；同文件 · `REQ-DP-002 策略自检拒绝缺少或未知的 reveal 取值、createRevealRule 只接受已登记策略、未知用途为 none` |
| AC2 | `packages/core/test/entity-handles.test.ts` · `REQ-DP-004 收集器带披露参数、同一批写入映射与披露、写入失败即拒绝`；`packages/core/test/tool-bus.test.ts` · `REQ-DP-004 读调用登记披露：范围、identifyingArgs、scopeRaised 时带 breakGlassId、授权带 grantId、research 不登记`；同文件 · `REQ-DP-004 不洗白：以句柄为输入的读调用返回的关联标识（同一患者的身份证号）不登记且不可显示、写执行结果不登记任何披露、回显检测 / 输入防护 / 结果过大被拒的结果不登记披露也不写映射`；`packages/db/test/rls.isolation.test.ts` · `NFR-SEC-001 handle_disclosures：RLS 跨租户为 0 行、guling_app 无任何权限、guling_dataplane 无 delete 且只能 update last_at、会话删除时级联`；`apps/server/test/tool-bus.isolation.test.ts` · `REQ-DP-004 披露与映射同一语句写入、每次披露更新 last_at` |
| AC3 | `packages/core/test/handle-reveal.test.ts` · `REQ-DP-004 会话内显示授权：第 1–6 条逐条失败即不显示、原因码、未知与未披露同码、多条披露任一通过、24 小时边界严格（23:59 可显示、24:00 不可）、按原调用 identifyingArgs 重判、工具已变为写工具即 not-permitted`；同文件 · `NFR-SEC-003 显示失败即拒绝：上下文、披露、映射、解密各端口异常与 PDP 输出不合法时 unavailable 且不返回值` |
| AC4 | `packages/core/test/handle-reveal.test.ts` · `REQ-APR-001 写操作待办显示：按当前声明取参数、命名空间与执行一致、窗口为 now − 24 小时而非待办创建时间、写工具复核不通过即 not-permitted`；同文件 · `REQ-DP-004 待办路径先查披露：未披露时不调用映射与解密端口，未披露与命名空间不符同为 not-disclosed`；`apps/server/test/handle-reveal.isolation.test.ts` · `REQ-APR-001 待办显示（真实数据库）：tool_writes.args 解密、他人待办 404、非 pending 409` |
| AC5 | `packages/core/test/handle-reveal.test.ts` · `REQ-TEN-007 紧急访问结束后 space 披露为 scope-narrowed、同时有 own 披露仍可显示、显示审计带 breakGlassId`；同文件 · `REQ-TEN-006 授权结束后不能显示、授权期间审计带 grantId`；`apps/server/test/break-glass.isolation.test.ts` · `REQ-TEN-007 getBreakGlassAudit 包含 handle.revealed` |
| AC6 | `packages/core/test/handle-reveal.test.ts` · `REQ-TEN-005 research 与 qc_audit 在会话与待办两个接口上均 reveal-purpose、不调用映射与解密端口、qc_audit 有披露记录仍拒绝`；`apps/server/test/handle-reveal.isolation.test.ts` · `REQ-TEN-005 research 与 qc_audit 会话显示 403 并写 handle.reveal-denied` |
| AC7 | `apps/data-plane/test/internal.test.ts` · `REQ-DP-004 显示接口按 data-plane-internal.yaml 比对、act 与声明绑定、重放 401`；同文件 · `NFR-SEC-002 写执行令牌不能用于显示、显示令牌不能用于写执行、hs 与句柄列表不符 401、待办令牌带 hs 401`；同文件 · `REQ-DP-004 租户预检限流：超限 429 且不调用上下文端口、不查数据库、不写审计，桶满拒绝新键`；`apps/server/test/openapi-routes.test.ts` · `REQ-DP-004 显示路由按 internal.yaml 注册与校验`；`apps/server/test/handle-reveal.test.ts` · `REQ-DP-004 server 转发：hs 按排序后的句柄计算、状态码白名单、no-store 与 pragma、Retry-After 透传、超过 20 个 400`；`packages/core/test/approvals.test.ts` · `REQ-APR-002 核实声明：只与写操作 approve 同用否则 400、记入 approval.decided、不改变处理结果` |
| AC8 | `packages/core/test/handle-reveal.test.ts` · `REQ-AUD-001 显示审计：一请求一条、全部 withheld 也写、载荷字段、不含原值、审计失败 503 且不返回值`；`apps/server/test/handle-reveal.isolation.test.ts` · `REQ-AUD-001 显示审计入链且链校验通过` |
| AC9 | `packages/core/test/handle-reveal-limits.test.ts` · `REQ-DP-004 显示限流：请求频率、1 小时与 24 小时去重预算、租户预算、整请求拒绝不部分扣减、Retry-After、内存上界`；同文件 · `REQ-DP-004 限流键只取核实后的身份、每租户桶满即拒绝新键且不淘汰已有桶`；同文件 · `REQ-DP-004 显示异常告警：burst、probing、tenant-volume（200）、no-human-turn 各自触发且每小时至多一次`；`apps/data-plane/test/reveal-budget.isolation.test.ts` · `REQ-DP-004 预算持久化：重启后按表重建、写表失败即 unavailable、超过 24 小时的行被清理` |
| AC10 | `apps/server/test/log-redaction.test.ts` · `NFR-PRIV-001 显示路由的请求体与响应体不进日志`；`apps/workbench/test/RevealStore.test.ts` · `NFR-PRIV-001 已显示的值在到期、页面隐藏、登出与 401 时清除，从不调用存储接口`；AC12 的泄漏测试 |
| AC11 | `apps/workbench/test/HandleText.test.tsx` · `REQ-DP-004 句柄标记：切分边界、类型名、research 与 qc_audit 无显示按钮`；`apps/workbench/test/ApprovalList.test.tsx` · `REQ-APR-001 写操作待办：clinical 自动显示且不重复请求、qc_audit 不请求、withheld 或失败时须勾选核实才可同意、同意请求带 attestation`；`apps/workbench/test/Conversation.test.tsx` · `REQ-DP-004 发送前把已显示的值替换回句柄` |
| AC12 | `apps/server/test/handle-reveal-leak.isolation.test.ts` · `NFR-PRIV-001 真实标识只出现在允许的位置：内核、模型网关、日志、审计、SSE、全库与 pg_stats 中为 0`；同文件 · `NFR-SEC-002 显示响应带 no-store，哨兵变体（大小写、全角、分隔符）同样为 0`（录制代理复用 `leak.isolation.test.ts` 的 `tapProxy`，提取为共享测试工具） |
| AC13 | `pnpm bench:pep`（`handles` 场景）· `NFR-PERF-002 handles 场景 P95 < 20 ms、P50 较 4.11 前同机基线增加 ≤ 0.5 ms`；`pnpm bench:pep`（`BENCH_SCENARIO=reveal`）· `NFR-PERF-002 20 个句柄的显示请求 P95 ≤ 50 ms` |
| AC14 | 冒烟 `handleRevealCheck` · `REQ-DP-004 待办显示合成病历号、他人 404、research 与 qc_audit 403、审计无病历号`；`e2e/browser/handle-reveal.spec.ts` · `REQ-DP-004 待办卡片显示病历号、时间线显示后 120 秒自动隐藏、无权限只见句柄、发送前替换` |

## 验证方式

`pnpm check`、`pnpm test:isolation`（权限、隔离、泄漏）、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:pep`（`handles` 与 `reveal`）。4.3c 已合入时另以 `GULING_CRYPTO=sm` 运行 `pnpm test:isolation`。不改内核适配层，不跑 `test:contract`。

## 修订记录

### 文档审查（2026-11-15）

- 验收标准 → 测试表逐行写出带需求前缀的测试名。
- 迁移编号预计 `0023`（规格 022 为 `0022`）。
- ADR-0028 的主键与基准预算与本设计、规格 AC13 一致。
- 需求补 `REQ-DP-002`；需要同步的文档补术语表。

### 用途决定（协调者，2026-11-15）

- qc_audit 在 4.11 中 `reveal: none`，理由与后续见"qc_audit 为何拒绝"与"后续"。

### 安全审查（2026-11-15：2 高 3 中 3 低）

- **H1 洗白**：只登记本次从结果中新生成、最终交出、且不在输入已解析集合中的句柄；映射与披露的写入移到全部检查之后（改变规格 012 的顺序）。测试：读回显、写结果、被拒结果。
- **H2 被攻破的 server**：如实写出真实上限（每个租户、任一在职成员当前范围内、预算以内）；`tenant-volume` 阈值由 50% 降为 10%（200）；新增 `no-human-turn` 告警（data-plane 对 `session_events` 只读类型与时间列）；ADR-0025 的修订写明 data-plane 对 server 是受预算限制的解密服务；R35 文本更新。
- **M3**：去重预算持久化到 `handle_reveal_budget`，启动重建、定期清理；限流键只取核实后的身份，每租户桶数有上界且不淘汰。测试重启与重建。
- **M4**：待办路径先查披露再读映射；未披露与无效同码 `not-disclosed`（原因码 `invalid` 删除）。
- **M5**：核实复选框随 `decide` 发送 `attestation`，记入 `approval.decided`；R19 中写明它是声明不是控制。
- **L1**：会话路径令牌带 `hs`（排序后句柄列表的杂凑），不符即 401；待办令牌不得带 `hs`。
- **L2**：披露窗口严格为 `now() − 24 小时`，`last_at` 每次更新，不以待办创建时间放宽。
- **L3**：披露记录保存原调用的 `identifyingArgs`，重判时沿用；写执行结果中的句柄按 needs_approval 重判。

### 安全复审（2026-11-15）

- **H1 残余，严格方案**：解析过任何输入句柄的调用，其结果不登记任何披露；写执行结果一律不登记。原因是只排除输入句柄本身，仍会把同一患者的关联标识（如 `get_patient(mrn: h_A)` 返回的身份证号）洗成披露。后果：以句柄为输入的查询所返回的标识不能显示，用户显示最初披露的句柄。重判时不再接受写工具。测试：关联标识不可显示、写结果不登记。
- **新低项**：增加按已验证令牌租户的预检限流，先于上下文查询、数据库与 `handle.reveal-denied` 审计。测试：超限时不触达数据库与审计。

### 策略版本与执行者会话（2026-11-15，规格 024 起草）

- "后续"一节为合规确认后开放 qc_audit `reveal` 预留的 `version: 3` 已被规格 024（步骤 4.10，在 4.11 之后实现）占用：v3 增加 `executorMaxLevel`、`domainMaxLevel` 与 `l3FreeTextToEgressParent`。qc_audit 的开放改为"下一个策略版本"；"后续"正文在规格 024 批准时改写。本规格的判定、`reveal` 列与期望表不受影响。
- 执行者会话的披露按本设计的统一路径登记在子会话名下，仍不能显示（AC3 第 1 条），也不归父会话（规格 024 AC16）。

### 规格修订记录（2026-11-21，阶段 9 之后）

- 数据网关的披露登记与复判、实例类别、规格 042 的界面位置、泄漏测试链路、迁移基线与测试名，见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**（文档一致性与安全审查）。
- 2026-11-21 按审查意见修改：第 3 小节改为允许清单（个人与生产空间的根会话）；第 5 小节扫描器不跟随符号链接；测试名增补。

### 实施审查修订（步骤 4.11，2026-11-22）

- **M1**：`RevealLimiter.reveal` 在写表之前同步预占镜像中的计数（检查与预占之间没有 `await`），写表失败即回滚；测试 `REQ-DP-004 并发显示不能超出去重预算（成员 1 小时 / 24 小时与租户 1 小时）`。
- **M2**：取代偏离 10，见下。测试 `REQ-APR-001 参数被截断、句柄不在问题文本中时仍自动显示，显示不出即须勾选核实`。
- **M3**：偏离 11 改写，见下；测试录制器 `testRecorderFile`、`recordResponse`、`recordingInvoker` 与模型网关个人监听的入站录制。
- **L1**：偏离 12；测试 `REQ-DP-004 审计写入失败或既有映射不可读时不登记披露`。
- **L2**：根会话须有正证据（至少一个凭据且都不带父会话）；个人实例要求 `instanceTrial === false`；评测常量守卫测试 `NFR-SEC-001 规格 035 增加评测列后显示上下文不得仍取常量 false`；测试 `NFR-SEC-001 没有任何凭据的会话不按根会话处理`。
- **L3**：启动时未重建的租户在首次显示前按表重建；测试 `REQ-DP-004 启动时非 active 的租户首次显示前按表重建`。
- **L4**：待办卡片显示的值进入同一 `RevealStore`，`ask_user` 答复发送前同样替换；测试 `REQ-DP-004 待办卡片显示的值与 ask_user 回答同样在发送前替换回句柄`。
- **L5**：显示令牌 `exp − iat ≤ 60`；测试 `NFR-SEC-002 显示令牌有效期超过 60 秒即 401`。
- **L6**：工作区归档流在内存中扫描；测试 `NFR-PRIV-001 工作区归档流扫描不落盘、不跟随链接、特殊文件计数`。
- **L7**：待办问题文本按该待办自己的会话与用途渲染（嵌套 `RevealProvider`）。
- **文档 7**：每租户频率桶满时发出 `handle.reveal-bucket-full` 告警（与设计一致），运维手册补处置。

### 实施偏离（步骤 4.11，2026-11-22；1–9 与 12 协调者接受，10 被安全审查 M2 取代，11 为审查修订）

1. 迁移号 0038（设计写 0023）。`auth_tool_context` 不重建：显示上下文按设计"显示服务"一节是数据平面在租户上下文中的普通查询（`PgRevealContextSource`），所需列以列级授权补上；规格 039 / 043 / 044 的基线不变（AC19 由既有隔离测试复核）。
2. 根会话：`sessions.parent_session_id` 由规格 024 增加，现以"该会话有带 `parent_session_id` 的内核凭据"判定（列级读 `kernel_credentials` 的三列，不含杂凑）；规格 024 落地时显示上下文须同时检查新列。
3. 评测标记：规格 035 未实施，与 0037 的 `auth_tool_context` 一致取常量 `false`；为 null 时按评测拒绝。
4. 数据插件复判（AC15）经新的只读 security definer 函数 `reveal_data_tool`（租户取自 `app.tenant_id`，只授予数据平面）：数据平面不能直接读绑定与数据源；拒绝判定与 `auth_data_mount` 相同；"签名一致"按库中确认签名 = 观察签名判定，不实时询问运行器。
5. 披露登记语句只为命名空间与已有映射一致的句柄写披露；已有映射命名空间不同属碰撞，随后由碰撞路径拒绝结果。
6. 句柄是否"交出"按会话实际收到的文本判定（连接器路径 2000 字截断、数据网关长度上限之后），比"最终返回值"更严。
7. 待办路径的 `no-human-turn` 对个人实例会话只看最近一次回合开始时间（`turn_started_at`）；待办之后又开始新回合时可能误报（只是信号）。
8. 测试文件位置与设计不同：数据网关登记在 `apps/data-plane/test/data-disclosure.test.ts`，data-plane 路由在 `apps/data-plane/test/reveal-route.test.ts`（设计写 `internal.test.ts`），工作台在 `apps/workbench/test/reveal/`（`store.test.ts`、`brand.test.ts`、`cards.test.tsx`），数据库角色与语句在 `packages/db/test/handle-disclosures.isolation.test.ts`，AC15 的真实数据库复判在 `packages/db/test/data-plugins.isolation.test.ts`，AC4 / AC6 / AC8 / AC12 的真实数据库断言是 `apps/server/test/leak.isolation.test.ts` 中以验收标题拆出的测试（共用同一次完整运行；设计写 `handle-reveal.isolation.test.ts` 与 `handle-reveal-leak.isolation.test.ts`），AC18 链路在 `e2e/data-plugins/handle-reveal-leak.isolation.test.ts`，AC10 的日志测试 `NFR-PRIV-001 显示路由的请求体与响应体不进日志` 在 `apps/server/test/handle-reveal.test.ts`（设计写 `log-redaction.test.ts`）。
9. server 的错误响应只透传已知错误码，消息用 server 自己的固定文本，不透传数据平面的消息。待办路径不做 server 侧归属预检（设计写两条路由都做）：归属与状态只由数据平面判定（他人或非写操作 404、非待处理 409），预检只为早返回，省略不放宽授权；会话路径保留预检。（该补充经协调者 2026-11-22 接受。）
10. （已被安全审查 M2 取代，2026-11-22）原为"写操作待办卡片只在问题文本中出现句柄时请求显示"。现在每张待处理的写操作卡片（可显示的用途；会话不在列表中时按 clinical 处理，服务端决定）都请求待办显示接口，句柄由数据平面从 `tool_writes.args` 取出；没有显示出任何值（失败、结果为空、全部不显示）或有任何不显示时，都须勾选核实才可同意。
11. AC18 的中继两侧：以 isolation profile 专用的测试录制器记录数据平面经个人监听发往中继的响应体、运行器 → 数据平面的结果（阳性对照）与模型网关在 EgressGuard 之前收到的入站请求（`GULING_TEST_RECORDER=isolation`、`GULING_DEPLOYMENT=compose-dev` 且 `GULING_DEV_BUILD=1`——镜像都设 `NODE_ENV=production`，安全复审修订；`.env` 不得设置该变量，`ensureEnv` 拒绝；文件在 `/run/guling-record/` tmpfs；其他任何设置启动即拒绝，测试 `NFR-PRIV-001 测试录制器在生产形态不可启用：任何其他组合拒绝启动`），并断言本实例在运行窗口内没有 `egress.*` 审计、`model.requested` 没有命中且为域内路由（无别名）；不在中继进程内逐包录制。工作区以 tar 流在内存中扫描（不落盘、不跟随链接、特殊文件计数）。
12. （安全审查 L1，设计修订）披露不再与映射同一语句写入：映射在全部检查之后写入，披露在该次调用的 `tool.called` / `data.called` 审计写入成功之后以第二条语句登记，只为映射可读（`sealed_enc` 非空）且命名空间连接器一致的句柄登记；登记失败只告警（结果已审计交出，该句柄不可显示）。经协调者 2026-11-22 接受。

## 规格修订（2026-11-21，阶段 9 之后）

对应规格同名一节的 AC15–AC19。

### 1 披露登记的两条路径（AC15）

- 连接器路径：`ToolBusService` 的 `shape`（不变）。
- 数据网关路径：`ToolBusService.callData` 中 `processDataResult` 之后的收集器调用（main 的 `tool-bus.ts` 中数据插件分支，4.3c 第一部分合入后为异步）改为与连接器路径相同的 `collector(tenantId, connector, disclosure)` 与 `flush(disclosed)`：`connector` 为数据挂载的连接器标识（`dp-…`），`tool` 为总线内部名，`scope` 与 `identifyingArgs` 取本次数据网关的判定（规格 044 的 PEP 顺序中的数据范围与个体标识参数）。`disclosed` 的计算与 AC2 相同；数据网关丢弃非 JSON 部分之后的最终返回值才参与 `appearsIn`。
- 这一改动位于 `packages/core/src/tool-bus.ts` 与 `packages/core/src/entity-handles.ts`，不改 `packages/core/src/data-plugins/**`；若需要数据插件模块导出新的判定函数（见第 2 小节），在 9.6a（规格 046）合入之后改。

### 2 显示时的复判（AC3 第 5 条的扩展）

`RevealContextPort` 增加 `dataToolNow(tenantId, sessionId, connector, tool)`，在 data-plane 内一次查询返回：

- 安装状态（有效、未撤回、未被安全撤回）；
- 该工具在 `data_tools` 中的确认状态、签名是否一致、确认级别、声明的 `identifiers` 实体类型；
- 会话的数据挂载（`session_data_mounts`）是否仍含该挂载、绑定是否有效；
- 角色上限与空间收窄、preset 的数据工具集合。

再以 `decideFor`（规格 044 的数据网关 PDP 输入，按调用者当前角色）复判。查询只读，授权写入规格 019 的按服务授权矩阵（只给 `guling_dataplane`）。任一缺失 → `not-permitted`，不区分原因（与连接器路径一致）。

### 3 实例类别（AC16）

- `auth_tool_context` / 显示上下文查询已返回实例类别（0023 起）。显示服务在 AC3 第 1 条之后增加**允许清单**判定（审查修订，取代原来的"`instance_class ∈ {authoring, trial, executor}` 即拒绝"的拒绝清单）：

  ```
  revealAllowed(ctx) =
       ctx.parentSessionId == null
    && ctx.sessionKind == 'standard'
    && ctx.presetKind != 'draft'
    && ( ctx.instanceClass == 'personal'
      || (ctx.instanceClass == 'space' && ctx.trial == false && ctx.evaluation == false) )
  ```

  - 上下文中任一字段缺失或为空（含 `instanceClass` 为 null、实例记录不存在）即为假；`evaluation` 取规格 035 的评测运行标记（实例属于某次评测运行即为真）；查询失败或无法确定时 `evaluation` 按真，即 `revealAllowed` 为假；
  - 显示上下文查询（data-plane 侧，`auth_tool_context` 的显示用途）需要返回 `parent_session_id`、`session_kind`、`preset_kind`、`trial` 与评测标记；不在 0028 基线中的列在本步迁移中加入返回列；
  - 判定为假 → 403 `reveal-forbidden`，写 `handle.reveal-denied`（原因 `instance-not-allowed`），在 AC3 的其他检查与限流计数之前。
- `no-human-turn`：个人实例会话读 `sessions.turn_started_at` / `turn_seen_at`（0023 / 0024 已有列，data-plane 列级读，授权矩阵增补）；共享实例会话仍读 `session_events` 的类型与时间。

### 4 工作台（AC17）

| 位置（规格 042） | 识别与按钮 | 自动显示 |
|---|---|---|
| 对话消息（`components/Conversation.tsx`） | 有 | 否 |
| 工具卡片输入 / 输出（`components/Timeline.tsx`，含"由实例报告"） | 有 | 否 |
| 写操作待办卡片（`ApprovalCard`，对话内与待办列表共用） | 有 | 是（AC4） |
| 内核权限卡片（同 `ApprovalCard`，`kind` 为内核权限） | 有 | 否 |
| 证据面板（`components/EvidencePanel.tsx`） | 列出本会话已显示的值与剩余时间 | — |

- `RevealedValue` 品牌类型放在 `apps/workbench/src/evidence/`（与 `DataEvidence` 同一模块约束）；构造函数只在显示接口的客户端模块中，类型测试以 `@ts-expect-error` 锁定"事件文本不能转换为 `RevealedValue`"。
- 渲染仍经纯文本节点（`SafeMarkdown` 不处理句柄标记；标记组件在其外层按文本切分）。

### 5 泄漏测试（AC18）

- 在 `leak.isolation.test.ts` 的录制代理清单中加入：中继（个人宿主 ↔ 模型网关 / 数据平面）、数据平面 ↔ 数据插件运行器（mTLS，录制在数据平面一侧的解密后报文）、server ↔ 个人宿主控制通道。
- 工作区扫描只在宿主侧以只读方式进行（不进入实例，不读 `DSH_HOME`，遵守 CLAUDE.md"不碰 DSH 内部"）。
- 扫描器（审查修订）：以 `lstat` 逐项遍历、从不跟随符号链接（`readdir` + `lstat`，不用 `stat` / `realpath`，打开普通文件时以 `O_NOFOLLOW`）；符号链接只把其目标字符串（`readlink`）当作文本扫描；不越出工作区根；设备、FIFO、套接字跳过并计数。测试 `apps/server/test/leak-scan.test.ts` · `NFR-PRIV-001 工作区哨兵扫描不跟随符号链接`。
- 夹具：合成数据插件 `synth-data`（规格 044 的样例）与合成连接器；哨兵为本次运行新生成的 `SYN…` 值。

### 6 迁移

- `00NN_handle_disclosures.sql`（下一个空号，4.8 之后）：表与授权不变；`auth_tool_context` 以 0028 的定义为基线重建；数据平面对 `sessions.turn_started_at`、`turn_seen_at`、`session_data_mounts`、`data_tools`、`data_plugin_bindings` 相关列的读授权若不在 0028 中，列入本迁移。

### 7 测试名（增补"验收标准 → 测试"）

| AC | 测试 |
|---|---|
| AC15 | `packages/core/test/handle-reveal.test.ts` · `REQ-DP-004 数据插件结果只为新生成且交出的句柄登记披露`、`REQ-DP-004 数据插件工具撤回、签名变化、绑定失效或角色收窄后不再显示`；`apps/data-plane/test/handle-reveal.isolation.test.ts` · `REQ-DP-004 dp 命名空间的显示复判` |
| AC16 | `packages/core/test/handle-reveal.test.ts` · `NFR-SEC-001 创作、试跑与执行者会话的显示请求整体拒绝`、`NFR-SEC-001 未知实例类别与评测会话拒绝显示`、`NFR-SEC-001 只有个人与生产空间的根会话可以显示`、`REQ-DP-004 个人实例会话以回合记录判定 no-human-turn` |
| AC17 | `apps/workbench/test/reveal/cards.test.tsx` · `REQ-DP-004 写操作待办自动显示、内核权限卡片只可点击显示`；`apps/workbench/test/reveal/brand.test.ts` · `REQ-DP-004 事件文本不能构造 RevealedValue` |
| AC18 | `apps/server/test/leak.isolation.test.ts` · `NFR-PRIV-001 个人实例与数据插件链路中哨兵只出现在允许位置`；`apps/server/test/leak-scan.test.ts` · `NFR-PRIV-001 工作区哨兵扫描不跟随符号链接` |
| AC19 | 规格 039 / 043 / 044 既有隔离测试全部通过 |
