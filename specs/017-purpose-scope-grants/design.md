---
status: approved (autonomous, 2026-11-14)
spec: 017-purpose-scope-grants
adrs: [ADR-0022, ADR-0016, ADR-0018, ADR-0010, ADR-0019]
---

# 用途、数据级别、数据范围、跨空间临时授权与紧急访问 设计

## 方案

总体：

- PDP 仍是 data-plane 进程内的纯函数，策略改为版本化、经自检登记的只读数据（ADR-0022）。
- 临时授权与紧急访问是两张带 RLS 的业务表，由 server 维护生命周期，经 `auth_tool_context` 的同一次查询进入每次判定。
- 到期按数据库时间即时生效，清扫只做收尾。
- 不新增进程、容器与依赖。

```
工作台 / 控制台 ──/api──▶ server：SpaceGrantService、BreakGlassService（申请 / 审批 / 收回 / 发起 / 结束 / 审查 / 清扫）
      ▲                            │ 写 space_grants、break_glass（+ 审计同事务）
      └── /api/me/todo-events（SSE 信号）
                                   ▼
内核 ──MCP──▶ data-plane PEP ──1 次查询──▶ auth_tool_context：会话 + 成员关系 ∪ 有效授权 + 有效紧急访问 + 空间配置
                 │ PDP(ACCESS_POLICY v1) → { decision, allowedLevel, scope, policy } → PEP 校验输出
                 └──服务令牌（scope 取自 PDP）──▶ 连接器按 scope 过滤行
```

### 策略数据与 PDP（`packages/core/src/access-policy.ts`、`tool-policy.ts`）

- **`access-policy.ts`**（新，只有数据、自检与登记）：

  ```ts
  export interface PurposeRule {
    maxLevel: DataLevel;                  // 允许级别
    write: 'needs_approval' | 'deny';     // 写工具的判定（级别可见时）
    handleArgs: 'allow' | 'deny';         // 声明的 handleParams 中出现任何非空值
    breakGlass: boolean;                  // 可否发起紧急访问
  }
  export interface AccessPolicy { version: number; kernelMaxLevel: DataLevel; purposes: Record<Purpose, PurposeRule> }
  export const ACCESS_POLICY: AccessPolicy = checkPolicy({
    version: 1,
    kernelMaxLevel: 'L2',
    purposes: {
      clinical: { maxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: true },
      qc_audit: { maxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: false },
      research: { maxLevel: 'L1', write: 'deny', handleArgs: 'deny', breakGlass: false },
    },
  });
  const CHECKED = new WeakSet<AccessPolicy>();
  export function checkPolicy(p: AccessPolicy): AccessPolicy; // 不合法即抛错；合法则深冻结、登记到 CHECKED 并返回
  export const isChecked = (p: AccessPolicy) => CHECKED.has(p);
  ```

  - `checkPolicy` 检查：
    - 三个用途齐全且无多余键（`Object.hasOwn`，不看原型链）；
    - 级别在枚举内，`maxLevel ≤ kernelMaxLevel`，`kernelMaxLevel ≤ L2`（L3 不对内核开放，直到 4.10 另立规则）；
    - `write`、`handleArgs` 取值合法，`breakGlass` 为布尔；
    - `version` 为正整数。
  - 策略只随代码发布。改任一格须同时改 `version` 与期望表：期望表文件记录它对应的版本号，两者不一致测试即失败。
  - `access-policy.ts`、`tool-policy.ts` 与期望表的修改须经安全审查（arc42 8.3 写明；仓库无 CODEOWNERS，不新增）。
- **`tool-policy.ts`**（改）：`allowedLevelFor` 删除，改为查表。

  ```ts
  interface PolicyInput {
    tool: ToolDescriptor;
    roles: readonly string[];           // 有效角色：成员角色 ∪ 有效授权角色
    toolAllowlist: Record<string, string[]>;
    purpose: string;                    // 来自数据库，按字符串接收，未知即拒绝
    executor: boolean;
    identifyingArgs: boolean;           // 声明的 handleParams 键上有任何非空值（null、undefined、'' 视为空）；tools/list 时为 false
    scope: {
      space: string;                    // 空间 defaultScope 原值，未知即拒绝
      breakGlass: boolean;              // 本会话有未结束的紧急访问
      breakGlassElapsedSeconds: number; // 数据库计算
      breakGlassMinutes: number;        // 申请时长
      breakGlassCap: number;            // 当前 breakGlassMaxMinutes，非 0–240 整数时已归一为 0
      regularMember: boolean;
      viaGrant: boolean;                // 该空间存在有效授权
    };
  }
  interface Decision { decision: DecisionKind; reason: string; allowedLevel: DataLevel; scope: 'own' | 'space'; scopeRaised: boolean; policy: number }
  export type Pdp = (input: PolicyInput) => Decision;
  export function createPdp(policy: AccessPolicy): Pdp; // 未登记的策略即抛错
  export const rulePdp: Pdp = createPdp(ACCESS_POLICY);
  ```

  内部 `decide(input, policy)` 不导出，入口处再断言 `isChecked(policy)`。顺序：
  1. 内置工具 → allow；
  2. 执行者 → deny；
  3. 平台禁止 → deny；
  4. 白名单（`roles`）→ 否则 deny；
  5. `policy.purposes[purpose]` 不存在（`Object.hasOwn`），或 `scope.space` 不是 `own` / `space` → deny"服务暂不可用"；
  6. `identifyingArgs && rule.handleArgs === 'deny'` → deny"该用途不能按个体标识查询"；
  7. 级别：同现有逻辑，`allowedLevel = rule.maxLevel`；不可见 → deny"用途不允许访问该级别的数据"；部分可见 → 记 `redacting`；
  8. 写：`rule.write === 'deny'` → deny"该用途不允许写操作"，否则 needs_approval，`scope = scope.space`（写从不提升）；
  9. 读：allow / redact，`scope` 按下式。

  读的范围义务：

  ```
  const s = input.scope;
  const raise = s.breakGlass && rule.breakGlass && s.regularMember && !s.viaGrant && !input.executor
    && s.breakGlassCap > 0
    && s.breakGlassElapsedSeconds < 60 * Math.min(s.breakGlassMinutes, s.breakGlassCap);
  const scope = raise ? 'space' : input.scope.space;   // input.scope.space 已在第 5 步确认是 own / space
  const scopeRaised = raise && input.scope.space === 'own';
  ```

  - 每个返回分支都带 `scope`、`scopeRaised`、`policy: policy.version`。
  - `redact()` 不变。
- **PDP 端口**：`ToolBusService` 构造参数新增 `pdp?: Pdp`，缺省 `rulePdp`。
  - 生产组合根（`apps/data-plane/src/main.ts`）不传 `pdp`，测试断言之；`pdp` 选项只供故障注入测试使用。
  - 端口同步、纯函数：将来的 Wasm 求值器可直接实现；HTTP sidecar 不适配（ADR-0022 否决）。
- **PEP 校验 PDP 输出**（`tool-bus.ts`）：以下任一情况 → 按 deny 处理（"服务暂不可用"），审计并记 `pep.pdp-invalid` alert 日志：
  - `decision` 不在四种之内；
  - `scope` 不是 `own` / `space`；
  - `allowedLevel` 不在 `DATA_LEVELS`，或高于 `ACCESS_POLICY.kernelMaxLevel`；
  - `policy` 不等于 `ACCESS_POLICY.version`；
  - **一致性**：`scope === 'space'` 而空间 `defaultScope !== 'space'` 时，除非同时满足"判定为读（allow / redact）、本次上下文 `breakGlassId` 非空、非执行者会话、`scopeRaised === true`"，否则拒绝（防止 PDP 缺陷或替换实现把范围无据提升）。

### 工具总线（`packages/core/src/tool-bus.ts`）

- `ToolContext` 增加：
  - `grantId: string | null`、`regularMember: boolean`；
  - `breakGlassId: string | null`、`breakGlassMinutes: number | null`、`breakGlassElapsedSeconds: number | null`；
  - `spaceRoles` 已是并集。
- `CallState` 增加上述字段与 `defaultScope`（原值）、`breakGlassCap`（归一化后）。
- `spaceConfigOf` 不再信任 `defaultScope` 与 `breakGlassMaxMinutes` 的类型：
  - `defaultScope` 原样交给 PDP（未知即拒绝）；
  - `breakGlassMaxMinutes` 不是 0–240 的整数即为 0。
- 慢路径 `stateOf`（测试与 `executeWrite` 用）：
  - 主体的 `spaceRoles` 已含授权角色（见租户仓储）；
  - `regularMember` 取 `principal.memberships.has(spaceId)`，`grantId` 取 `principal.spaceGrants`；
  - 紧急访问取 `BreakGlassStore.activeFor(tenantId, sessionId)`（返回数据库计算的已持续秒数）。
  - 慢路径与 `auth_tool_context` 的结果由同一组隔离测试比对。
