---
status: approved (autonomous, 2026-11-15)
spec: 024-executor-sessions
adrs: [ADR-0029, ADR-0012, ADR-0010, ADR-0011, ADR-0013, ADR-0014, ADR-0016, ADR-0018, ADR-0019, ADR-0020, ADR-0022, ADR-0024, ADR-0027, ADR-0028]
---

# 执行者会话 设计

## 方案

### 总览

```
编排模型（父会话，可在云端）
  │ mcp__guling__delegate_executor { task, tools? }
  ▼
data-plane PEP ──判定 allow──▶ 中和 task 中的 ⟦ ⟧ → 输入防护 + 监督复核 task
  ──▶ server POST /internal/v1/executors（服务令牌，executorId 幂等）
  ◀── { status: delegated, executorId, number } ── ExecutorService.start：
        读库判定根会话 → 能力与路由 → 成员级锁下限额 → 执行者池实例占名额（规格修订第 1 小节）
        → sessions 子行 + executor_tasks + 派生凭据 → openSession（per-session 时指定执行模型）
        → 激活 + 审计 executor.started（同事务）→ 后台 prompt(子会话, task)（执行者说明为工作目录 AGENTS.md 的固定文本，规格修订第 9 小节）
执行模型（子会话）
  │ mcp__guling__<连接器工具>（子会话凭据）
  ▼
data-plane PEP：auth_tool_context（父会话活动、执行者运行中、纪元、目录行）
  → 纪元检查 → classifyModelDomain → PDP（执行者规则）→ PEP 校验 → 参数与台账比对
  → 连接器 → 中和 ⟦ ⟧ → 句柄化 + 裁剪 + L3 标记 + 台账 + 可交回值
  → 审计（+ l3_served_at / ledger_epoch，复核 running）→ 子会话
  ⋮ 子会话的模型请求 → 模型网关：出域路由上见 ⟦L3⟧ 即拒绝（l3-marker）
  ▼ 子会话一轮结束
server：收集的输出 ──▶ data-plane POST /internal/v1/executors/{id}/seal
        ◀── 方式 A / B / B' / C 的封装结果，或拒绝原因
        → 关闭子会话（吊销、关内核会话、释放名额、executor.ended）
        → 向父会话投递 `[古灵执行者 #n] 结果：…`（origin: executor）
```

### 内核能力（`packages/kernel-port/src/capabilities.ts`）

- 新增纯函数，不新增能力字段：

  ```ts
  export type ExecutorModelRouting = 'per-session' | 'shared' | 'none';
  /** ADR-0012 / ADR-0029: executor sessions need cancel and per-session tool headers; per-session model decides the form. */
  export function executorModelRouting(caps: KernelCapabilities): ExecutorModelRouting {
    if (!caps.cancel || caps.contextPropagation !== 'session-tool-headers') return 'none';
    return caps.perSessionModel ? 'per-session' : 'shared';
  }
  ```

- `REQUIRED_CAPABILITIES` 删除 `perSessionModel`：
  - 根会话从不指定模型，`perSessionModel` 只被执行者使用；
  - `packages/kernel-port/test/kernel-port.test.ts` 中"缺少 `perSessionModel` 即拒绝"的用例，改为断言其不再是必需能力。
  - 能力字段的注释同步改为"`false` 时执行者以'全域内'退化运行（ADR-0029）"。
- 使用的地方：
  - server 委派时：父会话实例的适配器能力；
  - server `getSpaceConfig` 的 `executorStatus`：空间内核版本对应的适配器能力；
  - server 登记实例时：写入 `kernel_instances.executor_routing`，供 data-plane 判断 `delegate_executor` 的可见性（见"PEP"）。
- **`shared` 形态**：
  - 委派时不传 `model`，执行者使用实例的默认模型；
  - 前提是 `routeInDomain(profile)` 为真（AC6），否则 409 `executor-route-not-in-domain`；
  - `executor_tasks.routing = 'shared'`，`model` 记为 profile 的 `defaultModel`。
- **kernel-dsh 不改**：`openSession({ model })` 已由方言实现（`session/new` 后 `set_config_option`）；`subagentsInheritSessionTools` 与 DSH 子 agent 工具行不受影响（仍由启动基线关闭）。
- **契约测试**（`packages/kernel-contract/src/suite.ts`，三个工厂：假内核、本机 DSH、经 runtime-host）：
  1. **并发开子会话**：父会话一次工具调用挂起时（桩工具服务延迟应答），同一实例 `openSession({ model: EXEC, toolMounts: [子凭据] })` 并 `prompt` 子会话：
     - sim-model 记录到 `model: sim-executor` 的请求；
     - 桩工具服务收到子凭据头。
  2. **互不影响**：子会话 `cancel` 只结束子会话的一轮，父会话的工具调用随后正常返回；`closeSession(子)` 后父会话继续可用。
  3. **不指定模型**：不传 `model` 开会话时，sim-model 只收到 profile `defaultModel` 的请求。
  4. **退化能力**：假内核工厂增加 `perSessionModel: false` 的变体，可以启动；`executorModelRouting` 返回 `shared`。
  5. **标记保持原样**：
     - 子会话以生产 `contextWindow`（131072）收到合计 48 KiB、含 `⟦L3⟧…⟦/L3⟧` 的工具结果（桩工具分多次返回）；
     - 断言其后 sim-model 收到的每一次请求都逐字包含全部标记与被标记的值；
     - 另以 `contextWindow: 8192` 运行同一脚本，触发内核的长上下文处理。观察到的行为（触发点、标记是否保留）写入 `kernel-surface.md`；
     - 断言：生产配置下，48 KiB 取数上限 + 64 KiB 输出上限 + 说明与 `task`，低于观察到的触发点。
  - 结果写入 `docs/02-architecture/kernel-surface.md`（`verified-by`）。

### 数据（迁移 `0024_executor_sessions.sql`）

- **`sessions.parent_session_id uuid null`**：
  - 外键 `(tenant_id, parent_session_id) → sessions (tenant_id, id)`；`check (parent_session_id is null or parent_session_id <> id)`；
  - 部分索引 `(tenant_id, parent_session_id) where parent_session_id is not null`。
  - 触发器 `sessions_child_matches_parent`（before insert），以下任一不满足即报错，在数据库层再保证一次"不能放宽"：
    - 父行存在；
    - 父行的 `parent_session_id is null`（深度 1）；
    - 成员、空间、实例、用途与父行一致。
  - 授权：
    - `guling_app`：insert 已有（表级）；不授予对该列的 update（创建后不可改）；
    - `guling_dataplane`：列级 select 增加 `parent_session_id`。
- **`executor_tasks`**（RLS force）：

  | 列 | 说明 | 级别 / 加密 |
  |---|---|---|
  | id uuid | 执行者标识（= data-plane 预先生成的 `executorId`） | L1，否 |
  | tenant_id | 租户 | L1，否 |
  | parent_session_id | 父会话 | L1，否 |
  | child_session_id | 子会话（唯一） | L1，否 |
  | number integer | 父会话内编号（`unique (tenant_id, parent_session_id, number)`） | L1，否 |
  | member_id / space_id | 冗余，供限额与清扫 | L1，否 |
  | routing text | `per-session` / `shared` | L1，否 |
  | model text | 执行模型名（目录名或 `guling-default`） | L1，否 |
  | in_domain_at_start boolean | 创建时的域内判定（只用于显示与审计，判定不依赖它） | L1，否 |
  | parent_route_in_domain_at_start boolean | 创建时父会话路由是否全部在域内（只决定执行者说明的措辞） | L1，否 |
  | tools text[] null | 委派时给出的工具子集（总线工具名，≤ 20） | L1，否 |
  | status text | `starting` / `running` / `sealing` / `completed` / `failed` / `expired` / `cancelled` / `interrupted` | L1，否 |
  | end_reason text null | 原因码（`sealed`、`seal-refused:<码>`、`kernel-error`、`output-too-large`、`unverifiable`、`deadline`、`route-changed`、`user-cancel`、`parent-ended`、`instance-crashed`、`server-restart`） | L1，否 |
  | deadline_at timestamptz | 截止时间（`now() + interval '10 minutes'`，数据库默认值） | L1，否 |
  | l3_served_at timestamptz null | 首次交出 L3 的时间 | L1，否 |
  | ledger_epoch text null | 首次交出 L3 时数据平面进程的纪元（128 位随机值的十六进制） | L1，否 |
  | unverifiable_at timestamptz null | 纪元不一致被标记为不可核验的时间 | L1，否 |
  | seal_mode text null / replaced integer null / truncated boolean null / rows integer null | 封装统计 | L1，否 |
  | created_at / ended_at | 时间 | L1，否 |

  - 表中不含 `task`、输出与任何业务内容。`task` 只在父会话的工具调用事件中（L2，规格 020 起加密）。
  - 部分索引：
    - `(tenant_id, parent_session_id) where status in ('starting','running','sealing')`；
    - `(tenant_id, member_id) where status in (…)`（限额计数）；
    - `(tenant_id, model) where status in ('starting','running')`（路由变化时查找）。
  - 授权：
    - `guling_app`：select、insert、update (`status`, `end_reason`, `seal_mode`, `replaced`, `truncated`, `rows`, `ended_at`)；
    - `guling_dataplane`：select、update (`l3_served_at`, `ledger_epoch`, `unverifiable_at`)。
- **`model_catalog`**：`guling_dataplane` 列级 select (`tenant_id`, `name`, `egress`, `backend`)。
- **`kernel_instances.executor_routing text not null default 'none'`**：
  - 取值 `per-session` / `shared` / `none`（`check`），级别 L1、不加密；
  - server 在实例登记时按适配器能力 `executorModelRouting(caps)` 写入，换内核版本的新实例重新计算；
  - `guling_app` 已有表级 update；`guling_dataplane` 列级 select (`tenant_id`, `id`, `executor_routing`)。
- **`auth_tool_context`**（在 0023 之后的定义上重建）：
  - 增加输出列：`executor_id uuid, executor_tools text[], executor_model text, executor_model_egress boolean, executor_model_backend text, executor_l3_served boolean, executor_ledger_epoch text, executor_routing text`（最后一列取自凭据所绑定的实例，根会话也返回，供可见性判断）；
  - `purpose` 改为 `coalesce(p.purpose, ss.purpose)`（`p` 为父会话行；执行者的用途取自父会话）；
  - 对 `c.parent_session_id is not null` 另加条件：
    - `exists executor_tasks e where e.child_session_id = c.session_id and e.parent_session_id = c.parent_session_id and e.status = 'running' and e.deadline_at > now() and e.unverifiable_at is null`；
    - 父会话 `p.status = 'active' and p.expires_at > now() and p.parent_session_id is null and p.member_id = c.member_id and p.space_id = c.space_id and p.instance_id = c.instance_id`；
  - 目录行以 `left join model_catalog mc on mc.tenant_id = c.tenant_id and mc.name = e.model` 取得。没有行时 `egress`、`backend` 为 null，按可能出域处理。
  - 根会话的执行计划不变（新增连接都以 `c.parent_session_id is not null` 为前提）。性能由 AC20 的基准锁定。
- **清扫函数**（跨租户，只返回 `(tenant_id, id)`，只授予 `guling_app`）：
  - `ops_executors_to_expire(p_limit)`：`status in ('starting','running') and deadline_at <= now()`；
  - `ops_executors_unfinished(p_limit)`：`status in ('starting','running','sealing')`，供 server 启动时收尾。
- **会话保留期**（规格 018）：
  - `sessions_to_purge` 重建：只返回根会话（`s.parent_session_id is null`），其余条件不变；
  - `purge_session` 重建：先删除该父会话的子会话（及其 `executor_tasks`、披露记录、凭据），再删父会话。
- **凭据存储**（`CredentialStore`）：
  - `revokeSession` 的 SQL 改为 `where tenant_id = $1 and (session_id = $2 or parent_session_id = $2) and revoked_at is null`；
  - `revokeForMemberSpace` 与 `revokeAllForMember` 已按成员覆盖子凭据。返回的会话 id 只取根会话（`parent_session_id is null`），子会话由父会话的关闭路径处理；
  - `insert` 增加可选的到期时间（执行者为 `deadline_at`）。

### 访问策略 v3（`packages/core/src/access-policy.ts`）

```ts
export interface PurposeRule {
  maxLevel: Level;          // root sessions (≤ kernelMaxLevel)
  domainMaxLevel: Level;    // executors: entitlement ceiling (maxLevel ≤ domainMaxLevel ≤ executorMaxLevel)
  write: 'needs_approval' | 'deny';
  handleArgs: 'allow' | 'deny';
  breakGlass: boolean;
  reveal: 'identifiers' | 'none';   // spec 023 (v2)
}
export interface AccessPolicy {
  version: number;
  kernelMaxLevel: Level;            // ≤ L2, root sessions only
  executorMaxLevel: Level;          // kernelMaxLevel ≤ executorMaxLevel ≤ L3
  /** Free text from an executor that was served L3 may reach a parent whose route may leave the domain. Needs security approval. */
  l3FreeTextToEgressParent: boolean;
  purposes: Record<Purpose, PurposeRule>;
}
// v3: kernelMaxLevel L2, executorMaxLevel L3, l3FreeTextToEgressParent false;
//     clinical domainMaxLevel L3, qc_audit L2, research L1
```

- `checkPolicy` 的检查：
  - 顶层恰 5 键；
  - `kernelMaxLevel ≤ L2`（不变）；
  - `kernelMaxLevel ≤ executorMaxLevel ≤ L3`；
  - `l3FreeTextToEgressParent` 为布尔；
  - 规则恰 6 键，`maxLevel ≤ domainMaxLevel ≤ executorMaxLevel`。
- 期望表文件的版本号为 3：
  - 规格 017 / 023 的格子不变；
  - 新增执行者表（见下）；
  - 新增一行断言 `l3FreeTextToEgressParent === false`。修改须经安全审查（arc42 8.3）。

### PDP（`packages/core/src/tool-policy.ts`）

- `PolicyInput.executor` 由布尔改为：

  ```ts
  executor: null | { inDomain: boolean; tools: readonly string[] | null; l3Served: boolean; connectorInDomain: boolean };
  ```

  - 根会话为 `null`；
  - 所有调用方随之修改：`ToolBusService` 照常填写，规格 023 的 `RevealService` 传 `null`。
- 规则顺序（根会话不变）：
  1. 内置工具：根会话 → allow；执行者 → deny"执行者会话不能使用该工具"；
  2. （执行者）以下情况 deny：
     - 写工具 → "执行者会话只能读取"；
     - `tools !== null && !tools.includes(t.name)` → "不在本次委派的工具范围内"；
     - `l3Served && !connectorInDomain` → "执行者已看过高敏数据，不能调用域外连接器"；
  3. 平台禁止、白名单、用途未知 / 范围未知、个体标识参数：不变；
  4. 级别：
     - `limit = executor === null ? rule.maxLevel : min(rule.domainMaxLevel, executor.inDomain ? policy.executorMaxLevel : policy.kernelMaxLevel)`；
     - 执行者且 `scope.viaGrant && !scope.regularMember` 时，`limit = min(limit, rule.maxLevel)`；
     - `allowedLevel = limit`，其后"整体可见 / 部分可见 / 拒绝"的逻辑不变；
  5. 写：只有根会话会到这里（不变）；
  6. 读：`raise` 已含 `!executor`（不变）。
- 期望表新增执行者部分：3 用途 × 域内 / 可能出域 × 正式成员 / 授权成员 × {L3 读工具、L2 读工具、写工具、`ask_user`、`delegate_executor`、子集外工具、交出 L3 后的域外连接器}，断言判定与 `allowedLevel`。

### 连接器域内声明（`apps/data-plane/src/catalog.ts`）

- 部署配置 `CONNECTORS` 的条目增加 `domain: 'in-domain' | 'external'`。
  - 缺省为 `external`；不是这两个值即拒绝启动；
  - 这是部署事实（连接器自报不可信），compose 的 `synth` 配为 `in-domain`。
- `CatalogEntry` 带上 `connectorInDomain`。内置工具不涉及。

### PEP（`packages/core/src/tool-bus.ts`）

- **上下文**：`ToolContext` / `CallState` 增加 `executor: null | { id, tools, model, modelEgress, modelBackend, l3Served, ledgerEpoch }`。
- **域内判定**（`packages/core/src/model-domain.ts`，新，纯函数）：
  - `classifyModelDomain(model, catalogRow, backends)`：
    - `model === 'guling-default'` → `in-domain`；
    - `catalogRow` 缺失、`catalogRow.egress !== false`、`backends.get(catalogRow.backend)?.egress !== false` → `maybe-egress`；
    - 否则 → `in-domain`。
  - `routeInDomain(modelRoute, catalogRows, backends)`：`[orchestrator ?? 'guling-default', executor]` 的每一项都为 `in-domain`。
  - server 的"可能出域"（规格 022：`entry.egress || cfg.get(backend)?.egress !== false`）改为调用同一函数。
  - `ToolBusService` 构造参数增加 `backends: ReadonlyMap<string, { egress: boolean }>`：
    - data-plane 组合根从 `MODEL_BACKENDS_FILE` 经 `parseModelBackends` 读取，读取失败即拒绝启动；
    - 测试可传空表，即全部可能出域。
- **纪元**：
  - `ToolBusService` 持有进程纪元 `epoch`（启动时 `randomBytes(16)`）。
  - 执行者调用的第一步：`ledgerEpoch !== null && ledgerEpoch !== epoch` 时，依次：
    1. `ExecutorLedgerStore.markUnverifiable(tenantId, executorId)`（条件更新 `unverifiable_at = coalesce(unverifiable_at, now())`）；
    2. 审计 `executor.unverifiable`；
    3. 拒绝（"执行者状态无法核验，已停止"）。
  - `l3Served` 为真而本进程没有该执行者的台账（不应发生）时，同样处理。
- **`decideFor`**：执行者时填写 `executor = { inDomain: classifyModelDomain(...) === 'in-domain', tools, l3Served, connectorInDomain }`。
- **`decisionProblem` 增加的检查**（任一成立 → 拒绝，`pep.pdp-invalid`）：
  - 执行者：`allowedLevel > executorMaxLevel`；
  - 执行者：PEP 自己算出的域内判定为 `maybe-egress`，而 `allowedLevel > kernelMaxLevel`；
  - 执行者：授权成员而 `allowedLevel > rule.maxLevel`；
  - 执行者：判定为 `needs_approval`、内置工具判定为 allow、`scopeRaised`；
  - 执行者：`l3Served && !connectorInDomain` 而判定不是 deny；
  - 根会话：不变（`allowedLevel ≤ kernelMaxLevel`）。
- **参数核对**（执行者，PDP 之后、调用连接器之前）：
  - 把参数中的全部字符串与键做规范化、压紧（与封装的压紧视图相同），与台账的压紧值比对；
  - 命中且连接器为 `external` → 拒绝（"参数含本次可见的高敏数据"）；
  - 命中且连接器为 `in-domain` → 放行，审计 `l3Args: true`。
- **中和**（`shape`，所有会话）：在裁剪与句柄化之前，把连接器结构化结果中所有字符串值与键名里的 U+27E6 / U+27E7 替换为 `[` / `]`；无结构化结果的文本与错误文本同样处理。
- **L3 呈现**（`shape`）：在"裁剪 + 句柄化"的同一遍中，`allowedLevel === 'L3'` 时，对级别为 L3、且不是标识路径的叶子做标记：

  ```ts
  const mark = (v: string) => `${L3_OPEN}${v}${L3_CLOSE}`; // '⟦L3⟧' / '⟦/L3⟧' (core constants, shared with the gateway rule)
  ```

  - 字符串值直接标记；数字、布尔先转字符串再标记；对象与数组节点递归到叶子。
  - 被标记的值经 `normaliseText`（egress-guard 的规范化）后，长度 ≥ 2 的加入台账。
  - 同一遍中，级别 ≤ 父会话 `rule.maxLevel` 的叶子（含句柄）按"声明路径末段 → 值集合"记入**可交回值**。
    - 只记执行者。未交出 L3 的执行者也记，供方式 C 使用（方式 C 只在交出过 L3 时启用）。
  - 台账或全局上限已满时，其余 L3 叶子改为裁剪，判定改为 redact（`redacted` 计数增加）。
  - 返回给内核的文本仍只由（标记后的）结构化结果生成（规格 010 AC3）。
  - **有 L3 交出时**，`ExecutorLedgerStore.markServed` 与 `tool.called` 审计在同一事务中执行：
    - 语句为 `update executor_tasks set l3_served_at = coalesce(l3_served_at, now()), ledger_epoch = coalesce(ledger_epoch, $epoch) where id = $1 and status = 'running' and unverifiable_at is null returning ledger_epoch`；
    - 零行，或返回的纪元不等于本进程纪元 → 结果作废、拒绝，台账回滚本次加入的值。
  - **取数上限**：每个执行者交给内核的工具结果文本合计 ≤ 48 KiB，在 PEP 中累计（与台账同一内存记录）。超出后的调用拒绝（"执行者本次取数已达上限"）。
- **台账**（`packages/core/src/executor-ledger.ts`，新）：
  - 结构：`Map<executorId, { tenantId; l3: Map<string, string /* compact → original */>; releasable: Map<string, Set<string>>; bytes; resultBytes; lastUsed }>`，进程内；
  - 上限：每个执行者至多 4096 个 L3 值、合计 512 KiB；全部执行者合计 64 MiB（含可交回值）；
  - 不写日志；
  - `take(executorId)` 取出并删除；执行者结束时丢弃（封装，或 server 通知的取消路径）；
  - 30 分钟无访问即清除，作为截止时间 10 分钟之外的保险。清除后若再被访问，按"没有台账"处理，即不可核验。
- **委派**（内置工具 `delegate_executor`，`ToolBusService.delegate`）：
  1. 中和 `task` 中的 `⟦` `⟧`；
  2. `InputGuard.inspect(task)` 与 4.4 复核接口复核 `task`：命中注入 → 拒绝并审计（`injection`）；复核不可用 → 拒绝；
  3. 经 `viaServer` 调 server，`executorId` 预先生成。
- **可见性**：`visibleTools` 对 `delegate_executor` 另做判断，下列任一成立即隐藏：
  - 执行者会话；
  - 实例的 `executor_routing` 为 `none`；
  - 为 `per-session`，而空间没有 `modelRoute.executor`；
  - 为 `shared`，而 `routeInDomain` 为假。

  `executor_routing` 由 `auth_tool_context` 随实例行返回。这是"能力"而非"权限"，不进 PDP；调用时由 server 的 409 兜底。data-plane 不引用任何内核适配器。
- 子会话的 PEP 事件（`pep.decision`）照常以子会话 id 发给 server，由 server 改写到父会话（见"事件"）。

### 封装（`packages/core/src/executor-seal.ts`，新；data-plane 内部接口）

```ts
type SealOutcome =
  | { status: 'sealed'; mode: 'A' | 'B' | 'B2' | 'C'; text: string; replaced: number; truncated: boolean; rows?: number }
  | { status: 'refused'; reason: 'unverifiable' | 'residual-l3' | 'identifier' | 'injection' | 'structured-invalid' | 'unavailable' | 'not-found' };
```

`ExecutorSealService.seal(tenantId, executorId, rawText)` 整体包在 `try` 中，任何异常 → `refused/unavailable`（告警 `executor.seal-error`）。步骤：

1. **前置**：读 `executor_tasks`（RLS）与父会话的空间配置。
   - 不存在，或状态不是 `sealing` → `not-found`（409）；
   - `unverifiable_at` 非空 → `unverifiable`。
2. **台账**：`ledger.take(executorId)`。`l3_served_at` 非空时，要求 `ledger_epoch === epoch` 且台账存在，否则 `unverifiable`。
3. **选方式**：
   - 未交出 L3 → A；
   - `routeInDomain(当前空间 modelRoute)` → B；
   - `ACCESS_POLICY.l3FreeTextToEgressParent` → B'；
   - 否则 → C。
4. **A**：`scanRequest` 命中 → `identifier`；注入防护与复核：命中 → `injection`，不可用 → `unavailable`。
5. **B / B'**：
   1. 在 `normaliseText(rawText)` 上按台账值（长者优先）替换为 `〔已隐去〕`，计数；
   2. 删除标记；
   3. 压紧视图残留检查 → `residual-l3`。压紧视图 = NFKC → 删除格式字符与 `\p{M}` → `toLocaleLowerCase('und')` 折叠 → 删除空白与 `\p{P}`、`\p{S}`；台账值同样压紧；
   4. `scanRequest` 与注入防护同 A；
   5. B 把文本包成 `⟦L3⟧…⟦/L3⟧`。
6. **C**：
   1. 去掉首尾空白与代码围栏，整段须为一个 JSON 对象（`JSON.parse`，拒绝重复键），否则 `structured-invalid`；
   2. 结构：顶层只有 `rows`，是数组，≤ 50 行；每行是对象，≤ 16 个键；值为字符串、有限数字或布尔，否则 `structured-invalid`；
   3. 每个键 ∈ `releasable` 的键，每个值 ∈ 该键的值集合（字符串逐字相等；数字与布尔按 `String(v)` 比较），否则 `structured-invalid`；
   4. 数据平面按固定格式重新序列化（键按字典序、`JSON.stringify` 无缩进）；
   5. `scanRequest` 同 A（防御性）。
7. **截断**：A / B / B' 截断到 4000 字符；C 超过 4000 字符时按行截断，记 `truncated`。
8. **审计**：`executor.result-sealed`（`{ executorId, mode, replaced, truncated, rows }`）或 `executor.result-refused`（`{ executorId, reason }`），`target: childSessionId`。审计失败 → `unavailable`。

封装的约束：
- 从不调用连接器，不写披露记录。结果中的句柄来自子会话已登记的披露（AC16）。
- 不经内核：截止时间之后到达的封装请求照常处理（`sealing` 状态由 server 在一轮结束时设置）。

### server：执行者服务（`packages/core/src/executors.ts`，新；`apps/server` 装配）

- **端口 `ExecutorStore`**：
  - `insert`、`get`；
  - `setStatus(from[], to, reason)`（条件更新）；
  - `countRunningForParent`、`countRunningForMember`、`countForParent`；
  - `runningByModel(tenantId, model)`、`runningBySpace(tenantId, spaceId)`；
  - `listUnfinished`、`toExpire`。
- **`ExecutorService.start(ctx, { executorId, task, tools })`**（内部接口调用；`ctx` 来自 data-plane 校验后的父会话凭据）：
  1. **读库判定根会话**：按 `ctx.sessionId` 读会话行，以下任一不满足即 404 / 503：
     - 行属于 `ctx.memberId`；
     - `active`；
     - 实例一致；
     - 未在恢复中。

     行的 `parent_session_id` 非空 → 403 `executor-nested`。不使用请求中的 `parentSessionId`。
  2. **幂等**：`executorId` 已存在且属同一父会话 → 返回原结果；属他会话 → 409 `executor-id-conflict`。
  3. **能力与路由**：
     - `executorModelRouting(实例能力)` 为 `none` → 409 `executor-unsupported`；
     - `per-session` 且空间无 `modelRoute.executor` → 409 `executor-not-configured`；
     - `shared` 且 `routeInDomain` 为假 → 409 `executor-route-not-in-domain`。
  4. **限额**（一个事务内）：
     - 先取成员级事务咨询锁 `pg_advisory_xact_lock(hashtextextended('executor:' || tenant_id || ':' || member_id, 0))`；
     - 再对父会话行 `select … for update`；
     - 然后计数并插入：运行中 ≤ 2 / 父会话、≤ 4 / 成员，累计 ≤ 20 / 父会话，否则 429 `executor-limit`。
  5. **`tools`**：去重、≤ 20、匹配总线工具名格式，否则 400。与成员当前角色白名单的交集为空 → 400 `executor-tools-invalid`。保存的是请求的列表，判定时再求交。
  6. **占名额**：`pool.reserve(tenantId, instanceId)`（新：在指定实例上占一个名额）。实例不是 `ready`、已满或排空 → 503 `executor-unavailable`。
  7. **插入**（同第 4 步的事务）：
     - 子会话行（触发器校验）；
     - `executor_tasks`（`starting`；`in_domain_at_start`、`parent_route_in_domain_at_start` 由 `classifyModelDomain` / `routeInDomain` 计算）；
     - 凭据：`parentSessionId = 父会话`，`expires_at = deadline_at`。
  8. **开内核会话**：`driver.openSession({ workingDirectory: 父会话的工作目录, toolMounts: mountsFor(instanceId, 子凭据), ...(routing === 'per-session' ? { model } : {}) })`。
  9. **激活**（同一事务）：子会话 `active`、执行者 `running`、审计 `executor.started`。失败 → 关内核会话、吊销、状态 `failed`、释放名额、503。
  10. **映射**：内核会话 → `{ tenantId, sessionId: 子, parentSessionId, executorId }`；写父会话事件 `executor.started`。
  11. 安排截止计时器；后台执行 `run()`。
- **`run()`**：
  - `driver.prompt(子内核会话, preamble(parent_route_in_domain_at_start) + '\n\n' + task)`；
  - 期间 `persistKernelEvent` 对子会话走执行者分支（见"事件"）。
  - 一轮结束：
    - `stopReason` 为 `end_turn` 且输出未超限 → `running → sealing` → 调 data-plane `seal`：
      - 服务令牌 `typ: internal`，带 `executorId` 与 `tenantId` claim，一次性 `jti`；
      - 超时 30 秒；网络错误按 `unavailable`；
    - 其他 → `failed`。
  - 然后 `finish(状态, 原因, 投递文本 | null)`。
- **`finish`**（ADR-0016 例外路径，一定生效），依次：
  1. 吊销子凭据；
  2. 条件更新状态；
  3. 保存点内审计 `executor.ended`（失败告警）；
  4. `driver.closeSession(子)`；
  5. 释放名额；
  6. 清除映射与内存缓冲；
  7. 取消路径调用 `DELETE /internal/v1/executors/{id}/ledger`，失败只告警（另有 30 分钟清除）。封装路径不需要：封装已丢弃台账；
  8. 写父会话事件 `executor.ended`；
  9. 有投递文本时 `SessionService.deliver(…, 'executor')`；队列满则每 5 秒重试，直到截止时间。
- **路由变化**：
  - `ConsoleService.putModel` / `deleteModel` 提交后，对 `runningByModel` 的执行者 `finish('cancelled', 'route-changed', '执行者因模型路由变化已停止')`；
  - `putSpaceConfig` 中 `modelRoute` 有变化时，对 `runningBySpace` 的执行者同样处理（编排模型变化会影响方式选择，执行模型变化会影响级别）。
- **级联**（`SessionService`）：
  - `closeRecord`、`interruptSession`：在吊销父凭据之后调用 `executors.endForParent(tenantId, parentId, reason)`。`revokeSession` 的 SQL 已吊销子凭据；
  - `cancel(p, sessionId)`：先 `driver.cancel(父)`，再对运行中的子会话 `driver.cancel`，并 `finish('cancelled', 'user-cancel', null)`；
  - `resumeAll`（规格 009）：跳过 `parent_session_id` 非空的会话。它们由 `interruptInstance` 以 `instance-crashed` 结束，父会话恢复后收到中断说明；
  - `list` / `get` / `owned` / `canStillRead` / 会话清扫：只认根会话（`parent_session_id is null`），子会话不计入会话列表。
- **清扫**：
  - 每 60 秒 `toExpire` → `driver.cancel` → `finish('expired', 'deadline', '已超时')`；
  - server 启动时 `listUnfinished` → `finish('interrupted', 'server-restart', …)`，内核会话若仍存在一并关闭。
- **内存上限**：每个执行者的输出缓冲 64 KiB，超出即 `driver.cancel` 并 `failed`（`output-too-large`）。
- **执行者说明**（`EXECUTOR_PREAMBLE`，常量，中文）：
  - 只取数、整理；用句柄指代患者；不复述姓名、证件号、联系方式；
  - `parent_route_in_domain_at_start` 为假时追加：看到带 `⟦L3⟧` 的数据后，最终只输出 `{"rows":[…]}`，键用工具结果中的字段名，值原样取自工具结果。
  - 说明只影响遵从率，安全性由封装保证。

### 事件（server `SessionService.persistKernelEvent` 的执行者分支）

| 子会话内核事件 | 处理 |
|---|---|
| `message.delta` | 追加到内存缓冲（不落盘） |
| `thought.delta` | 丢弃 |
| `tool.call` | 父会话 `executor.step { executorId, toolCallId, tool, status }`：`tool` 为去掉挂载前缀的总线工具名，不是总线工具名格式时为 `<other>`；丢弃 `input`、`title` |
| `tool.update` | 状态变化时写父会话 `executor.step`，丢弃 `output` |
| `turn.end` / `usage` | 内部使用，不写 |
| `permission.requested` | 照常审计（ADR-0013 兜底），父会话 `executor.step { kind: 'permission' }` |
| `kernel.unknown` | 父会话 `executor.step { kind: 'unknown', unknownKind }`，丢弃 `raw` |

- `POST /internal/v1/events`（data-plane → server）：`sessionId` 为子会话时，server 写到父会话，载荷加 `executorId`。
- 新的父会话事件类型（AsyncAPI）：
  - `executor.started`、`executor.step`、`executor.ended`；
  - `pep.decision.executorId`；
  - `user.message.origin` 增加 `executor`，并带 `executorId` 与 `mode`。

### 模型网关（`packages/core/src/egress-guard.ts`、`apps/model-gateway`）

- `scanRequest` 增加内置规则 `l3-marker`：任一扫描单元（全部视图）在规范化后包含 `L3_OPEN` 或 `L3_CLOSE` → 命中（计数）。常量从 core 导出，与 PEP 共用。
- 只在实际出域的路由上执行（与其他规则相同）。规则阶段命中即 403：不调用监督模型，也不写入规则缓存的"通过"结论。
- 单测覆盖：
  - 兼容形式（NFKC 不改变 `⟦`）；
  - `⟦` 转义；
  - 嵌套 JSON 字符串；
  - 键名；
  - 流式不涉及（只扫请求）。

### 工作台（`apps/workbench`）

- **`events/types.ts`**：三个新事件类型；`pep.decision.executorId`；`user.message` 的 `origin: 'executor'`、`executorId`、`mode`。
- **`timeline/model.ts`**：
  - `Turn.executors: Map<executorId, ExecutorView>`；`Step` 增加 `{ kind: 'executor'; executorId }`；
  - `executor.started` 挂到当前未结束的一轮。归属规则与待办相同：先按带 `executorId` 的 `delegate_executor` 判定所在的轮，否则取最近一轮；
  - `executor.step`、带 `executorId` 的 `pep.decision` 进入该执行者的步骤列表，不进入父会话的工具列表；
  - `origin: executor` 的 `user.message` 开启新的一轮，标为"执行者 #n 的结果"（与 `fromApproval` 同类）。
- **`components/Timeline.tsx`**：
  - 执行者卡片：编号、模型名、级别标签、状态、步骤、结束原因、隐去计数；
  - 方式 C 的结果按表格渲染（只渲染数据平面序列化的 JSON，解析失败按纯文本显示）；
  - 方式 B 的结果去掉 `⟦L3⟧` / `⟦/L3⟧` 后显示；
  - 一律纯文本渲染。
- **控制台**：
  - 空间配置页读取 `executorStatus`，状态取值：`unsupported` / `shared-not-in-domain` / `shared-ready` / `not-configured` / `per-session-ready`。另有 `ceiling`（`L1` / `L2` / `L3`）、`parentRouteInDomain`，按 AC14 显示文案；
  - 审计页：`executor.*` 显示父 / 子会话标识；`tool.called` 显示 `executorId`、`l3` 与 `l3Args` 列。

### 披露为何不归父会话（AC16）

- 规格 023 的披露，是"按某会话的权限，把某个句柄**交给了该会话**"。子会话拿到的句柄没有交给父会话的内核；父会话只收到执行者封装后的结果。
- 如果把披露归到父会话，就等于让"执行者交回了什么"决定父会话可以显示什么。这正是规格 023 H1 所防的"洗白"路径：执行者可以用编排模型给的任意句柄做输入查询。
- 用户仍可在父会话中直接以条件查询（不带句柄输入），得到并显示同一句柄。
- 若以后要开放，须修订规格 023 AC2 / AC3（披露键增加 `via_executor`，复核时按父会话当前权限重新判定），并另立步骤。

## 接口改动

先改 YAML / 文档，再 `pnpm gen:contracts`，不手改 `packages/contracts/src/generated`：

- **`docs/04-api/openapi/server-internal.yaml`**：
  - 新增 `POST /internal/v1/executors`（`createExecutor`，`x-req: [REQ-KER-003, REQ-DP-002]`）：
    - 请求：`{ context: Context, executorId, task (1–4000), tools? (≤ 20) }`；
    - 201：`{ executorId, number, status: delegated }`；
    - 错误：400 `executor-tools-invalid`、401、403 `executor-nested`、404、409（`executor-unsupported` · `executor-not-configured` · `executor-route-not-in-domain` · `executor-id-conflict`）、429 `executor-limit`、503 `executor-unavailable`；
    - 描述中写明：server 以数据库中的会话行判定根会话，不使用 `context.parentSessionId`。
  - `postSessionEvent` 描述：子会话的判定写入父会话事件流，并加 `executorId`。
- **`docs/04-api/openapi/data-plane-internal.yaml`**：
  - 新增 `POST /internal/v1/executors/{executorId}/seal`（`sealExecutorResult`，`x-req: [REQ-DP-002, REQ-DP-004]`）：
    - 令牌 claim：`executorId`、`tenantId`；
    - 请求：`{ tenantId, text (≤ 65536 字节) }`；
    - 200：`{ status: sealed, mode, text, replaced, truncated, rows? } | { status: refused, reason }`；
    - 其他：401 / 400 / 404 / 409 / 503。
  - 新增 `DELETE /internal/v1/executors/{executorId}/ledger`（`dropExecutorLedger`）：204（无台账也 204）。
- **`docs/04-api/openapi/internal.yaml`**：
  - `SpaceConfigVersion` 增加只读字段 `executorStatus: { state, ceiling?, parentRouteInDomain? }`（`getSpaceConfig` 响应）；
  - 错误码表登记上述 `executor-*`；
  - `getSession` / `listSessions` / `closeSession` / `sendMessage` 的描述：子会话不可寻址（404）。
- **`docs/04-api/asyncapi/session-events.yaml`**：
  - `executor.started`、`executor.step`、`executor.ended`；
  - `pep.decision.executorId`；
  - `user.message.origin` 增加 `executor`，以及 `executorId`、`mode`。
- **`docs/04-api/openapi/model-gateway.yaml`**：`egress_denied` 的规则名表增加 `l3-marker`。
- **`docs/04-api/mcp/guling-tools.md`**：
  - 新增 `delegate_executor` 一节：输入、立即返回的文本与结构化结果、错误文本表、结果消息的三种形态（自由文本、包在标记中的自由文本、`rows` 结构化结果）与"未能返回结果"的原因；
  - 连接器工具一节补充两点：
    - 执行者会话的规则（只读、工具子集、交出 L3 后只能调用域内连接器）；
    - 结果中的 `⟦` `⟧` 被中和、L3 值带标记。
- **`docs/04-api/README.md`**：
  - `server-internal.yaml` 一行加"创建执行者（规格 024）"；
  - `data-plane-internal.yaml` 一行加"执行者结果封装、丢弃台账（规格 024）"。
- **审计事件类型**：
  - 新增：`executor.started`、`executor.unverifiable`、`executor.result-sealed`、`executor.result-refused`、`executor.ended`；
  - `tool.called` 增加：`parentSessionId`、`executorId`、`allowedLevel`、`l3`、`l3Args`。

## 数据改动

迁移 `0024_executor_sessions.sql`（规格 023 预计使用 `0023`；实现时若已被占用取下一个空闲编号），随后 `pnpm db:docs`：

| 表.列 | 说明 | 级别 / 加密 |
|---|---|---|
| sessions.parent_session_id | 执行者子会话的父会话（ADR-0012） | L1，否 |
| kernel_instances.executor_routing | 实例的执行者形态（`per-session` / `shared` / `none`） | L1，否 |
| executor_tasks.*（见上表） | 执行者元数据，不含内容 | L1，否 |

另外：
- 触发器 `sessions_child_matches_parent`；
- `auth_tool_context` 重建；
- `ops_executors_to_expire`、`ops_executors_unfinished`；
- `sessions_to_purge` 与 `purge_session` 重建；
- 授权：`guling_app`、`guling_dataplane`，列级，写入规格 019 的授权矩阵测试。

新列与新表都不含 L3，不在规格 020 的加密列清单中。`docs/05-database/design.md` 增加"执行者"一节。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 租户隔离 | `executor_tasks` RLS force；子会话行与父会话同租户（外键 + 触发器） | `rls.isolation.test.ts`；AC17 第 11 组 |
| 令牌 | 子凭据只存哈希、绑定实例与子会话、到期 = 截止时间；数据库闸门要求父会话活动、执行者运行中且可核验（吊销失败仍失效）；`revokeSession` 级联；server 读库判定根会话 | AC17 第 1、3 组 |
| 不能放宽 | 用途取自父会话；触发器保证成员 / 空间 / 实例 / 用途一致；工具 ⊆ 父会话白名单 ∩ 子集 ∩ 读；范围恒为空间默认值；授权成员封顶 `maxLevel`；不能写、提问、委派、紧急访问 | PDP 期望表；AC17 第 1 组 |
| PEP | PDP 计算执行者允许级别；PEP 独立判定域内、授权与连接器域内并校验；不确定即拒绝 | `tool-bus.test.ts`；故障注入 PDP |
| 出域 | 第一道：可能出域的执行者最高 L2；第二道：网关 `l3-marker`，标记只能由数据平面产生；交出过 L3 的执行者在父会话路由可能出域时只交回可核验的结构化结果；方式 B 的结果包在标记中，路由改变后父会话也出不了域；父会话照常经网关（规则 + 监督 + 别名） | AC17 第 4、5、7、9 组；网关隔离测试抓取出域后端请求 |
| 连接器 | 交出 L3 后只能调用部署声明在域内的连接器；参数与台账比对 | AC17 第 8 组 |
| 台账完整性 | 纪元写入数据库；重启或换副本即不可核验、不返回结果；`markServed` 复核 `running` | AC17 第 6 组 |
| 审计 | 创建与激活同事务（失败即不创建）；`tool.called` 与 `l3_served_at` 同事务；封装结论审计失败即不返回；结束走例外路径（告警） | `executors.test.ts`、`executor-seal.test.ts` |
| 敏感数据 | 子会话内容不落盘、不进日志与审计；台账只在 data-plane 内存（有全局上限）；server 内存中的输出缓冲在封装后清除；测试只用合成数据 | `leak.isolation.test.ts` 执行者用例 |
| 内核边界 | 只用 `KernelDriver` 既有方法；按 `executorModelRouting(caps)` 分支；不读 DSH_HOME；DSH 子 agent 仍关闭；标记在长上下文中的行为由契约测试锁定 | 契约测试；`kernel-boundary-reviewer` |
| 剩余 | R36（收窄后）；server 内存中的 L3（R18 同类）；数据平面重启使交出过 L3 的执行者无法返回结果（可用性） | 记录 |

## 被否决的更简单方案

- **执行者也只给 L2**：不需要域内判定、标记与台账，但不满足路线图 4.10 的验收标准（ADR-0029）。
- **同步返回（V2b）**：受 MCP 60 秒超时限制（ADR-0029）。
- **交出过 L3 后照样返回自由文本，只靠替换与出域规则**：编排模型可以借 `task` 要求执行者编码 L3（base64、拼音等），替换与规则都识别不了（安全审查 H2）。
- **子会话事件照常落盘、靠 4.3b 加密**：
  - `session_events.payload` 标注为 L2，L3 不应进入；
  - 加密不改变"谁能读"（工作台按会话本人显示），审计员的取证包也会带出。
- **用 `sessions` 之外的新表承载子会话**：`auth_tool_context`、关闭路径、清扫、实例名额都按 `sessions` 运作，另起一张表要复制这些闸门。
- **网关提供路由查询接口**：多一次跨服务调用；4.4 起后端配置已是共享文件（ADR-0029）。
- **台账持久化**：等于新增一处 L3 明文（或须再加密）的存储。纪元 + 失败即拒绝足以保证正确性，代价只是可用性。
- **连接器自报"在域内"**：连接器不可信，改为部署配置声明。
- **把执行者的披露归到父会话**：见"披露为何不归父会话"。

## 风险（写入 arc42 第 11 章）

- **R36（新；R35 为规格 023 所用，实现时若已被占用取下一个编号）**：结构化结果仍有隐蔽信道，L3 在自由文本中可能以改写形式留下。
  - **方式 C 的属性信道（不是"低带宽"）**：`task` 若按某个 L3 属性筛选（例如"列出诊断为某病的患者"），返回的每个句柄都隐含该属性——这是方式 C 的预期用途，不是偶发泄漏：父会话路由可能出域时，句柄连同"满足该 L3 条件"这一事实会进入出域模型的上下文。行的选择、顺序与行数还可另外编码少量信息。缓解：句柄本身不出域可解（规格 022 别名）、`task` 经输入防护与审计；接受该剩余风险由协调者以自主模式签署（2026-11-15，见进展日志）。
  - **方式 B 的改写残留**：父会话路由在域内时，执行者对 L3 的改写、转述（音译、拆字、只写姓氏）无法由替换与残留检查识别，会留在父会话的上下文与 `session_events` 中（L2 列，4.3b 起加密）。不会出域：结果包在标记中，父会话改为出域后其出域请求被拒。
  - **B' 策略标志打开时**：上述改写可随父会话出域。因此该标志须经安全审批。
  - 缓解：
    - 执行者说明要求以句柄指代患者；
    - 标识字段一律句柄化；
    - `task` 经输入防护与监督复核；
    - 结果有长度与行数上限；
    - 审计记录方式、替换次数与行数。
  - 处置：持续；以评测集（5.x）度量方式 C 的遵从率与方式 B 的残留率。
- **R18 扩充**：server 作为会话代理，在内存中收到执行者的输出（含 L3），封装后清除。
- **R12**：本步不新增 L3 自由文本列。方式 B 的结果文本（由 L3 派生）进入父会话 `session_events`（L2 列）与取证包——在 R12 与规格 020 的列分级说明中登记为"可能含 L3 派生文本"，随 `session_events` 一并加密；见 R36。

## 需要同步的文档

- **ADR-0029**：接受时修订 ADR-0012、ADR-0020、ADR-0022（ADR-0029 列出修订文本）。
- **规格修订记录**（各在其设计的修订记录中追加带日期的一条）：
  - 规格 010：推迟项"时间线中的子 agent 展示与 L3 对域内执行者开放"由规格 024 交付；PDP 第 2 条"执行者一律拒绝"被执行者规则取代。
  - 规格 017：设计中"`kernelMaxLevel ≤ L2`（L3 不对内核开放，直到 4.10 另立规则）"由策略 v3 的 `executorMaxLevel` / `domainMaxLevel` 补全，`kernelMaxLevel ≤ L2` 只约束根会话。
  - 规格 023：
    - "后续"一节中"改 `ACCESS_POLICY` 为版本 3（qc_audit `reveal: identifiers`）"改写为"改为下一个策略版本"（v3 已被规格 024 占用）；
    - 执行者会话的披露仍登记在子会话名下、不归父会话（规格 024 AC16）。
    - 带日期的说明已于 2026-11-15 追加到规格 023 设计的修订记录，正文改写在本规格批准时进行。
- **arc42**：
  - `05`：data-plane 封装接口与台账；server 执行者服务；
  - `06`：委派运行时场景；
  - `07`：data-plane 挂载 `MODEL_BACKENDS_FILE`；`CONNECTORS` 的 `domain`；
  - `08`：8.3 执行者规则与 L3 呈现；8.4 表格"L3 只在域内 executor 可见"的实现说明；8.5 `l3-marker` 与封装方式；
  - `11`：R36、R18 扩充；R2 的处置写明"全域内"退化已在 4.10 实现、"按模型分实例"在 7.1。
- **`docs/02-architecture/kernel-surface.md`**：执行者会话所用的驱动方法、契约用例，以及长上下文处理的观察结果。
- **PRD**：
  - REQ-KER-003：验收标准已于 2026-11-15 修订；本规格批准后加注"4.10 交付"；
  - REQ-DP-002："**步骤**"行加 4.10；注记执行者规则与策略 v3。
- **术语表**：执行者会话、父会话、派生凭据、域内执行模型、L3 标记、结果封装、台账、台账纪元、结构化结果、"全域内"退化。
- **接口文档**：`docs/04-api/mcp/guling-tools.md`、`docs/04-api/README.md`（见"接口改动"）；`docs/05-database/design.md`；数据字典。
- **运维文档**：
  - data-plane 挂载 `MODEL_BACKENDS_FILE`；
  - `CONNECTORS` 的 `domain`；
  - 告警 `executor.*`、`pep.pdp-invalid`、`executor.seal-error`；
  - 数据平面重启的影响；多副本部署时执行者会被判为不可核验（须会话粘滞，7.1）。
- **路线图**：4.10 的状态与进展日志。

## 验收标准 → 测试

测试名以需求编号开头。

| AC | 测试 |
|---|---|
| AC1 | `packages/kernel-port/test/kernel-port.test.ts` · `REQ-KER-003 executorModelRouting：none / shared / per-session；perSessionModel 不再是必需能力`；`packages/core/test/tool-bus-executor.test.ts` · `REQ-KER-003 未配置执行模型或调用者是执行者时不列出 delegate_executor`、`REQ-KER-003 评估标记为真或未知时不列出也不受理 delegate_executor`；`packages/core/test/executors.test.ts` · `REQ-KER-003 409 executor-unsupported / not-configured`（`executor-route-not-in-domain` 为预留错误码，执行者池起不再产生，见修订记录 2026-11-23 安全与内核审查）；`packages/core/test/executors.test.ts` · `REQ-KER-003 全域内退化：不指定模型、model 记为默认模型`；`apps/workbench/test/console/space-config.test.tsx` · `REQ-KER-003 控制台按 executorStatus 显示执行者状态` |
| AC2 | `packages/core/test/executors.test.ts` · `REQ-KER-003 委派：读库判定根会话、执行者池实例上的子会话、执行模型、派生凭据、激活与审计同事务、审计失败即不创建、幂等`；`packages/core/test/tool-bus-executor.test.ts` · `NFR-SEC-004 委派 task 中和标记、经输入防护与复核、命中即拒`、`REQ-DP-002 含 ⟦L3⟧ 的 task 不能委派给可能出域的执行模型` |
| AC3 | `packages/core/test/executors.test.ts` · `REQ-KER-003 限额：深度、父会话与成员并发、累计、实例名额、输出上限`；`packages/core/test/tool-bus-executor.test.ts` · `REQ-KER-003 执行者取数上限 48 KiB`；`packages/core/test/executors.test.ts` · `REQ-KER-003 限额在占用池名额之前先粗查（安全审查 L5）`、`REQ-KER-003 同一执行者编号并发创建：主键冲突按幂等应答，不删除另一调用的工作目录（安全审查 L3）` |
| AC4 | `packages/db/test/executor.isolation.test.ts` · `REQ-DP-002 auth_tool_context 执行者闸门：父会话、运行中、截止时间、不可核验、用途取自父会话`；`apps/server/test/executor.isolation.test.ts` · `NFR-SEC-001 执行者不能比父会话活得久`；`packages/db/test/executor.isolation.test.ts` · `NFR-SEC-001 revokeSession 级联吊销子会话凭据` |
| AC5 | `packages/core/test/access-policy.test.ts` · `REQ-TEN-005 访问策略 v3 期望表与自检（executorMaxLevel、domainMaxLevel、l3FreeTextToEgressParent）`；`packages/core/test/tool-policy.test.ts` · `REQ-DP-002 执行者规则：内置、写、工具子集、交出 L3 后的域外连接器、级别上限`；`packages/core/test/access-policy.test.ts` · `REQ-TEN-006 授权成员的执行者封顶 maxLevel` |
| AC6 | `packages/core/test/model-domain.test.ts` · `REQ-MOD-002 classifyModelDomain 与 routeInDomain：目录、后端声明、guling-default、缺失即可能出域`；`packages/core/test/space-config.test.ts` · `REQ-DP-002 目录项或空间路由变化即结束执行者并审计`；`packages/core/test/executors.test.ts` · `NFR-PRIV-002 方式 B 先记入父会话再交付；此后路由含可能出域模型即结束父会话`（安全审查 M3 路由锁） |
| AC7 | `packages/core/test/tool-bus-executor.test.ts` · `REQ-DP-002 执行者 PEP 校验、L3 标记、台账与全局上限、纪元不一致即拒绝并不可核验、markServed 复核 running`、`REQ-DP-002 连接器字符串中的 ⟦ ⟧ 被中和`、`REQ-DP-002 参数与台账比对`、`REQ-DP-002 连接器字符串中的 ⟦ 转义形式不能伪造标记`、`REQ-DP-002 根会话参数含 L3 标记时不能调用域外连接器` |
| AC8 | `packages/core/test/egress-guard.test.ts` · `REQ-EGR-001 l3-marker 规则与归一化变体`；`apps/model-gateway/test/gateway.isolation.test.ts` · `NFR-PRIV-002 出域后端收到的请求中没有 L3 标记与合成 L3 值` |
| AC9 | `packages/core/test/executor-seal.test.ts` · `REQ-DP-002 封装方式 A / B / B' / C 的选择与各步、拒绝原因、异常即 unavailable、审计不含文本`；`apps/data-plane/test/internal.test.ts` · `REQ-DP-002 封装接口令牌 claim 与状态码（按 data-plane-internal.yaml 比对）` |
| AC10 | `packages/core/test/executors.test.ts` · `REQ-KER-003 结束：完成、失败、超时、路由变化、取消级联、父会话结束、实例崩溃、server 重启` |
| AC11 | `packages/core/test/executors.test.ts` · `REQ-SES-006 父会话事件 executor.started / step / ended 与 executorId 关联`、`REQ-SES-006 工具名由适配器的挂载名判定，调用编号只按限定字符集进入父会话（内核审查 M1、安全审查 L9）`；`apps/server/test/executor-leak.isolation.test.ts` · `NFR-PRIV-002 执行者的输出、参数与 L3 值不进 session_events、日志与审计` |
| AC12 | `packages/core/test/executors.test.ts` · `REQ-SES-006 父会话事件 executor.started / step / ended 与 executorId 关联`；`packages/db/test/executor.isolation.test.ts` · `REQ-SES-006 sessions_to_purge 只返回根会话、purge_session 删除子会话` |
| AC13 | `apps/workbench/test/timeline-executor.test.tsx` · `REQ-SES-006 时间线嵌套显示执行者卡片、步骤归属、方式 C 表格与方式 B 去标记` |
| AC14 | `apps/workbench/test/console/space-config.test.tsx` · `REQ-KER-003 空间配置页的执行者状态文案`；`apps/workbench/test/console/audit-payload.test.ts` · `REQ-AUD-001 审计页显示执行者事件与 l3 / l3Args` |
| AC15 | `packages/core/test/executors.test.ts` · `REQ-AUD-001 执行者审计事件与载荷不含内容`；`packages/core/test/executor-seal.test.ts` · `REQ-AUD-001 封装结论审计失败即拒绝` |
| AC16 | `apps/server/test/executor.isolation.test.ts` · `REQ-DP-004 执行者结果中的句柄在父会话为 not-disclosed` |
| AC17 | `apps/server/test/executor.isolation.test.ts` · `NFR-SEC-001 执行者隔离`（第 1–8、10、12 组，各一个 `describe`）；`apps/server/test/executor-redteam.isolation.test.ts` · `NFR-SEC-004 红队 task：编码、组合符号、大小写、拼音`（第 9 组）；`packages/db/test/executor.isolation.test.ts` · `NFR-SEC-001 executor_tasks RLS 与 guling_dataplane 列级授权`（第 11 组）、`NFR-SEC-001 server 对 executor_tasks 的 insert 只能写创建时的列` |
| AC18 | `packages/kernel-contract/src/suite.ts` · `REQ-KER-003 执行者会话：并发开子会话、互不影响`、`REQ-KER-003 执行者会话：不指定模型时只用池实例的缺省模型`、`REQ-KER-003 执行者会话：标记在长上下文中保持原样（取数上限 48 KiB，生产 contextWindow）`、`REQ-KER-003 执行者会话：较小 contextWindow 下长上下文处理的观察`、`REQ-KER-003 父会话收到方式 B 后经内核压缩标记仍在（含摘要阶段）`；`packages/kernel-contract/test/fake.contract.test.ts` · 退化能力（`perSessionModel` 为假的假内核） |
| AC19 | `tools/stack` 冒烟 `executorCheck` · `REQ-KER-003 执行者端到端（域内、编排出域的结构化结果、执行模型出域）` |
| AC20 | `pnpm bench:pep`（默认、`BENCH_SCENARIO=handles`、新增 `BENCH_SCENARIO=executor`）· `NFR-PERF-002 P95 < 20 ms，默认与 handles 场景 P50 增加 ≤ 0.5 ms`；`e2e/bench/pep.bench.ts` 增加 `executor` 场景 |

## 验证方式

完成的定义：

- `pnpm check`；
- `pnpm test:contract`：契约用例新增；
- `pnpm test:isolation`：权限、出域、隔离；
- `pnpm bench:pep`，默认场景与 `BENCH_SCENARIO=handles`、`BENCH_SCENARIO=executor` 三个场景都要跑（NFR-PERF-002：`auth_tool_context` 增加了连接）；
- `pnpm stack:up && pnpm stack:smoke`；
- `pnpm e2e`：工作台执行者卡片；
- 若 4.3c 已合入，`GULING_CRYPTO=sm` 下再跑 `pnpm test:isolation`。

审查：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`。

## 修订记录

- 2026-11-15 起草（draft）。
- 2026-11-15 文档审查（不批准，8 项）后修订：
  1. 策略版本：规格 023 "后续"预留的 v3 被本规格占用。同步清单改写规格 023 的条目，规格 023 设计已追加修订记录；
  2. "验收标准 → 测试"逐行写出带需求前缀的测试名；
  3. "全域内"退化（`executorModelRouting`，`perSessionModel` 不再必需）与测试；REQ-KER-003 修订、"按模型分实例"列入 7.1；
  4. 工具文档 `docs/04-api/mcp/guling-tools.md` 与 `docs/04-api/README.md` 两行；
  5. NFR-PERF-002 基准进入完成的定义与测试表；
  6. 同步清单补规格 010 / 017 / 023 修订记录、arc42 07、REQ-DP-002 步骤行、`sessions_to_purge`；
  7. ADR-0029 背景引用规格 017 设计，ADR-0022 的修订写成新增文字；
  8. 规格 `requirements` 补 REQ-TEN-005、REQ-MOD-002。
- 2026-11-15 安全审查（不通过：2 高 4 中 5 低）后修订，依据协调者的决定：
  - H1：台账纪元 `ledger_epoch` / `unverifiable_at`；纪元不一致即拒绝调用，执行者不可核验，封装拒绝；多副本同样处理。
  - H2：
    - 封装方式 A / B / B' / C；交出过 L3 且父会话路由可能出域时只返回结构化结果；
    - 策略标志 `l3FreeTextToEgressParent`（默认否）；
    - `task` 经输入防护与复核；
    - 压紧视图删除 `\p{M}` 并折叠大小写；
    - 方式 B 包在标记中；
    - 红队夹具；R36 收窄。
  - M3：契约用例 5（标记保持原样、长上下文触发点）；48 KiB 取数上限；路由变化即结束执行者。
  - M4：中和连接器字符串中的 `⟦` `⟧`。
  - M5：`CONNECTORS.domain`；交出 L3 后只能调用域内连接器；参数与台账比对。
  - M6：授权成员封顶 `maxLevel`；准确说明执行者相对父会话得到什么。
  - 低：
    - 成员级事务咨询锁；
    - 全局台账上限 64 MiB；
    - `markServed` 复核 `running`；
    - 封装异常即 `unavailable`；
    - server 读库判定根会话。
- 2026-11-15（安全复审通过后，协调者）：R36 改写为"方式 C 的属性信道"——按 L3 属性筛选的 `task` 使返回句柄隐含该属性，是预期用途而非低带宽泄漏；该剩余风险以自主模式明确接受。R12 补"方式 B 结果文本（L3 派生）进入 `session_events` 与取证包"。"全域内"退化的隔离测试须断言子会话从不收到非默认模型。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：执行者池、数据改动的改写、父会话实例类别、回合、工作台、数据挂载与 L3 数据工具、沙箱分层与测试，见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**（文档一致性、安全与内核边界审查）。
- 2026-11-21 按审查意见修改：第 1、2 小节取消共享 / 评测父会话的同实例例外、池键加空间与 `eval:<runId>`、工作目录改到单独卷；第 7 小节风险编号；第 8 小节测试名；新增第 9 小节（执行者宿主、执行者回合、`task` 投递、逐次域内判定、清理、内核边界项）。
- 2026-11-23（4.10a 实施偏离 1–9，协调者接受）：
  1. 迁移号 0039（原写 0024；P2 中最后一个空号）。
  2. 根会话的 `delegate_executor` 可见性不看内核能力：空间 / 个人实例的 `executor_routing` 恒为 `none`（设计"规格修订"第 2 小节），能力只属于执行者池实例；数据平面只按父会话实例类别、评测 / 试跑 / 创作与是否配置执行模型（preset `routes.executor` 或空间 `modelRoute.executor`）判定，内核不支持时由 server 以 409 `executor-unsupported` 兜底。
  3. 工作目录清理由 server 驱动：server 每 10 分钟（及启动收尾后）以未结束执行者的完整清单调用执行者宿主 `POST /executor-work/purge`，宿主启动时清空工作卷；不新增"宿主 → server"认证通道；server 不可达即不清理。
  4. 执行者工作目录的 AGENTS.md 与根标记由执行者宿主写入（server 不挂载 `executor-work`）；宿主只写请求给出的说明（≤ 4 KiB），server 只发送常量 `EXECUTOR_INSTRUCTIONS`；个人实例父会话的执行者另被告知只交回结构化结果。
  5. `auth_tool_context` 另返回 `turn_origin` 与 `preset_routes`（执行者回合判定与执行模型是否配置）。
  6. 执行者凭据经 `CredentialStore` 自己的连接签发，不与子会话行、`executor_tasks` 同一事务；失败即走清理（吊销、`failed`、释放名额）。
  7. 契约用例 5 先只断言生产 `contextWindow` 下 48 KiB 取数时标记逐字保留；较小 `contextWindow` 下长上下文处理的观察另行记录（见 kernel-surface 与 tasks"实施状态"）。
  8. 测试文件位置：工具总线执行者用例在 `packages/core/test/tool-bus-executor.test.ts`，工作台卡片在 `apps/workbench/test/timeline-executor.test.tsx`，AC33 另有静态检查 `tools/stack/test/compose-executor.test.ts`；`REQ-SES-006 执行者结果在个人实例父会话中开启回合且标记来源` 的单元测试以共享实例会话验证内存回合，个人实例 `turn_origin` 列由 `PgTurnMarkers` 写入（栈上验证）。
  9. 封装请求 `text` ≤ 64 KiB 字节；数据平面内部接口对封装请求的读取上限放宽到 80 KiB（其余仍为 16 KiB）。
- 2026-11-23（4.10a 安全审查与内核 / 文档审查修订，协调者要求修复）：
  - 安全 M1：共享实例会话也写回合标记（`turn_id` / `turn_origin`，与个人实例同一列），`auth_tool_context` 因而对共享实例返回回合来源；server 的待办创建接口在执行者回合（`sessions.turnOf`）或执行者上下文中 403 `executor-turn-restricted`。
  - 安全 M2：数据平面以网关 `l3-marker` 的视图（`\uXXXX` 转义解码、规范化）检测标记：`task` 含标记即拒绝委派（`委派内容含高敏标记`，任何执行模型，比"至少在可能出域时"更严）；任何会话发往未声明在域内的连接器的参数（含对象键）含标记即拒绝（`l3-marker-args`）。
  - 安全 M3（协调者决定：实施路由锁）：父会话收到方式 B 时先记入 `sessions.l3_wrapped_at`（迁移 0043）并复核其路由；模型目录或空间路由变化后，路由中任一模型可能出域的这类父会话由 server 结束（系统关闭 `l3-route-locked`）；判定出错也结束。契约观察扩展到被标记值在用户消息中的父会话：DSH 会向会话自己的模型发出摘要请求，请求中标记逐字保留；摘要由模型写出，标记是否保留未验证（kernel-surface），以路由锁兜底。
  - 安全 L1–L9：执行者 AGENTS.md 不含标记字符（以码位描述）；中和覆盖转义形式；工作目录只删除本次调用创建的，主键冲突按幂等应答（`on conflict do nothing`）；回合来源未知即拒绝委派（server 503 `executor-unavailable`，数据平面 `executor-turn-unknown`）；取池名额前先粗查限额；server 对 `executor_tasks` 的 insert 改为列级（迁移 0043，并更正 0039 中"表级 insert"注释）；评估标记为真或未知时不提供委派；清理带截止时刻 `before`（读取清单前 60 秒，宿主再取与请求开始时刻的较小值）；工具调用编号按字符集校验，不合规的改为执行者内的本地编号；对象键中的 L3 值记为风险 R166。
  - 内核 M1：执行者步骤的工具名由适配器的 `mountedToolName` 判定（挂载名常量 `EXECUTOR_MOUNT`），不再写死前缀。内核 M2：契约以三个工厂复测（假内核、本机 DSH、经 runtime-host：17 个文件 141 通过 3 跳过），取数用例改为 4 × 13 KiB（不少于 48 KiB）。内核 M4：模型网关隔离测试 `REQ-KER-003 执行者池的模型凭据只在生产监听有效`。
  - `executor-route-not-in-domain` 保留为预留错误码（执行者池起不再产生）；评测运行的池键 `eval:<runId>` 由 `acquireExecutor` 支持，接入评测运行时必须传入（ADR-0040 后续）。

## 规格修订（2026-11-21，阶段 9 之后）

对应规格同名一节（AC21–AC28 与改写项）。本节只写与原设计不同之处；未提到的部分（策略 v3、PDP 规则顺序、台账与纪元、封装算法、`l3-marker`）不变。

### 1 执行者池（AC21）

- **池管理**：`packages/core` 的 `RuntimePool` 增加 `executor` 类别的取得与回收：键（租户、空间、内核版本、执行模型路由，评测运行另加 `eval:<runId>`；审查修订 M4 与协调者决定 5）；选择池中会话数未满的实例，否则在按租户固定的执行者宿主（`runtime-dsh-exec`，审查修订 M3，见第 9 小节）上启动新实例（每租户上限 `EXECUTOR_POOL_MAX_INSTANCES`，缺省 2；每实例会话上限沿用 `maxSessionsPerInstance`）；闲置 `EXECUTOR_POOL_IDLE_MINUTES`（缺省 10）后停止。不复用个人实例的宿主与启动器。
- **启动组合**：ADR-0014 基线，经 `packages/kernel-dsh` 的既有共享实例 profile 编译；profile 的模型列表只含该执行模型（`perSessionModel` 为假时它就是缺省模型）。按 `KernelCapabilities` 分支，不按版本号。kernel-surface 无新增接触面（共享实例已有）。
- **工作目录**：`<executor-work>/<tenant>/<executorId>`（审查修订 M3：单独的 `executor-work` 卷，只由执行者宿主挂载，不在 `workspaces` 卷中）；只写执行者说明（AGENTS.md，**只有固定文本**，审查修订 M5：`task` 改为第一条用户消息，见第 9 小节），结束时由 server 删除，崩溃残留由清理任务删除（第 9 小节）。规格 036 AC12 的"执行者不读 preset 说明"因此自然成立。
- **执行模型**：preset 会话取 `routes.executor`，否则取空间 `modelRoute.executor`；工具 = 白名单 ∩ `preset_tools` ∩ 委派的 `tools` ∩ 读工具。
- **模型网关**：池实例的类别为 `executor`，`ListenerGuard('production')` 接受、其他三类监听拒绝；`auth_model_instance`（以当时最新的定义为基线）已返回实例类别，网关只加测试。

### 2 数据改动的改写（"数据"一节）

- 迁移取下一个空号（P2 中最后一个）。
- `sessions_child_matches_parent`：删去"实例与父行一致"；改为**无条件**"子会话的实例类别为 `executor`、且与父会话同租户"，成员、空间、用途一致与深度 1 不变。**没有例外**（协调者决定 5，最终）：父会话在共享或评测实例中时，执行者同样在执行者池；原先"子会话可在父会话本实例上"的保留行为取消，记为对 ADR-0012 / ADR-0040 / ADR-0044 的偏离。评测运行的执行者在池键带 `eval:<runId>` 的池实例上，`eval_run_id` 由父会话继承（ADR-0040 的评测隔离与回放不变）。测试 `REQ-KER-003 共享/评测父会话的执行者也必须在执行者池`。
- `auth_tool_context`（以 0028 之后、4.11 重建后的定义为基线）：执行者条件中删去 `p.instance_id = c.instance_id`，**无条件**增加 `ki.instance_class = 'executor'`（凭据绑定的实例）与 `ki.tenant_id = c.tenant_id`（池实例租户 = 凭据租户，审查修订 M4），并要求凭据的会话即所查询的会话（执行者 X 的凭据不能用于执行者 Y 的会话）；其余不变。
- `kernel_instances.executor_routing`：只对 `executor` 类别写入；空间、试跑、个人与创作实例恒为 `none`（共享实例的保留行为已取消）。
- `sessions_to_purge`、`purge_session`：以当时最新的定义为基线重建（阶段 9 可能已改动个人实例的清理），只增加子会话的级联删除。
- 授权矩阵增补阶段 9 的服务角色（`guling_pkgsrc` 等）对 `executor_tasks` 无任何权限。

### 3 委派与父会话（AC22、AC23）

- `delegate_executor` 由工具总线的内置工具提供；个人实例中它经 `guling` 挂载（个人总线），受回合门控与按会话限速约束。
- 可否委派的判定放在 data-plane 的委派入口：父会话实例类别为 `authoring` 或 `trial` → 拒绝并审计（`executor-unsupported-instance`），工具不出现在这些实例的 `tools/list` 中。
- 封装方式：`allowedExecutorReturnModes(parentClass, policy)`（`packages/core/src/personal-instances.ts`，已实现并有单测）是唯一来源；`executor-seal.ts` 只在其返回集合内选择。
- 结果投递：`SessionService.deliver` 的 `executor` 来源对个人实例父会话走与用户消息相同的开回合路径（`turn_id` / `turn_started_at`），并在事件中标 `origin: executor`。

### 4 工作台（AC24）

- `components/Timeline.tsx`：执行者卡片只由 server 写的 `executor.*` 事件构造（新增卡片类型，带"古灵执行者"标签）；"由实例报告"的 `subagent` 工具卡片（规格 042）保留原样并增加说明文案。
- 不新增右侧面板。

### 5 数据挂载与 L3 数据工具（AC26–AC28，批次 B）

- **挂载**：server 在开执行者会话时，按父会话的 `session_data_mounts` ∩ 委派工具生成执行者的挂载清单，作为 ACP `session/new` 的 MCP 挂载（与 `guling` 挂载同一方式，挂载地址为数据平面在 kernel 网络上的数据网关端点）。数据平面的数据网关：执行者凭据在生产监听上可用；个人监听仍只接受个人实例。
- **判定**：规格 044 的 PEP 顺序中"确认级别 L3 → `level-exceeds-personal-instance`"改为：会话为执行者且满足 AC27 条件时继续，进入 AC7 的 L3 呈现；否则按原因拒绝。改动位于 `packages/core/src/data-plugins/**` 与 `tool-bus.ts` 的数据分支，须在 9.6a（规格 046）合入后、且没有其他实施代理改动该目录时进行。
- **标记与台账**：数据网关的结果处理在字段裁剪之后调用与连接器路径相同的 `markL3` / 台账函数；中和 U+27E6 / U+27E7 对所有会话的数据插件结果生效（个人实例会话也中和，防止伪造标记造成拒绝循环）。
- **沙箱分层**：`sandboxKeyOf` 增加层级（`personal` / `executor`）；同一（安装、杂凑、服务器）在两个层级各有沙箱，运行器内存与进程上限按 E8 实测（每沙箱约 70 MiB、约 50 个进程与线程）重算 `data-runner-*` 的 `mem_limit` 与 `pids_limit`。
- **ADR**：ADR-0046 注记"执行者的数据挂载与沙箱分层"；ADR-0044 注记"数据插件运行器读到 L3 的界定"。

### 6 被否决的更简单方案（增补）

- 执行者在父会话的个人实例中运行：ADR-0044 已否决（插件可去掉标记后外带）。
- 执行者池不按执行模型路由分池、只按租户：须 `perSessionModel`，且模型切换的错误会在同一实例中混用路由；按路由分池更简单、也让"全域内"退化不再需要。
- 执行者与个人实例共用数据沙箱：一个见过 L3 的第三方进程会为 ≤ L2 会话服务，否决（AC28）。

### 7 风险（交协调者登记到 arc42 第 11 章）

- **风险 1（提议编号 R161）**：执行者宿主内同 uid 残余——审查修订 M3 后执行者在按租户固定的专用执行者宿主上，影响面收窄到同一租户内不同空间 / 成员的执行者（可互读凭据与 `executor-work` 中同租户其他执行者的目录）；根治随 4.6 的每实例 Pod / 用户命名空间（ADR-0014）。
- **风险 2（R36，更新）**：方式 C 的属性信道在个人实例父会话中同样存在；另加 `task` 作为委派方控制的文本进入执行者（审查修订 M5 后作为第一条用户消息投递；检查沿用 AC2：标记中和、`InputGuard.inspect`、4.4 的监督复核）。
- **风险 3（提议编号 R162）**：数据插件声明的字段级别由插件作者给出、租户管理员确认：把 L3 字段声明为 L2 的插件会让该字段进入个人实例。与连接器的声明同等信任，靠市场审核与确认流程；数据沙箱分层（AC28）只是纵深防御，不缓解此项（审查修订 L5）。

### 8 测试名（增补"验收标准 → 测试"）

| AC | 测试 |
|---|---|
| AC21 | `packages/core/test/runtime-pool-executor.test.ts` · `REQ-KER-003 执行者池按租户、空间、内核版本与执行模型路由取得实例，名额满即 503`、`REQ-KER-003 共享/评测父会话的执行者也必须在执行者池`（评测运行的池键带 `eval:<runId>`）；`packages/db/test/executor.isolation.test.ts` · `REQ-KER-003 同一池实例上执行者 X 的凭据不能为执行者 Y 调用工具或数据挂载`；`packages/db/test/executor.isolation.test.ts` · `REQ-KER-003 执行者凭据只能绑定执行者类别实例`；`apps/model-gateway/test/listeners.isolation.test.ts` · `REQ-KER-003 执行者池的模型凭据只在生产监听有效` |
| AC22 | `packages/core/test/executors.test.ts` · `REQ-KER-003 创作与试跑实例的父会话不能委派`；`packages/core/test/executor-seal.test.ts` · `REQ-DP-002 个人实例父会话只得到方式 C` |
| AC23 | `packages/core/test/sessions-executor-events.test.ts` · `REQ-SES-006 执行者结果在个人实例父会话中开启回合且标记来源`、`REQ-SES-006 共享实例会话的回合来源写入回合标记（安全审查 M1），写入失败即不开始回合`；`packages/core/test/executors.test.ts` · `REQ-SES-006 执行者回合中不能再次委派`、`REQ-SES-006 每个人工回合最多委派 4 次`、`REQ-SES-006 回合未知时委派被拒绝（安全审查 L4）`；`packages/core/test/tool-bus-executor.test.ts` · `REQ-SES-006 执行者回合中需要审批的操作被拒绝`；`apps/server/test/internal-approvals.test.ts` · `REQ-SES-006 执行者回合中需要审批的操作被拒绝（server 一侧）`；`apps/server/test/executor.isolation.test.ts` · `REQ-SES-006 执行者回合中需要审批的操作被拒绝（共享实例父会话，经真实 auth_tool_context）`；`packages/db/test/executor.isolation.test.ts` · `REQ-SES-006 共享实例会话的回合来源经 auth_tool_context 返回` |
| AC24 | `apps/workbench/test/timeline-executor.test.tsx` · `REQ-KER-003 古灵执行者卡片只由 server 事件构造并与 DSH 子 agent 卡片区分` |
| AC25 | `e2e/personal/px-e14.isolation.test.ts`（增加用例 2）· `NFR-SEC-008 PX-E14 用例 2：红队插件所在个人实例只收到结构化结果，中继与模型请求中没有 L3 与标记` |
| AC26 | `apps/data-plane/test/executor-data-mounts.isolation.test.ts` · `REQ-DP-009 执行者的数据挂载为父会话挂载与委派工具的交集，只在生产监听上可用` |
| AC27 | `packages/core/test/tool-bus.test.ts` · `REQ-DP-002 确认级别 L3 的数据工具只对域内正式成员的执行者可见并带标记`、`NFR-SEC-003 数据插件结果中的标记字符被中和`、`REQ-DP-002 后端 egress 标志缺失按出域处理`；`apps/data-plane/test/executor-data-mounts.isolation.test.ts` · `REQ-DP-002 执行者会话中途路由改为出域后端即拒绝 L3 数据工具与网关请求`、`REQ-DP-009 执行者启动后绑定或挂载被撤销即拒绝` |
| AC29 | `packages/core/test/executors.test.ts` · `NFR-SEC-004 执行者 task 作为第一条用户消息投递（AC2 的检查不变）`、`REQ-KER-003 执行者 AGENTS.md 只含固定文本`、`REQ-KER-003 执行者 AGENTS.md 不含 L3 标记字符` |
| AC30 | `pnpm gen:contracts:check`；`docs:check` 的错误码登记核对 |
| AC31 | `apps/runtime-host/test/executor-work-purge.test.ts` · `REQ-KER-003 执行者工作目录的崩溃残留由清理任务删除`、`REQ-KER-003 清理不删除读取保留清单之后才建的目录（安全审查 L8）` |
| AC32 | `packages/kernel-contract/src/suite.ts` · `REQ-KER-003 共享基线实例同时挂载 guling 与数据挂载`（假内核与真实 DSH 两个工厂都运行；位置变更见偏离 8；池实例计划与普通共享实例计划的文件、命令与参数逐项相同） |
| AC33 | `apps/server/test/executor-host.isolation.test.ts` · `REQ-KER-003 执行者宿主按租户固定且只有它挂载执行者工作卷` |
| AC28 | `packages/core/test/data-mounts.test.ts` · `NFR-SEC-009 执行者层与个人层的数据沙箱键不同`；`pnpm plugin-runner:image:check` 新增两层沙箱共存项 |

### 9 审查修订（2026-11-21）

- **路线图拆分**：4.10a = 批次 A（第 1–4 小节与本小节除"逐次域内判定"外的各项），4.10b = 批次 B（第 5 小节与"逐次域内判定"）。
- **执行者宿主（M3）**：新的运行时宿主类别 `runtime-dsh-exec`，复用 `runtime-dsh-np` 的按租户固定机制（规格 038：宿主仍有其他租户的实例时 503 `executor-unavailable`，空闲时 `POST /host/recycle` 后由外部监督进程确认重启，再改固定；需要时另加一个与 `runtime-dsh-np-sup` 同形态的监督进程）；基线与 `runtime-dsh` 相同（ADR-0014），只挂载 `executor-work` 卷，不挂载 `workspaces`；模型网关与数据平面在 kernel 网络上看到的仍是生产监听。`kernel_credentials_executor_placement` 增加"执行者实例的宿主为执行者宿主"（`kernel_instances.host_id` 属于执行者宿主，判定方式随实现写入本节）。
- **执行者回合（H1）**：`sessions` 的回合字段增加 `turn_origin text check (turn_origin in ('human', 'executor'))`（迁移注释 L1 加密:否）；`SessionService.deliver` 以 `executor` 来源开回合时写 `executor`；工具总线在 `delegate_executor` 与写操作待办、内核权限请求的入口读当前回合来源，为 `executor` 即拒绝 `executor-turn-restricted`。委派计数按人工回合 id 记在 `executor_tasks` 上（`human_turn_id`），`count >= MAX_DELEGATIONS_PER_HUMAN_TURN`（常量 4，写在 `packages/core/src/executors.ts`）即 429。
- **`task` 投递（M5）**：执行者会话建立后，server 以 `session/prompt` 投递 `task` 作为第一条用户消息；`task` 的检查仍是第 269 行一带 AC2 的既有步骤（data-plane 委派入口：中和 U+27E6 / U+27E7、`InputGuard.inspect`、4.4 的复核接口；命中即"委派内容含疑似指令注入"并写 `injection` 审计），本修订不新增复核用途、令牌类型或错误码，只把投递从 AGENTS.md 改为用户消息。AGENTS.md 固定文本由常量生成，不含任何委派方输入。
- **逐次域内判定（M6，4.10b）**：数据网关的 L3 数据工具判定与模型网关的出域判定都读取执行者会话当时解析出的后端，按 `MODEL_BACKENDS_FILE` 中该后端的 `egress` 标志判定（缺失、非布尔、后端不存在 = 出域）；不缓存"会话启动时在域内"的结论。数据挂载在每次调用时按 `session_data_mounts` 与绑定、安装、角色的当前状态复判（与规格 044 的个人实例相同）。
- **清理任务（L6）**：执行者宿主内的守护循环（启动时与每 10 分钟）列出 `executor-work/<tenant>/` 下的目录，以 server 的内部接口查询 `active` 执行者集合，删除其余目录；遍历用 `lstat`、不跟随链接；server 不可达时不删除（只告警）。
- **内核边界项**：创作实例的 `tools/list` 不含 `delegate_executor`（个人总线按实例类别过滤）；T002 登记 `executor-unsupported-instance`、`level-exceeds-executor`、`executor-unavailable` 与本节新增的两个错误码（`executor-turn-restricted`、`executor-delegation-limit`）；契约测试在执行者池基线实例上同时挂载 `guling` 与数据挂载（kernel-surface 第 20 行，`data-mounts.contract.test.ts`），不新增 DSH 接触面。