- `decideFor(state, tool, args)`：
  - 计算 `identifyingArgs`：`tool.handleParams` 的任一键在 `args` 中有值且不为 `null` / `undefined` / `''`；
  - 调用 `this.pdp`，再校验输出；
  - PDP 抛错由 `call` 的兜底捕获 → 拒绝并尽力审计（已有路径）。
- `executeWrite` 复核时以 `w.args` 调用 `decideFor`（个体标识参数规则同样复核）。
- `claimsOf` 的 `scope` 改为 `decision.scope`。
- 审计载荷：
  - `tool.called` 增加 `scope`、`policy`，有授权时 `grantId`，`scopeRaised` 时 `breakGlassId`；
  - `tool.write-started` / `tool.write-executed` / `tool.write-failed` 增加 `scope`、`policy`，有授权时 `grantId`。写从不提升范围，因而从不带 `breakGlassId`。
- 判定事件 `pep.decision` 只在 `scopeRaised` 时带 `breakGlass: true`。

### 临时授权（`packages/core/src/space-grants.ts`，新）

**端口 `SpaceGrantStore`**（所有时间由 SQL `now()` 产生，应用不传时间）：

- `insert`：`requested_at`、`request_expires_at` 取数据库默认值。
- `get`；`listForMember`；`listManaged(spaceIds | 'all')`：理由按调用者裁剪，见 AC19。
- `decide(tenantId, id, deciderId, action, roles)`：条件更新，返回更新后的行或 `undefined`。语句内同时要求：
  - `status = 'pending'`、`request_expires_at > now()`；
  - 处理人 ≠ 申请人；
  - 处理人是该空间状态正常的 `space_owner`（`exists` 子查询）；
  - 申请人仍不是该空间成员。
  - 批准时设置 `starts_at = now()`、`expires_at = now() + make_interval(mins => duration_minutes)`。
- `end(tenantId, id, from, endReason, endedBy) → { memberId, spaceId } | undefined`：条件更新到 `status = 'ended'`。
- `endActiveFor(tenantId, spaceId, memberId, 'superseded', endedBy)`：供 `putSpaceMember` 同事务调用。
- `grantableSpaces(tenantId, memberId)`。

**端口 `GrantSweepSource`**：`toExpire(limit)`（跨租户，经 `ops_space_grants_to_expire`，返回 `(tenant_id, id, kind)`，`kind` 为 `expired` 或 `request-expired`）。

**`CredentialStore.revokeForMemberSpace(tenantId, memberId, spaceId) → sessionIds[]`**（新）：`update kernel_credentials set revoked_at = now() where … and revoked_at is null returning session_id`。调用方只关闭这些会话，不碰之后创建的会话。

**`SpaceGrantService`**：

- `request(p, { spaceId, reason, durationMinutes })`：
  1. 校验时长与理由（AC19）。
  2. 空间存在、活动且 `grantRequestsAllowed`，否则 `not-found`。
  3. 申请人不是成员（`conflict`，`already-member`）。
  4. 有其他负责人（`conflict`，`grant-no-owner`）。
  5. `inTenant`：插入（部分唯一索引冲突 → `conflict`，`grant-exists`），写审计 `space-grant.requested`（`after: { spaceId, durationMinutes }`）。
  6. 提交后推送 `todo.changed` 给目标空间的负责人。
- `decide(p, id, { action, roles })`：
  1. 读授权：不存在、他租户或调用者不是该空间负责人 → `not-found`（租户管理员同样 404）。
  2. 批准时校验角色：1–8 个、在 `grantableRoles(space)` 中，否则 `invalid`。`grantableRoles` = 空间当前 `toolAllowlist` 的键 − `PRIVILEGED_SPACE_ROLES`（`space_owner`、`developer`）。
  3. `inTenant`：`store.decide`；返回 `undefined` 时重读，区分已处理 / 已过期 / 申请人已成员 → `conflict`。
  4. 写审计 `space-grant.approved`（`after: { roles, startsAt, expiresAt }`）或 `space-grant.rejected`。
  5. 提交后推送 `todo.changed` 给申请人与负责人。主体每次请求重新加载、无缓存，批准即生效。
- `revoke(p, id)`：
  - **申请人本人**（ADR-0016 例外，一定生效）：同一事务内执行 `end`（`pending → withdrawn`，`approved → relinquished`）与 `revokeForMemberSpace`；审计 `space-grant.withdrawn`（`after: { endReason: 'withdrawn' | 'relinquished' }`）在保存点内，失败只告警。
  - **该空间负责人或租户管理员**（一般规则）：同一事务内执行 `end`（`approved → revoked`）、`revokeForMemberSpace` 与审计 `space-grant.revoked`（`after: { by: 'owner' | 'admin' }`），审计失败整体回滚 → 503。
  - 其他人 → `not-found`。已结束 → `conflict`。
  - 两种情况都在提交后以 `sessions.closeSessions(tenantId, sessionIds, 'grant-ended')` 只关闭本事务吊销的会话（现有关闭路径，内核调用不在事务内），并推送 `todo.changed`。
- `list(p, view)`、`grantableSpaces(p)`。
- `sweep(limit = 200)`（server 每 60 秒，与待办清扫同一调度；逐条独立事务，单条失败只告警；例外路径）：
  - `expired`：`end` + `revokeForMemberSpace` + `space-grant.expired`（`actor: system`），提交后关闭本事务吊销的会话；
  - `request-expired`：`end` + `space-grant.request-expired`；
  - 两者都推送 `todo.changed`。

**`TenancyService.putSpaceMember`**（改）：在同一事务中调用 `endActiveFor(…, 'superseded')`，有结束的授权或申请时写 `space-grant.superseded`。按一般规则：审计失败整体回滚。

### 紧急访问（`packages/core/src/break-glass.ts`，新）

**端口 `BreakGlassStore`**（时间一律 SQL `now()`）：

- `insert(…)`：`started_at = now()`、`expires_at = now() + make_interval(mins => minutes)`；部分唯一索引保证每会话至多一条未结束。
- `endStale(tenantId, sessionId, cap)`：同一事务内结束本会话已到期未清扫的记录（`expired`），以及已持续时间 ≥ 60 × 当前上限的记录（`cap-lowered`；上限为 0 时为 `disabled`）。
- `countRecent(tenantId, memberId, spaceId)`：`started_at > now() - interval '24 hours'`。
- `activeFor(tenantId, sessionId) → { id, minutes, elapsedSeconds } | undefined`：`ended_at is null and expires_at > now()`，`elapsedSeconds = extract(epoch from now() - started_at)`。
- `end(tenantId, id, reason)`、`endForSession(tenantId, sessionId, reason)`：条件 `ended_at is null`。
- `list(tenantId, filter, viewer)`：理由与说明按调用者裁剪。
- `review(tenantId, id, reviewerId, outcome, note)`：条件更新，同一语句内要求：
  - `review_status = 'pending'`；
  - 已结束（`ended_at is not null`）；
  - 审查人 ≠ 发起人；
  - 审查人是本租户状态正常、`'auditor' = any(tenant_roles)` 的成员（`exists` 子查询）。

**`BreakGlassService`**：

- `start(p, sessionId, { reason, minutes })`：
  1. 会话属本人（他人 `not-found`）、`active`（否则 `conflict`）、`parentSessionId === null`（否则 `forbidden`，`break-glass-executor`）。
  2. 主体可进入空间、`memberships.has(spaceId)`、`!spaceGrants.has(spaceId)`，否则 `forbidden`（`break-glass-grant-only`）。发起人持有租户 `auditor` 角色 → `conflict`（409，`break-glass-auditor`；职责分离）。
  3. `ACCESS_POLICY.purposes[purpose].breakGlass` 为真，否则 `forbidden`（`break-glass-purpose`）。
  4. 归一化后的 `breakGlassMaxMinutes > 0`，否则 `forbidden`（`break-glass-disabled`）；`1 ≤ minutes ≤ breakGlassMaxMinutes`，否则 `invalid`；租户内至少有一名状态正常、不是发起人的审计员，否则 `conflict`（409，`no-auditor`）。
  5. `defaultScope === 'own'`，否则 `conflict`（`break-glass-not-needed`）。
  6. 理由规则见 AC19。
  7. `inTenant` 内依次执行：
     - 以 `select … for update` 锁住该成员在该空间的 `space_members` 行，串行化同一成员的并发发起；
     - `endStale`；
     - `countRecent ≥ 3` → 事务回滚，另起事务写 `break-glass.limit-hit`（失败记 alert 日志），推送 `todo.changed` 给审计员，返回 `rate-limited`（429，`break-glass-rate-limited`）；
     - 插入，记录 `cap_set_by_self`：由近 24 小时的空间配置版本推导——本空间的 `space.config` 审计事件（每个配置版本一条，记录版本号与 `changedKeys`）中，存在 `actor` 为发起人、`changedKeys` 含 `breakGlassMaxMinutes`、`created_at > now() - interval '24 hours'` 的记录；
     - 会话事件 `break-glass.started`（`{ breakGlassId, expiresAt }`）；
     - 审计 `break-glass.started`（`target: sessionId`，`after: { breakGlassId, spaceId, minutes, expiresAt }`）。
- `end(p, sessionId)`：本人会话；有进行中的则结束（`user`），一定生效（例外路径：保存点内审计与会话事件）。没有进行中的也返回成功（幂等）。提交后推送 `todo.changed` 给审计员。
- `endForSession(tenantId, sessionId)`：由 `SessionService.closeRecord` 在关闭事务内调用（`session-closed`，例外路径）。
- `list(p, { review, spaceId, before, limit })`：
  - 审计员：全租户，含理由与说明；
  - 空间负责人：只看本人负责的空间（`spaceId` 不在其中 → `forbidden`），不含理由与说明；
  - 其他人 → `forbidden`。
  - 每行带成员、空间名、时长、开始 / 结束、`reviewStatus`、`overdue`（已结束且未审查）、`capSetBySelf`、审查人获得 `auditor` 角色的时间（取自 `member.created` / `member.tenant-roles` 审计事件中最近一次授予该角色的记录）与 `reviewerRecentAuditor`（审查时距获得角色 ≤ 7 天），以及该成员该空间 24 小时内的次数与 `limit-hit` 次数；按成员分组。
- `sessionAudit(p, breakGlassId)`：审计员取该会话从首次紧急访问开始直至会话结束的全部 `tool.called` / `tool.write-*` 审计（审查整个会话）。
- `review(p, id, { outcome, note })`：
  - 审查人须是审计员、不是发起人（`forbidden`）；
  - 条件更新失败 → 重读区分进行中 / 已审查（`conflict`）；
  - 审计 `break-glass.reviewed`（`after: { breakGlassId, outcome }`，不含说明原文）。
- `sweep(limit = 200)`（例外路径）：
  - 未结束且 `expires_at <= now()` → `expired`；
  - 未结束且空间归一化后上限为 0 → `disabled`；
  - 未结束且 `extract(epoch from now() - started_at) >= 60 × 当前上限`（上限被调低到已持续时间以下）→ `cap-lowered`；
  - 都写 `break-glass.ended` 与会话事件，并推送 `todo.changed` 给审计员。

### 待办推送（`packages/core/src/todo-signals.ts`，新；server `GET /api/me/todo-events`）

- `TodoSignals` 端口：`publish(tenantId, memberIds, kind)`；server 实现为进程内订阅表（`tenantId:memberId` → SSE 连接集合）。
- 接收人：
  - `space-grant`：目标空间状态正常的负责人与申请人；
  - `break-glass-review`：本租户状态正常的审计员。
  - 接收人在发布时由仓储查询。
- SSE 只发 `todo.changed`（`{ kind }`）与 15 秒注释心跳。心跳时复核 Web 会话，失效即断开；同一成员连接数上限 5。
- 推送失败只记日志：列表接口是事实来源，工作台保留 30 秒拉取兜底。
- 单副本进程内推送；多副本扇出不做（spec "不做"）。

### 租户、会话与配置（`tenancy.ts`、`sessions.ts`、`console.ts`、`authz.ts`）

- **仓储**：`spaceRolesOf` 改为 `spaceAccessOf(tenantId, memberId) → { roles, memberships, grants }`。
  - `roles`：每个空间的成员角色 ∪ 有效授权角色（`status = 'approved' and starts_at <= now() and expires_at > now()`）；
  - `memberships`：有 `space_members` 行的空间；
  - `grants`：空间 → `{ grantId, expiresAt }`。
  - `Principal` 增加 `memberships`、`spaceGrants`。现有一切空间检查（`assertCanEnterSpace`、`mySpaces`、会话与待办列表、事件流心跳）自动包含有效授权。授权到期由 SQL 时间条件排除，遗漏合并只会少给权限（失败即拒绝）。
- **`authz.ts`**：
  - `ownsSpace` 仍只看 `space_owner`；授权角色不可能含它，也不可能含 `developer`（数据库约束）。
  - 新动作：
    - `space-grant.decide`：该空间负责人；
    - `space-grant.revoke-any`：该空间负责人、租户管理员；
    - `space-grant.read-reason`：申请人、该空间负责人；
    - `break-glass.list`：审计员；或负责人，限本人负责的空间；
    - `break-glass.review`：审计员；
    - `break-glass.read-reason`：审计员、发起人。
  - RBAC 单测覆盖全部角色（REQ-TEN-002 的约定）。
  - `PRIVILEGED_SPACE_ROLES = ['space_owner', 'developer']`。
- **会话**：
  - `SessionService.closeSessions(tenantId, sessionIds, reason)`（新，复用 `closeRecord`）；
  - `closeRecord` 在关闭事务内调用 `breakGlass.endForSession`。
- **`SpaceConfig`** 增加：
  - `breakGlassMaxMinutes`（缺省 0）；
  - `grantRequestsAllowed`（缺省 `false`）。
  - 上限的修改人与时间不另存：从 `space.config` 审计事件（每个版本的 `actor` 与 `changedKeys`）推导，客户端无法伪造。`putSpaceConfig` 的请求体若带 `breakGlassCapChangedBy` / `breakGlassCapChangedAt` 等未知键，按 `additionalProperties: false` 拒绝（400），存储时 `normaliseConfig` 也只保留已知键。
  - 设为大于 0 且租户内没有状态正常的审计员 → `conflict`（`no-auditor`）。
  - `normaliseConfig` 补齐缺省值。
- **`getMe`** 的空间项增加：
  - `defaultPurpose`、`defaultScope`、`breakGlassMaxMinutes`（归一化后）——成员读不到空间配置，工作台需要这几项；
  - `grantExpiresAt`：仅靠授权进入时为到期时间，否则为 `null`。
- **`Session` DTO** 增加 `breakGlass: { id, expiresAt } | null` 与 `breakGlassUsed`（该会话存在任一 `break_glass` 行）。

### data-plane

- `ToolContextSource` 的数据库实现映射 `auth_tool_context` 新增列。
- 内部接口 `postSessionEvent` 的 `PepDecision` 增加 `breakGlass`（`docs/04-api/openapi/server-internal.yaml`）。
- 连接器服务令牌结构不变（`scope: own | space`）。

### mcp-kit（`packages/mcp-kit`）

- README：
  - 连接器必须在 `handleParams` 中声明每个能定位到个人的参数（含接受原始标识或床位的参数）；
  - research 会话中这些参数的任何值都会被总线拒绝；
  - `scope` 可能因紧急访问变为 `space`，连接器不得按成员缓存范围。
- 启动校验（启发式）：
  - mcp-kit 导出唯一的标识参数词表 `IDENTIFYING_PARAM_WORDS`，与规格 AC4 列出的词表逐字一致：`patient`、`mrn`、`name`、`姓名`、`bed`、`床`、`visit`、`encounter`、`admission`、`就诊`、`card`、`idcard`、`identity`、`phone`、`mobile`、`身份证`、`手机`、`病历`、`住院号`（`id_card` 规范化后即 `idcard`）。
  - 参数名规范化（小写，去掉 `_`、`-`、`.`、空白）后，只要**包含**任一词（子串匹配），且未在 `handleParams` 中声明 → 拒绝启动并说明。
  - 误报（如 `wardName` 含 `name`）的处理：在 `handleParams` 中声明，或改名。合成连接器的 `patient` / `query` 已声明；实现时逐个核对其参数名，命中者补声明。

### 工作台与控制台（`apps/workbench`）

- `NewSessionDialog`：默认选中 `me.spaces[当前].defaultPurpose`。
- 会话列表与会话头部显示用途标签。
- **紧急访问**：
  - 会话头部的"紧急访问"按钮显示条件：clinical、`breakGlassMaxMinutes > 0`、`defaultScope = own`、`grantExpiresAt = null`、非执行者会话。是否允许仍由 server 判定。
  - 对话框：理由（提示"不要填写患者姓名、证件号等标识"）、时长（不超过上限）。
  - `BreakGlassBanner`：红色横幅、倒计时、"结束紧急访问"。数据来自 `Session.breakGlass`，随 `break-glass.started` / `ended` 事件更新。
  - 结束（含到期事件）时弹出提示："紧急访问期间获取的数据仍在本会话中，建议新建会话继续"，并提供"新建会话"按钮。
  - `breakGlassUsed` 为真时，会话头部常驻"本会话曾使用紧急访问"标记。
  - 会话列表中，紧急访问中的会话带红点。
  - 时间线：两种新事件；`pep.decision.breakGlass` 显示红色"紧急访问"标签。
- **临时授权**：
  - 空间切换菜单中"申请访问其他空间"对话框：空间来自 `listGrantableSpaces`；理由；时长预设 1 / 4 / 8 / 24 / 72 小时。
  - "我的申请"列表：状态、到期时间、撤回 / 放弃。
  - 仅靠授权进入的空间显示"临时授权 · 至 HH:mm"。
- **待办中心**（`ApprovalList` 扩展为三类来源）：
  - 会话待办（不变）；
  - 授权申请（负责人：批准时多选角色，候选来自服务端返回的 `grantableRoles`；拒绝）；
  - 待审查紧急访问（审计员：跳转到控制台审查页）。
  - 订阅 `/api/me/todo-events`，收到 `todo.changed` 即失效对应查询。
- **控制台"访问授权"页**（空间负责人、租户管理员）：
  - 有效授权与历史；负责人可收回；
  - 租户管理员只见元数据，可收回；
  - 空间配置页新增"允许其他空间成员申请临时授权"开关与"紧急访问时长上限"。
- **控制台"紧急访问"页**（审计员、空间负责人只读元数据）：
  - 按成员分组；已结束且未审查的行标红（`Tag color="red"` + 行样式），进行中的标橙；
  - "上限由本人调整"标记、24 小时次数与超限次数；
  - 审计员可打开审查对话框：会话审计时间线、结果与说明；
  - 菜单项显示待审查条数。
- **事件**：AsyncAPI 登记 `break-glass.started`、`break-glass.ended` 与成员事件流 `todo.changed`，工作台事件清单测试随之更新（规格 006 约定）。

## 接口改动

**`docs/04-api/openapi/internal.yaml`**（新 tag `access`）：

| 操作 | 方法与路径 | x-req | 响应 |
|---|---|---|---|
| `listGrantableSpaces` | `GET /api/space-grants/spaces` | REQ-TEN-006 | 200 `[{ id, name }]`、401 |
| `requestSpaceGrant` | `POST /api/space-grants` | REQ-TEN-006 | 201 `SpaceGrant`、400（含 `reason-has-identifier`）、401、404、409（`already-member` / `grant-exists` / `grant-no-owner`）、503 |
| `listSpaceGrants` | `GET /api/space-grants?view=mine\|managed&status=` | REQ-TEN-006、REQ-APR-001 | 200 `[SpaceGrant]`（最近 200 条）、400、401 |
| `decideSpaceGrant` | `POST /api/space-grants/{grantId}/decision` | REQ-TEN-006、REQ-APR-001 | 200、400、401、404（非负责人一律 404）、409、503 |
| `revokeSpaceGrant` | `POST /api/space-grants/{grantId}/revoke` | REQ-TEN-006 | 204、401、404（非申请人、非负责人、非租户管理员）、409（已结束）、503（负责人 / 管理员收回且审计失败） |
| `startBreakGlass` | `POST /api/sessions/{sessionId}/break-glass` | REQ-TEN-007 | 201 `BreakGlass`、400、401、403（`break-glass-disabled` / `break-glass-purpose` / `break-glass-grant-only` / `break-glass-executor`）、404、409（`break-glass-active` / `break-glass-not-needed` / `break-glass-auditor` / `no-auditor` / 会话非 active）、429（`break-glass-rate-limited`）、503 |
| `endBreakGlass` | `DELETE /api/sessions/{sessionId}/break-glass` | REQ-TEN-007 | 204（幂等）、401、404 |
| `listBreakGlass` | `GET /api/break-glass?review=pending\|all&spaceId=&before=&limit=` | REQ-TEN-007、REQ-APR-001 | 200 `[BreakGlassReport]`、400、401、403 |
| `getBreakGlassAudit` | `GET /api/break-glass/{breakGlassId}/audit` | REQ-TEN-007 | 200 `[AuditEntry]`、401、403、404 |
| `reviewBreakGlass` | `POST /api/break-glass/{breakGlassId}/review` | REQ-TEN-007、REQ-APR-001 | 200、400、401、403、404、409、503 |
| `streamTodoEvents` | `GET /api/me/todo-events`（SSE） | REQ-APR-001 | 200 `text/event-stream`、401 |

- **新 schema**：
  - `SpaceGrant`：`id`、`spaceId`、`spaceName`、`memberId`、`memberLogin`、`memberDisplayName`、`reason`（`[string, 'null']`，按调用者裁剪）、`durationMinutes`、`status`（`pending / approved / rejected / ended`）、`endReason`、`roles`、`grantableRoles`（只对负责人的 `pending` 项）、`requestedAt`、`requestExpiresAt`、`decidedAt`、`startsAt`、`expiresAt`、`endedAt`。
  - `BreakGlass`：`id`、`sessionId`、`expiresAt`。
  - `BreakGlassReport`：成员、空间、`sessionId`、`reason` 与 `reviewNote`（按调用者裁剪，可为 null）、`minutes`、`startedAt`、`expiresAt`、`endedAt`、`endReason`、`reviewStatus`、`reviewedBy`、`reviewedAt`、`overdue`、`capSetBySelf`、`reviewerAuditorSince`、`reviewerRecentAuditor`、`recentCount`、`limitHits`。
- **请求体**：
  - 理由：`minLength: 10`、`maxLength: 500`；
  - `durationMinutes`：15–4320；`minutes`：1–240；
  - `roles`：`minItems: 1`、`maxItems: 8`、`uniqueItems`、`pattern: '^[a-z][a-z0-9_-]{1,31}$'`；
  - `note`：≤ 500。
  - 全部 `additionalProperties: false`。
- **修改**：
  - `SpaceConfig` 增加可选的 `breakGlassMaxMinutes`（整数 0–240，缺省 0）与 `grantRequestsAllowed`（布尔，缺省 `false`），都不列入 `required`；`putSpaceConfig` 增加 409 `no-auditor`；
  - `Session` 增加 `breakGlass`（`oneOf [BreakGlass, null]`）与 `breakGlassUsed`；
  - `Me.spaces[]` 增加 `defaultPurpose`、`defaultScope`、`breakGlassMaxMinutes`、`grantExpiresAt`。
- 错误码（`publicCode`）在对应操作的 `description` 中登记（同 `egress-confirmation-required` 的做法）。400 `reason-has-identifier` 的 `message` 为固定文本，不含命中的内容。

**`docs/04-api/openapi/server-internal.yaml`**：`PepDecision` 增加 `breakGlass: boolean`。

**`docs/04-api/asyncapi/session-events.yaml`**：
- 新增 `break-glass.started`（`breakGlassId`、`expiresAt`）、`break-glass.ended`（`breakGlassId`、`reason`）；
- `pep.decision` 增加 `breakGlass`；
- 新增成员事件流的 channel `/api/me/todo-events`：消息 `todo.changed`（`kind`）。

随后运行 `pnpm gen:contracts`。

## 数据改动

迁移 `0015_grants_break_glass.sql`；随后 `pnpm db:docs`。所有时间列只由 SQL `now()` 产生（默认值或更新语句中的 `now()`），应用不传时间。

**`space_grants`**（RLS `tenant_isolation`，`force`）：

| 列 | 定义 | 注释（数据级别 / 加密） |
|---|---|---|
| `id` | `uuid primary key` | L1 加密:否 |
| `tenant_id` | `uuid not null` | L1 加密:否 |
| `space_id` | `uuid not null`，`(tenant_id, space_id) → spaces` | L1 加密:否 |
| `member_id` | `uuid not null`，`(tenant_id, member_id) → members`（被授权人） | L1 加密:否 |
| `reason` | `text not null check (char_length(reason) between 10 and 500)` | L3 加密:否 申请理由（列级加密见步骤 4.3，R12） |
| `duration_minutes` | `integer not null check (duration_minutes between 15 and 4320)` | L1 加密:否 |
| `status` | `text not null default 'pending' check (status in ('pending','approved','rejected','ended'))` | L1 加密:否 |
| `end_reason` | `text check (end_reason in ('withdrawn','relinquished','revoked','expired','request-expired','superseded'))` | L1 加密:否 |
| `roles` | `text[]` | L1 加密:否 授予的空间角色 |
| `requested_at` | `timestamptz not null default now()` | L1 加密:否 |
| `request_expires_at` | `timestamptz not null default now() + interval '24 hours'` | L1 加密:否 |
| `decided_by` | `uuid`，`(tenant_id, decided_by) → members` | L1 加密:否 |
| `decided_at` | `timestamptz` | L1 加密:否 |
| `starts_at` | `timestamptz` | L1 加密:否 |
| `expires_at` | `timestamptz` | L1 加密:否 |
| `ended_at` | `timestamptz` | L1 加密:否 |
| `ended_by` | `uuid`，`(tenant_id, ended_by) → members`（系统动作为空） | L1 加密:否 |

约束：

- `request_expires_at = requested_at + interval '24 hours'`；
- `decided_by is null or decided_by <> member_id`；
- `(status = 'ended') = (end_reason is not null) and (status = 'ended') = (ended_at is not null)`；
- `status not in ('approved') or (roles is not null and decided_by is not null and decided_at is not null and starts_at is not null and expires_at is not null)`；
- `starts_at is null or expires_at = starts_at + make_interval(mins => duration_minutes)`；
- `roles is null or valid_grant_roles(roles)`。`valid_grant_roles(text[]) returns boolean` 是 `immutable`、`set search_path = pg_catalog` 的 PL/pgSQL 辅助函数，逐个元素循环检查：
  - 数组非空且 `cardinality` 为 1–8，不是多维数组；
  - 没有 NULL 元素；
  - 每个元素匹配 `^[a-z][a-z0-9_-]{1,31}$`；
  - 每个元素都不是内置特权角色（`space_owner`、`developer`）。
  - 这是格式与数量的允许规则，加特权角色的排除兜底；不用 `array_to_string`，因为它会跳过 NULL 元素。
- 结束原因与原状态一致：`withdrawn` 时 `starts_at is null`，`relinquished` / `revoked` / `expired` 时 `starts_at is not null`。
- 迁移注释写明：`timestamptz + interval` 是 STABLE（不是 IMMUTABLE）运算，因为含天、月的 interval 依赖会话时区。这里的 interval 只含分钟或小时（`make_interval(mins => …)`、`interval '24 hours'`），结果与时区无关，因此用在 CHECK 中是确定的。以后不得在这些约束中引入天或月单位。

索引：

- 部分唯一索引 `(tenant_id, space_id, member_id) where status in ('pending', 'approved')`；
- `(tenant_id, member_id, status)`；`(tenant_id, space_id, status)`；
- `(expires_at) where status = 'approved'`；`(request_expires_at) where status = 'pending'`。

权限：`guling_app` 有 `select, insert`，以及 `update (status, end_reason, roles, decided_by, decided_at, starts_at, expires_at, ended_at, ended_by)`；无 `delete`。

**`break_glass`**（RLS `tenant_isolation`，`force`）：

| 列 | 定义 | 注释（数据级别 / 加密） |
|---|---|---|
| `id` | `uuid primary key` | L1 加密:否 |
| `tenant_id` | `uuid not null` | L1 加密:否 |
| `session_id`、`space_id`、`member_id` | `uuid not null`，复合外键 `(tenant_id, session_id, space_id, member_id) → sessions`（同 `approvals`） | L1 加密:否 |
| `reason` | `text not null check (char_length(reason) between 10 and 500)` | L3 加密:否 紧急访问理由（列级加密见步骤 4.3，R12） |
| `minutes` | `integer not null check (minutes between 1 and 240)` | L1 加密:否 |
| `cap_set_by_self` | `boolean not null default false` | L1 加密:否 发起前 24 小时内上限由发起人本人修改 |
| `started_at` | `timestamptz not null default now()` | L1 加密:否 |
| `expires_at` | `timestamptz not null` | L1 加密:否 |
| `ended_at` | `timestamptz` | L1 加密:否 |
| `end_reason` | `text check (end_reason in ('user','expired','session-closed','disabled','cap-lowered'))` | L1 加密:否 |
| `review_status` | `text not null default 'pending' check (review_status in ('pending','appropriate','inappropriate'))` | L1 加密:否 |
| `reviewed_by` | `uuid`，`(tenant_id, reviewed_by) → members` | L1 加密:否 |
| `reviewed_at` | `timestamptz` | L1 加密:否 |
| `review_note` | `text check (review_note is null or char_length(review_note) <= 500)` | L3 加密:否 审查说明（列级加密见步骤 4.3，R12） |

约束：

- `expires_at > started_at`，且 `expires_at = started_at + make_interval(mins => minutes)`；
- `(ended_at is null) = (end_reason is null)`；
- `reviewed_by is null or reviewed_by <> member_id`；
- `review_status = 'pending' or (reviewed_by is not null and reviewed_at is not null and ended_at is not null)`。

索引：

- 部分唯一索引 `(tenant_id, session_id) where ended_at is null`；
- `(tenant_id, member_id, space_id, started_at desc)`（频率限制与按成员分组）；
- `(tenant_id, review_status, started_at desc)`；`(tenant_id, space_id, started_at desc)`；
- `(expires_at) where ended_at is null`。

触发器：`break_glass_initiator_not_auditor()`（`before insert`，固定 `search_path`）——发起人在 `members` 中持有 `auditor` 租户角色即抛错，应用层检查之外的数据库兜底。

权限：`select, insert`，以及 `update (ended_at, end_reason, review_status, reviewed_by, reviewed_at, review_note)`；无 `delete`。

删除（规格 018 补注，迁移 0017）：应用角色仍无 `delete`。会话保留期到期时，`break_glass` 行由 `guling_archiver` 专用的 security definer 函数 `purge_session` 随会话一并删除，前提是该会话的紧急访问都已结束且已审查（进行中或 `review_status = 'pending'` 时拒绝，原因码 `review-pending`）；删除计数写入 `session.purged` 审计。

**函数**（模板沿用 0002 / 0014：`security definer`、固定 `search_path`、对象带 schema、`revoke … from public`、只授权 `guling_app`）：

- `auth_tool_context`：`drop function` 后重建（返回类型变化），仍为 PL/pgSQL。新增返回列：
  - `regular_member boolean`（`sm.member_id is not null`，只取自 `space_members`）；
  - `grant_id uuid`；
  - `break_glass_id uuid`、`break_glass_minutes integer`、`break_glass_elapsed_s double precision`。

  连接条件（逐字）：

  ```sql
  left join public.space_members sm
    on sm.tenant_id = c.tenant_id and sm.space_id = c.space_id and sm.member_id = c.member_id
  left join lateral (
    select g.id, g.roles from public.space_grants g
    where g.tenant_id = c.tenant_id and g.space_id = c.space_id and g.member_id = c.member_id
      and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()
    limit 1) g on true
  left join lateral (
    select bg.id, bg.minutes, extract(epoch from pg_catalog.now() - bg.started_at) as elapsed
    from public.break_glass bg
    where bg.tenant_id = c.tenant_id and bg.session_id = c.session_id and bg.member_id = c.member_id
      and bg.space_id = c.space_id and c.parent_session_id is null
      and bg.ended_at is null and bg.expires_at > pg_catalog.now()
    limit 1) bg on true
  where … (原有闸门不变) and (sm.member_id is not null or g.id is not null)
  ```

  角色为 `coalesce(sm.roles, '{}') || coalesce(g.roles, '{}')`（重复的角色标签不影响白名单判断）。
- `ops_space_grants_to_expire(p_limit)`：跨租户返回 `(tenant_id, id, kind)`。
- `ops_break_glass_to_end(p_limit)`：跨租户返回 `(tenant_id, id)`。
- 两者只返回定位字段（同 `ops_approvals_to_expire`）。

## 安全与隐私影响

- **租户隔离**：
  - 两张表带 `tenant_id`、RLS（`force`），外键（含 `decided_by`、`ended_by`、`reviewed_by`）全部为 `(tenant_id, …)` 复合；
  - 清扫函数只返回定位字段，处理时再以租户上下文读取；
  - 隔离测试覆盖他租户的授权与紧急访问不可见、不可处理、不进入 `auth_tool_context`。
- **同租户隔离**（NFR-SEC-001）：
  - `auth_tool_context` 的连接条件对齐租户、空间、成员、会话，紧急访问排除执行者会话；
  - 测试覆盖：空间 B 的授权不影响空间 A 的凭据；X 的授权不影响 Y；S1 的紧急访问不影响 S2 与执行者会话。
- **令牌**：
  - 会话凭据仍不透明，授权与紧急访问不写进任何令牌，收回即时生效；
  - 连接器服务令牌只声明 `scope`，结构不变；
  - 收回与到期只吊销、只关闭本事务中被吊销凭据的会话。
- **PEP / PDP**：
  - 每次调用仍一次查询；
  - 授权只扩大"白名单所用的角色"，不改矩阵；紧急访问只改读的范围义务；
  - 未知用途、未知 `defaultScope`、策略未登记、PDP 异常或输出越界一律拒绝，`breakGlassMaxMinutes` 非法按 0；
  - research 新增两条收紧：个体标识参数的任何值都拒绝；写一律拒绝；
  - 策略文件的修改须经安全审查。
- **防提权**：
  - 可授予角色是允许规则（白名单键减去 `space_owner`、`developer`），数据库约束兜底，授权不带任何管理权限；
  - 审批人必须是目标空间负责人且不是申请人，在条件更新语句内复核；非负责人一律 404；
  - 紧急访问只限本人 clinical 非执行者会话、正式成员且无授权、空间显式开启；
  - 开启紧急访问要求租户内至少一名审计员；只有审计员能审查，审查 SQL 复核审计员身份；审计员不能发起紧急访问（职责分离，触发器兜底）；
  - 同一成员同一空间 24 小时至多 3 次，超限告警；
  - 报表标出"上限由发起人本人刚刚调高"；
  - 模型无法发起授权或紧急访问：总线没有相应工具，接口只接受古灵会话 Cookie。
- **敏感空间名**：可申请的空间列表只包含负责人显式开启 `grantRequestsAllowed` 的空间（缺省关闭），其余空间对申请接口一律 404，不泄露院内敏感科室（如特殊病种空间）的名称与存在。
- **出域**：不受影响。紧急访问不改变模型路由、租户出域开关与 EgressGuard；L3 仍不进入内核，因而不会出域。
- **审计**：
  - 授予类动作、负责人 / 管理员收回、取代：审计失败即拒绝（503）；
  - 到期、清扫、申请人撤回 / 放弃、用户结束或会话关闭结束紧急访问：一定生效（ADR-0022 对 ADR-0016 的修订），失败告警 `audit.write-failed`；
  - `tool.called` 与 `tool.write-*` 记录范围、策略版本与授权；`breakGlassId` 只在范围确实提升时记录；
  - 理由与审查说明不入审计链。
- **敏感数据**：
  - 理由与审查说明为 L3 自由文本：命中身份证号、手机号、病历号规则即拒绝，响应与日志不回显命中内容，界面提示不填标识；
  - 授权理由只给申请人与目标空间负责人，紧急访问理由与说明只给发起人与审计员；
  - 不进入日志、审计链、内核与模型；列级加密随 4.3（R12 扩展）。
  - 测试数据只用合成理由。
- **数据库角色**：两张新表可由 `guling_app` 写入（含 data-plane 共用的同一角色），纳入 R18 与 4.3 的最小授权范围（data-plane 只需读取）。
- **内核隔离**：不涉及 DSH；不新增 kernel 网络上的监听端口；`kernel-port` 不变。成员事件流在 server 的 `/api` 上，只在 app 网络。
- **剩余风险**：
  - R23（新）：紧急访问期间取得的数据在结束后仍留在模型上下文中，可被后续轮次引用。以整会话标记、审计员按整会话审查、结束时建议新建会话对冲。
  - R12 扩展：规则只拦固定格式标识，姓名等仍可能写进理由；4.3 前明文存储。
  - R19 (b)：research 的 L1 行级数据仍可能含准标识（病区、统计口径），关联风险见 R19 (b)。
  - `handleParams` 声明义务依赖连接器作者，mcp-kit 只能启发式检查。
  - 负责人收回在审计不可用时失败，暴露至授权到期（≤ 72 小时）。
  - 紧急访问期间范围提升的实际效果取决于连接器对 `scope` 的实现（规格 011 的合成连接器已实现）。

## 被否决的更简单方案

- **OPA sidecar / Rego→Wasm / 保留分支只加矩阵测试**：见 ADR-0022。
- **复用 `approvals` 承载授权申请与事后审查**：
  - `approvals` 绑定会话（`session_id` 非空、复合外键到 `sessions`），只对会话本人列出，答复投递回会话队列，超时按 HITL 类型配置；
  - 授权申请不属于任何会话，由另一个人（目标空间负责人）处理；事后审查由审计员处理且不回投会话。
  - 复用需要放开外键、改列表与授权语义、在答复路径上分支，改动比两张小表大，且削弱 `approvals` 的现有约束。
  - 因此只在待办中心的**展示与推送**上统一，存储分开。
- **授权直接写成带 `expires_at` 的 `space_members` 行**：
  - 所有读 `space_members` 的查询都必须加时间条件，漏掉一处即越权（失败即放行）；
  - 与永久成员关系在同一行上冲突；
  - 申请与审批历史仍需另一张表。
  - 独立表在漏合并时只会少给权限。
- **授权在原空间会话中扩展数据范围到他空间**：需要改连接器协议（令牌声明多个空间）与每个连接器的行过滤。被否决。
- **紧急访问作为新用途 `emergency`**：用途中途不可变，mcp-kit 与连接器的用途枚举都要改，时限与审查仍需另建。被否决。
- **紧急访问按"成员 × 空间"而非按会话**：影响该成员全部会话，界面高亮与结束都不直观。被否决。
- **只靠清扫让授权与紧急访问失效**：清扫延迟或失败即越期访问。被否决，改为查询内时间条件。
- **紧急访问也提升写操作的范围**：写是对业务系统的变更，在紧急状态下扩大写的对象范围风险更高，且写本就需要用户确认，提升没有收益。被否决（只读）。
- **紧急访问放开 L3 或白名单**：L3 会进入内核与模型（可能出域）；白名单是空间对角色的明示授权。均不提升。
- **空间负责人审查紧急访问**：负责人可以调整上限，同时审查即自查。被否决，只由审计员审查（审计员不能兼任租户管理员，规格 002）。
- **成员事件流改为轮询**：REQ-APR-001 要求 SSE 推送；30 秒轮询保留为兜底。
- **research 只拒绝句柄形态的参数值**：原始病历号、证件号、手机号同样能定位个人，只看句柄形态等于留了旁路（安全审查 H1）。被否决，改为声明参数的任何非空值都拒绝。

## 偏离

- 路线图 4.2 的"PDP 切换 OPA"按 ADR-0022 改为"PDP 策略数据化"，OPA 暂不引入（ADR 接受后改路线图原文）。
- 规格 010 AC3 两处收紧：
  - **research 的写工具由 needs_approval 改为 deny**。理由：research 会话看不到标识（句柄按 L2 被裁剪），也不能按个体查询，写操作没有正当的目标对象；研究目的也不包含变更业务系统（目的限制）。
  - **research 在声明的个体标识参数中带任何非空值即 deny**（同时修订规格 012：research 的句柄参数不再解析）。
  - 部署时仍待处理的 research 写操作待办：同意后执行前复核改判 deny，按"执行前校验未通过"投递，不执行（运维发布说明写明）。
  - 3.1–3.6 的测试中未发现依赖旧行为的用例（合成连接器测试中 research 调用写工具已因级别被拒，原因不变；实现时以全量测试确认）。
- REQ-TEN-007 的"临时提权"限定为本会话**读操作**的数据范围 own → space（AC13 写明不提升的内容）；"自动生成事后审查待办"由审计员处理。
- REQ-APR-001 的"统一待办"实现为待办中心统一展示与成员级 SSE 信号，存储仍分三处（`approvals`、`space_grants`、`break_glass`）。

## 需要同步的文档

- **ADR**：
  - ADR-0022 状态；
  - ADR-0016 末尾追加 ADR-0022 中的修订文本；
  - ADR-0018 注：PDP 端口、输出校验与策略版本。
- **arc42**：
  - 05（构件：`SpaceGrantService`、`BreakGlassService`、`TodoSignals`、`access-policy.ts`；第 109 行"审批与人工确认"中"紧急访问审批"改为"临时授权审批、紧急访问事后审查"）；
  - 06（运行时视图：授权申请与审批、紧急访问）；
  - 08.3（PDP 顺序、策略表、范围义务、输出校验；策略文件修改须经安全审查）；
  - 08.7（例外清单）；
  - 11（新增 R23；R12 扩展到 `space_grants.reason`、`break_glass.reason`、`break_glass.review_note`；R18 加入两张新表与 4.3 最小授权范围）。
- **需求**：
  - `PRD-tenancy.md` 注：REQ-TEN-004（默认用途生效）、REQ-TEN-005（research 为 L1 行级、个体标识参数与写拒绝）、REQ-TEN-006、REQ-TEN-007（只读范围提升、审计员审查）；
  - `PRD-data-plane.md` 注：REQ-DP-002；
  - `PRD-approval-audit.md` 注：REQ-APR-001（授权申请与紧急访问审查进入待办中心、成员级 SSE）、REQ-AUD-001（4.2 起授权、紧急访问、审查事件入链）；
  - `NFR.md`：NFR-PERF-002 注（OPA 指标在引入 OPA 时适用；4.2 的 ≤ 3 ms 差值判据）；
  - `glossary.md`：重新定义"紧急访问"（声明理由后在限定时间内把本会话读操作的数据范围由本人负责提升为全空间，只读，结束后由审计员审查整个会话），新增"临时授权"。
- **路线图**：4.2 原文（ADR-0022 建议的措辞）与状态；进展日志（含 research 写待办的发布说明）。
- **规格**：
  - 规格 004 第 44 行：标注已在规格 017 交付（存储分开、展示与推送统一）；
  - 规格 010 修订记录：research 两处收紧、范围改由 PDP 给出；
  - 规格 012 修订记录：research 的句柄参数不再解析，声明义务扩大到所有个体标识参数；
  - 规格 007："不做"中"策略编辑器与 OPA（4.2）"改指 ADR-0022 的重新评估条件；
  - 规格 011：紧急访问时 `scope` 为 `space`。
- **数据库**：`docs/05-database/design.md` 表清单加 0015；原则一节的跨租户函数清单加 `ops_space_grants_to_expire`、`ops_break_glass_to_end`。
- **其他**：
  - `packages/mcp-kit/README.md`：`handleParams` 声明义务、启发式校验、`scope` 不得缓存；
  - 运维文档：`breakGlassMaxMinutes`、`grantRequestsAllowed`、至少两名审计员、审查职责、清扫、`audit.write-failed` 监控新增事件类型、research 写待办的发布说明。

## 验收标准 → 测试

用例名以 `REQ-TEN-004` / `REQ-TEN-005` / `REQ-TEN-006` / `REQ-TEN-007` / `REQ-DP-002` / `REQ-APR-001` / `REQ-AUD-001` / `NFR-SEC-001` / `NFR-SEC-003` / `NFR-PERF-002` 开头。

| AC | 测试 |
|---|---|
| AC1 | `apps/server/test/space.isolation.test.ts`：`getMe` 的空间项含默认用途、默认范围、紧急访问上限与授权到期时间；`apps/workbench/test/NewSessionDialog.test.tsx`：默认选中空间默认用途、可改选；`SessionList.test.tsx`：用途标签；`apps/server/test/tool-bus.isolation.test.ts`：连接器收到的 `purpose` 与会话一致；`openapi-routes.test.ts`：无修改用途的路由 |
| AC2 | `packages/core/test/access-policy.test.ts`：`REQ-TEN-005 用途 × 级别 × 类别矩阵全覆盖`——以 F0–F3 固定夹具枚举 3 用途 × 11 声明 × 读写共 66 格，逐格比对测试内独立写出的期望表（判定与原因）；期望表注明策略版本，与 `ACCESS_POLICY.version` 不一致即失败 |
| AC3 | `access-policy.test.ts`：`REQ-TEN-005 字段裁剪表`——经 `redact()` 断言 3 用途 × {L0, L1, L2, L3, 标识} 的输出（原值 / `[已裁剪：Lx]` / 句柄）。标识列（含 research 的 `e` 格）必须传入句柄回调调用 `redact()`；不传回调时标识按 L3 裁剪，测不到 L2 句柄级别的规则 |
| AC4 | `access-policy.test.ts`：前置规则逐条与顺序（内置、执行者、禁止、有效角色白名单、未知用途、未知 `defaultScope`、个体标识参数）；`tool-bus.test.ts`：research 在 `handleParams` 中带原始病历号、合成证件号、合成手机号、床位、句柄时一律 deny 且连接器未被调用；空值不触发；research 调用"声明标识但没有 ≤ L1 字段"的工具 → deny；research 的 `tools/list` 不含写工具；`executeWrite` 以 `w.args` 复核；`packages/mcp-kit/test/connector.test.ts`：未声明的标识类参数名拒绝启动 |
| AC5 | `access-policy.test.ts`：范围义务表（读 / 写 × 紧急访问 × 用途 × 正式成员 × 有授权 × 执行者 × 已持续时间对 `min(时长, 上限)` 的边界）；`tool-bus.test.ts`：claims 的 `scope` 取自判定；`tool.called` 与 `tool.write-*` 载荷含 `scope`、`policy`、`grantId`；`breakGlassId` 与 `pep.decision.breakGlass` 只在提升时出现 |
| AC6 | `access-policy.test.ts`（`NFR-SEC-003`）：`checkPolicy` 的各失败用例；冻结不可改；未登记策略 `createPdp` 抛错；`tool-bus.test.ts`：注入抛错的 PDP、输出越界（未知判定、未知范围、`allowedLevel = L3`、版本不符）→ 拒绝并审计；一致性检查：注入返回 `scope: 'space'` 的 PDP，分别在无紧急访问、写判定、执行者会话、`scopeRaised: false` 四种情况下 → 拒绝并审计；未知 `defaultScope` → deny；`breakGlassMaxMinutes` 为 `-1`、`1.5`、`"60"`、`999` → 按 0；`apps/data-plane/test/composition.test.ts`：组合根未传 `pdp` |
| AC7、AC8 | `packages/core/test/space-grants.test.ts`（假存储）：申请校验（时长、理由、标识命中、`grantRequestsAllowed` 关闭 404、已是成员、无负责人、重复）；审批人资格（非负责人与租户管理员 404、本人）；可授予角色（空、超过 8、`space_owner`、`developer`、不在白名单键）；审计失败 503 且无副作用。`apps/server/test/space-grants.isolation.test.ts`（真实数据库）：并发审批只成功一次；条件更新内的负责人复核（以非负责人身份调用仓储影响 0 行）；数据库约束拒绝特权角色、格式不符的角色、自批、`expires_at` 与时长不符；`valid_grant_roles` 拒绝含 NULL 元素、空数组、9 个元素、多维数组、`{space_owner}`、`{developer}`、`{Doctor}` 的数组，接受 `{doctor,nurse}`；他租户 404。`apps/workbench/test/SpaceGrantDialog.test.tsx`（申请、撤回、放弃）；`apps/workbench/test/console/GrantsPage.test.tsx`（收回、元数据视图） |
| AC9 | `space-grants.isolation.test.ts`（`NFR-SEC-001`）：无授权时对方空间 403、`tools/list` 为空、工具调用被拒；批准后可建会话，工具按授权角色的白名单判定，范围为对方空间默认；空间 B 的授权不影响空间 A 的凭据；X 的授权不影响 Y；授权会话不能发起紧急访问；`auth_tool_context` 与慢路径结果一致 |
| AC10 | `space-grants.isolation.test.ts`（`NFR-SEC-001`）：把 `starts_at` / `expires_at` 改到过去（测试以表所有者连接）后，下一次工具调用、建会话、读会话立即被拒，未运行清扫；清扫后 `ended / expired`、凭据吊销，只关闭被吊销凭据的会话（清扫前另建的无关会话不受影响）；申请超时；撤回与放弃立即生效，审计失败时仍生效且告警；负责人收回在审计失败时 503 且授权仍有效；`putSpaceMember` 取代授权并审计；撤回 / 放弃的审计载荷 `endReason` 正确；到期后授权期间的写待办执行前校验不通过 |
| AC11、AC12 | `packages/core/test/break-glass.test.ts`：前置条件逐条（他人会话、非 active、执行者会话、qc_audit / research、仅授权成员、正式成员但有有效授权、持有 `auditor` 角色 → 409、上限为 0、超上限、`defaultScope = space`、已在进行）；已到期未清扫的记录与已持续时间 ≥ 60 × 当前上限的记录在发起时被结束（`expired` / `cap-lowered`）；无其他在职审计员 → 409 `no-auditor`；24 小时第 4 次 → 429 且写 `break-glass.limit-hit`；理由标识命中；审计失败 503 且无记录与会话事件；无审计员时开启上限 409；`cap_set_by_self`；`apps/server/test/console.isolation.test.ts`：客户端 `putSpaceConfig` 带 `breakGlassCapChangedBy` / `breakGlassCapChangedAt` 被拒（400），存储的配置中不出现这些键。`break-glass.isolation.test.ts`：并发发起在锁下不超过 3 次；绕过应用层直接插入审计员发起的记录被触发器拒绝 |
| AC13 | `apps/server/test/break-glass.isolation.test.ts`（合成连接器）：紧急访问前读工具在 `own` 下只见本诊疗组患者，期间见全空间患者；期间转审批的写与执行都按 `own`（期间与结束后各一例）；L3 字段仍裁剪、白名单外仍 deny；同成员 S2 会话与执行者会话范围不变（`NFR-SEC-001`）；模型路由与出域判定不变 |
| AC14 | `break-glass.isolation.test.ts`：到期后下一次调用恢复 `own`（未运行清扫）；上限调低到小于已持续时间、或调为 0 后，下一次调用恢复 `own`；用户结束幂等；会话关闭即结束；清扫写 `break-glass.ended` 与会话事件，上限调低到已持续时间以下的记录以 `cap-lowered` 结束；审计失败时结束仍生效且告警 |
| AC15 | `apps/workbench/test/BreakGlassBanner.test.tsx`（横幅、倒计时、结束按钮与"新建会话"提示、按钮显示条件、曾使用标记）；`timeline.test.ts`（两种事件、判定标签）；`event-types.test.ts`（AsyncAPI 清单）；`e2e/browser/break-glass.spec.ts`（发起 → 横幅 → 结束 → 新建会话提示） |
| AC16 | `break-glass.test.ts`：只有审计员能审查、本人 403、负责人 403、进行中 409、重复 409；`break-glass.isolation.test.ts`：审查 SQL 对停用的审计员与非审计员影响 0 行；数据库约束拒绝自审；报表按角色过滤（负责人不见理由）、他租户不可见、按成员分组与计数、审查人获得审计员角色 ≤ 7 天时标记、`cap_set_by_self` 由 `space.config` 审计事件推导（他人修改或 24 小时前修改为假）；整会话审计接口；`apps/workbench/test/console/BreakGlassPage.test.tsx`：已结束未审查行标红、进行中标橙、"上限由本人调整"、待审查计数 |
| AC17 | `apps/server/test/todo-events.isolation.test.ts`：申请推送给目标空间负责人与申请人、不推送给其他成员与他租户；紧急访问结束推送给审计员；载荷只有 `kind`；Web 会话失效后断开；`apps/workbench/test/ApprovalList.test.tsx`：三类待办、收到信号后重新拉取 |
| AC18 | 各隔离测试断言审计事件类型、actor / target（`break-glass.started` 的 target 为会话 id）、载荷；例外与一般规则两类在审计失败时的行为 |
| AC19 | `apps/server/test/leak.isolation.test.ts` 扩展：合成理由与说明文本不出现在审计、日志、成功响应之外的位置；命中标识的 400 响应体与校验失败日志不含提交的文本；按角色的理由可见性（租户管理员、负责人看紧急访问理由时为 null） |
| AC20 | `pnpm bench:pep`（默认、`BENCH_SCENARIO=handles`、新增 `BENCH_SCENARIO=break-glass`；P95 ≥ 20 ms 或同次运行差值 > 3 ms 即非零退出） |
| RBAC | `packages/core/test/authz.test.ts`：新动作 × 全部角色 |

## 验证方式

- `pnpm check`
- `pnpm test:isolation`（改了权限与隔离相关代码）
- `pnpm stack:up && pnpm stack:smoke`（用户可见流程）
- `pnpm e2e`
- `pnpm bench:pep`（三个场景，结果记入进展日志）
- 内核适配层未改动，`pnpm test:contract` 不需重跑（提交说明写明）。

## 修订记录

- 2026-11-14（文档审查不批准 15 条、安全审查不通过 1 高 7 中；方向——不引入 OPA、声明式策略、单次 `auth_tool_context`——获认可，以下全部采纳）：
  - 待办中心：授权申请与待审查紧急访问进入待办中心并经成员级 SSE 通知，存储分开；`requirements` 增加 REQ-APR-001、REQ-AUD-001、NFR-SEC-001，跨空间用例映射 NFR-SEC-001。
  - ADR-0016 例外改为按发起者区分：负责人 / 管理员收回按一般规则；到期与清扫、申请人撤回 / 放弃、用户结束与会话关闭结束紧急访问为例外。ADR-0022 标注修订 ADR-0016 并给出修订文本，补"保留分支只加矩阵测试"的被否决方案。
  - 自由文本改为 L3，按角色返回，400 不回显，泄漏测试扩展到错误响应与校验日志。
  - research（H1）：声明的个体标识参数任何非空值都拒绝；连接器声明义务与 mcp-kit 启发式校验；`executeWrite` 以 `w.args` 复核；用户故事改为 L1 行级并引 R19 (b)；规格 012 修订。
  - 矩阵：F0–F3 固定夹具、每格期望原因与判定顺序、`redact()` 裁剪表。
  - 授权：可授予角色为允许规则（减去 `space_owner`、`developer`）；成为正式成员即取代授权；只关闭本事务吊销的会话；非负责人一律 404；`grantRequestsAllowed` 开关防止泄露敏感空间名。
  - 配置失败即拒绝：未知 `defaultScope` 拒绝，非法 `breakGlassMaxMinutes` 按 0。
  - 迁移：复合外键、全部枚举的 `check`、时长与到期的等式约束、自审约束、时间只来自 SQL `now()`；`auth_tool_context` 连接条件逐字写出并补同租户隔离用例（M1）。
  - 紧急访问：只读；只由审计员审查（开启须有审计员，R23 原"负责人自查"风险因此消除，R23 改为"数据留在模型上下文"）；报表标出本人刚调高上限；24 小时 3 次频率限制与告警；整会话标记与审查、结束时建议新建会话；授权下与执行者会话拒绝；调低上限即时截断；发起前结束过期记录；`breakGlassId` 只在提升时记录。
  - PDP 输出校验、策略登记（`WeakSet`）、组合根不注入、策略文件须安全审查（M6）。
  - 审计：申请超时与频率超限事件；`break-glass.started` 以会话为 target。
  - 基准：保留 20 ms 判据，另加同次运行 ≤ 3 ms 差值判据。
  - 文档同步清单补齐（PRD-approval-audit、规格 004 / 012、数据库设计、术语表、arc42 05 第 109 行、R18、research 写的理由与发布说明）。
- 2026-11-14（协调方补充）：持有租户 `auditor` 角色的成员不能发起紧急访问（409 `break-glass-auditor`，应用层 + 插入触发器），职责分离，消除"唯一审计员自行发起即无人审查"的缺口。
- 2026-11-14（复审：文档审查批准、安全审查通过，以下实现注记已写入）：清扫与 `endStale` 以 `cap-lowered` 结束超过当前上限的紧急访问；角色约束改用逐元素检查的 `valid_grant_roles` 辅助函数；PEP 增加范围一致性检查；`cap_set_by_self` 从 `space.config` 审计事件推导，不设保留键；mcp-kit 唯一标识参数词表（子串匹配）；报表显示审查人获得审计员角色的时间并标记 ≤ 7 天；范围伪代码改用 `input.scope.space`；迁移前基准基线；STABLE CHECK 的迁移注释；裁剪表标识列须传句柄回调；`space-grant.withdrawn` 带 `endReason`；发起时复核仍有在职审计员。
- 2026-11-14（实现注记，后端）：
  - `executeWrite` 先复核再领取：复核结果（范围、策略版本、授权）要写进与领取同事务的 `tool.write-started`；复核失败仍领取并以"执行前校验未通过"结束（与原先同一出口）。
  - `ops_break_glass_to_end` 另结束会话已不在进行中（如已中断）的紧急访问（`session-closed`），比设计更早进入待审查。
  - `listBreakGlass` 的 `review` 缺省 `pending`；`BreakGlassReport` 增加 `active`（未结束且按数据库时间未到期，供报表标橙）；`Session.breakGlass` 复用 `BreakGlass` schema（含 `sessionId`）。
  - `putSpaceConfig`：上限大于 0 的每次保存都复核在职审计员（不只在调高时）；`SpaceConfig` 两个新键不写 OpenAPI `default`（生成类型保持可选），缺省值由服务端补齐。
  - `ownsSpace` 在主体带有正式成员集合时要求该空间为正式成员（授权角色不可能含 `space_owner`，纵深防御）。
  - `break-glass-executor`：古灵会话从不是执行者会话，接口层的该分支只作纵深；执行者凭据由 `auth_tool_context` 的 `c.parent_session_id is null` 与 PDP 双重排除（隔离测试覆盖）。
  - AC19 泄漏断言放在 `space-grants.isolation.test.ts` / `break-glass.isolation.test.ts`（捕获 server 日志流与审计链），`getMe` 新字段断言在 `auth.isolation.test.ts` 与 `space-grants.isolation.test.ts`；`leak.isolation.test.ts`、`space.isolation.test.ts` 未改。
  - 清扫在 server 以独立的 60 秒定时器运行（与待办清扫同周期）。
- 2026-11-15（安全代码审查 6 项低风险，已修复并各有测试）：
  - L1：PEP 输出校验另查——写工具的判定只能是 `deny` / `needs_approval`；范围提升要求正式成员且无授权；`allowedLevel` 不高于该用途的 `maxLevel`（未知用途只能拒绝）。
  - L2：本身是该空间负责人（`space_owner`）的审计员不能审查该空间的紧急访问（403；审查语句内 `not exists` 复核）——负责人可调整上限，审查即自查。
  - L3：用户结束与会话关闭结束时，审计与会话事件记录存储返回的实际结束原因（已到期的记为 `expired`）。
  - L4：会话清扫（迁移 0016 `ops_sessions_to_close`）另关闭成员已不能进入空间（无成员关系、无有效授权）的 starting / active 会话。
  - L5：同一成员对同一空间 24 小时（数据库时间）内至多申请 5 次，按成员 × 空间事务级咨询锁串行；超限 429 `grant-rate-limited` 并以 `auditOrAlert` 写 `space-grant.limit-hit`。
  - L6：数据平面收录工具目录时同样以 `IDENTIFYING_PARAM_WORDS`（词表移入 core，mcp-kit 再导出）检查未声明的标识类顶层参数，命中不收录。

- 2026-11-16 注记（规格 036，步骤 6.2）：
  - 工具总线在 PDP 判定之后，对使用 preset 的会话拒绝不在 `preset_tools` 中的工具，原因代码 `preset`。该原因由工具总线产生，不是 PDP 的输出：本规格的 PDP 输出校验（原因集合）不变，会话事件 `tool.decision` 与审计的原因枚举增加 `preset`，并带 `pdpDecision`；
  - 新动作 `preset.author`（本空间正式成员关系中的 `developer` / `space_owner`，临时授权不带这两个角色，与本规格 AC8 一致）；成员失去该角色或离开空间的事务中，关闭其在该空间的草稿试跑会话（与"只关闭本事务吊销的会话"同一模式）；
  - 试跑会话不能发起紧急访问（409 `break-glass-not-allowed`）。
- 2026-11-23 注记（规格 024，步骤 4.10a，ADR-0029 对 ADR-0022 的修订）：
  - 访问策略第 3 版：新增 `executorMaxLevel`（L3）、按用途的 `domainMaxLevel` 与 `l3FreeTextToEgressParent`（默认否）；本规格"策略自检"中的 `kernelMaxLevel ≤ L2` 不变，只约束根会话；执行者会话只在执行模型在域内、成员为正式成员时可以超过它（临时授权成员仍以 `maxLevel` 为上限）；
  - PDP 输入增加 `executor`（`inDomain`、委派子集、是否交出过 L3、连接器是否声明在域内）；原因集合增加执行者规则（写、子集外、交出 L3 后的域外连接器）；紧急访问不提升执行者范围。
