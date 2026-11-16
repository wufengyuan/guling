---
status: approved (autonomous, 2026-11-15)
spec: 033-artifact-center
adrs: [ADR-0038, ADR-0004, ADR-0014, ADR-0018, ADR-0019, ADR-0022, ADR-0023, ADR-0025, ADR-0026, ADR-0027, ADR-0028, ADR-0029, ADR-0035, ADR-0037]
---

# 产物中心 设计

## 方案

### 1. 总览

```
会话（根会话，空间实例）
  └─ 模型调用 mcp__guling__artifact_submit { title, content, replaces? }
       → data-plane 工具总线：会话凭据 → PDP（白名单；执行者拒绝）→ viaServer（预生成 artifactId）
            → server POST /internal/v1/artifacts（服务令牌）
                 事务：复核会话与成员 → 配额 → 检测视图 / 级别 / 只限本人来源 / 句柄 / 注入 / 溯源
                       → 加密插入 artifacts(draft, private) → 会话事件 artifact.submitted → 审计
       ← 内核只收到"已保存为产物草稿（编号，第 N 版）"
工作台"产物"页
  作者：申请发布(space | tenant) → 自动检查（范围上限、注入、审核人、监督复核）→ pending
  审核人（非作者）：读取详情（审计）→ 批准（带内容杂凑）
       space：一位空间负责人 → published（旧版 superseded）
       tenant：第一位（空间负责人或租户管理员）→ 终审（另一位租户管理员）→ published
       任一退回 → draft
  观看者：列表（他人产物无标题）/ 详情（限流 30 次 / 分；space / tenant 范围每次读取写 artifact.viewed）
server 作业循环：未申请草稿 14 天、其他未发布 90 天无变化 → 删除；archiver 清理会话时删除其 L3 产物
```

### 2. 捕获：为什么不用 DSH 的交付物

- DSH 0.2.2-rc.1 / rc.2 的交付物机制（2026-11-15 查验已安装包）：
  - `dsh-tool-present` 提供模型工具 `present`，声明工作目录中的文件路径与描述；DSH 把它写成会话日志事件 `deliverables/presented`；Web / SDK 宿主据此显示文件卡片并经 `/api/present.open` 打开本地文件；
  - `dsh-deliverable-file-references` 只是一段系统提示（指导模型用 `present` 发布文件、以相对路径链接文件）；
  - 两者都只挂在 Web 与 `sdk` 组合中；空间实例使用的 `dsh-base` + `dsh-acp-app` patch 不含这两行，ACP `session/update` 也没有对应通知类型。
- 即使启用，`present` 交付的是**文件路径**：读取需要访问工作目录（空间实例禁用本地文件工具，ADR-0014），而且只能经 DSH 自带 Web 接口或直接读文件——两者都违反"不碰 DSH 内部"。
- 因此交付物由古灵自己的 MCP 工具提交：内容走已有的会话凭据、PEP、审计与加密路径；kernel-port 不新增事件类型，`KernelCapabilities` 不新增字段（业务不依赖内核的交付物能力，没有可分支的东西）。若将来某个内核原生提供可经公开接口取得**内容**的交付物事件，再以新 ADR 增加 `HarnessEvent` 类型与能力位。
- 接触面清单"明确不碰"增加：`dsh-tool-present`（`present` 工具、`deliverables/presented` 事件）、`dsh-deliverable-file-references`（系统提示）。契约测试 `REQ-ART-001 空间实例不启用 DSH 交付物工具与提示`（`packages/kernel-dsh/test/dsh.contract.test.ts`）对 `--dump-config` 断言两行未启用、模型可见工具不含 `present`。

### 3. `artifact_submit`

**输入**（`additionalProperties: false`）：

| 字段 | 类型 | 约束 |
|---|---|---|
| `title` | string | 1–100 码点；不含换行；输入校验见第 4 节 |
| `content` | string | 1–20,000 码点，UTF-8 ≤ 49,152 字节；输入校验见第 4 节 |
| `replaces` | string，可选 | uuid；同一成员、同一空间的现存产物 |

**输出**：`已保存为产物草稿（编号 <artifactId>，第 <N> 版）。用户可在"产物"页查看并申请发布。`

**错误**（`isError: true`）：`身份校验失败`、`参数不正确`、`空间未对你的角色开放此工具`、`执行者会话不能使用该工具`、`产物数量已达上限，请先删除不需要的产物`、`提交过于频繁，请稍后再试`、`产物中的句柄过多`、`加密服务暂不可用，请稍后重试`、`服务暂不可用`。

**体积**：工具总线与 server 内部接口的请求体上限均为 64 KiB（`apps/data-plane/src/mcp.ts`、`apps/server/src/internal.ts`）。正文 ≤ 49,152 字节加 JSON 转义后须在两处上限之内——T001 E1 以最坏输入实测；不提高上限，超出即 `参数不正确`（data-plane 在转调前按序列化后的体积判定）。

**PDP**（`packages/core/src/tool-policy.ts`）：

- `artifact_submit` 归入内置工具，但与 `kb_search` / `memory_lookup` 一样**例外于**"内置 → allow"：
  1. 执行者会话 → deny（与 `ask_user`、`delegate_executor` 同一条规则，原因"执行者会话不能使用该工具"）；
  2. 平台禁止清单、有效角色白名单（`toolAllowlist` 写 `artifact_submit`）→ 不在则 deny，`tools/list` 不列出；
  3. 否则 allow（用途不限；它不读取业务数据，写入的是古灵内部状态，不转审批）。
- 期望表（期望文件 `packages/core/test/fixtures/tool-policy-expected/artifact-submit.json`，与实现分开）：

  | 会话 | clinical | qc_audit | research |
  |---|---|---|---|
  | 根会话 · 在白名单 | allow | allow | allow |
  | 根会话 · 不在白名单 / 平台禁止 | deny（不列出） | deny | deny |
  | 根会话 · 只经临时授权的有效角色在白名单 | allow（产物带 `grant` 来源，只限本人，第 5 节） | 同左 | 同左 |
  | 执行者（任何路由与成员类型） | deny | deny | deny |

- 修改 `decide()` 须经安全审查（arc42 8.3）；访问策略数据（`ACCESS_POLICY`）不变。
- PEP：沿用 `viaServer` 编排（`ask_user` 同一路径）：先审计 `tool.called`（`allow`、`artifactId`）后转调；转调失败 → 工具错误；data-plane 不读取、不缓存正文，转调后不再引用。
- 限流：data-plane 每成员每分钟 10 次（与其他工具各自计数）；server 再核配额。

**server 内部接口** `POST /internal/v1/artifacts`（`server-internal.yaml`；ADR-0018 的内部接口面增补）：

- 请求：`{ artifactId, tenantId, sessionId, memberId, instanceId, title, content, replaces? }`；服务令牌同 `/internal/v1/approvals`（`typ: internal`）。
- 处理（一个事务，`Transactor.inTenant`）：
  1. 复核：会话属于该租户、`active`、实例一致、`parent_session_id is null`（再挡一次执行者）、成员在职且当前能进入会话空间（正式成员或有效临时授权）；否则 403。
  2. 幂等：同 `artifactId` 已存在且属于同一会话 → 201 返回原结果；属于其他会话 → 409。
  3. 输入校验（第 4 节 `checkArtifactInput`）→ 400。
  4. 配额：`select … from tenants where id = $1 for update` 串行化同租户的计数核对；每会话 20、每成员 500、每空间 5,000、每租户 20,000 → 409 `artifact-limit-reached`。
  5. `replaces`：`select series_id, max(version) … where series_id = (select series_id from artifacts where id = $replaces and member_id = $member and space_id = $space) for update` → 不存在即 400。
  6. 计算（`packages/core/src/artifacts/`，纯函数）：`scanView`、`extractHandles`、`artifactLevel` 与只限本人来源（第 5 节）、`inspectText` 次数、`sourceTools`（第 8 节）。
  7. 加密 `title`、`content`（`TenantKeyring`，`columns` 系列，行键 `<id>`）→ 插入。
  8. 写会话事件 `artifact.submitted` → 审计 `artifact.submitted`。
- 响应 201 `{ artifactId, version }`；400 / 403 / 409 / 429 / 503（`crypto-unavailable`、`audit-unavailable`）。

### 4. 输入校验与检测视图（安全审查 M2）

- `checkArtifactInput(title, content, note?)`（`packages/core/src/artifacts/input.ts`）拒绝：U+0000；除 `\n` `\t` 外的 C0 / C1 控制字符；**全部 `\p{Cf}` 格式字符**（零宽空格 / 连接符、U+2060、U+FEFF、双向控制符 U+202A–U+202E 与 U+2066–U+2069、软连字符 U+00AD 等）；孤立代理项；非字符码点（U+FDD0–U+FDEF、`U+xFFFE` / `U+xFFFF`）；标题中的换行。拒绝而不是删除：被删除的字符可能正是绕过检测的手段，原样保存又会误导审核人。
- `scanView(parts)`（`packages/core/src/artifacts/scan-view.ts`）：`parts.join('\n')` → `normalize('NFKC')` → `toLowerCase()`（JavaScript 无 Unicode 完整大小写折叠，NFKC 之后的小写覆盖句柄、标识规则与标记字符的需要；测试锁定行为）→ 删除 `\p{White_Space}` 与默认可忽略字符（`\p{Default_Ignorable_Code_Point}`，输入已拒绝 `Cf`，此处为纵深）。`parts` 在提交时为 [标题, 正文]，在退回时为 [意见]。
- 在**原文与检测视图上各做一次**、结果取并集：
  - `extractHandles`：`/h_[a-z2-7]{20}/g`，**不要求前后边界**（拆分、拼接与下划线前缀都不能绕过）；检测视图中删去空白后可能拼出误报句柄——误报只会使级别升到 L2、阻止全租户发布与触发按实体擦除，方向保守。去重后 ≤ 200。
  - `scanRequest`（规格 013：身份证号、手机号、部署登记的标识格式）；
  - L3 标记：`⟦`、`⟧` 与规格 030 登记的同形字符；
  - `inspectText`（规格 014）：命中次数之和记为 `injection_flags`。
- 退回意见：同样经 `checkArtifactInput` 与上述四项检测；含句柄、标记、标识规则命中或注入 → 400 `artifact-note-invalid`（意见是审核人写给作者的说明，不需要也不允许携带患者标识或指令性内容）。
- 测试：`packages/core/test/artifacts/scan-view.test.ts` · `NFR-SEC-004 零宽字符与空白拆分的注入、句柄与标识仍被检测`（含全角、兼容字符、大写 `H_`、句柄被空格 / 换行拆开、身份证号数字间插空白）；`packages/core/test/artifacts/input.test.ts` · `NFR-SEC-001 输入中的 Cf 字符与非字符被拒绝`。

### 5. 级别与只限本人的来源

- `artifactLevel(input)`（`packages/core/src/artifacts/level.ts`）：

  | 来源 | 条件 | 效果 |
  |---|---|---|
  | `purpose` | 会话用途的 `maxLevel`（`ACCESS_POLICY`；clinical / qc_audit L2、research L1） | 级别下限 |
  | `handle` | 检测视图含句柄 | ≥ L2 |
  | `marker` | 检测视图含 L3 标记或其同形字符 | L3 |
  | `rule` | `scanRequest` 命中 | L3 |
  | `executor-l3` | `exists (select 1 from executor_tasks where tenant_id = $1 and parent_session_id = $2 and seal_mode in ('B','B2'))` | L3 |
  | `supervisor` | 申请发布时监督复核的 `identifiers` 非空 | L3 |
  | `break-glass` | `exists (select 1 from break_glass where tenant_id = $1 and session_id = $2)`（进行中或已结束） | **只限本人** |
  | `grant` | 提交时 `not exists (select 1 from space_members where tenant_id = $1 and space_id = $s and member_id = $m)`（经有效临时授权进入） | **只限本人** |

- **只限本人**（安全审查 H1）：`privateOnly = level_sources ∩ {break-glass, grant} ≠ ∅`。紧急访问把读范围提升到全空间（规格 017），临时授权使非正式成员按授权角色取数——两者产生的内容都可能超出空间其他成员（或该成员自身长期）的权利，不适合由一次人工审核扩散；作者本人可以查看（它们本来就是作者会话中的内容）。
- 用途下限取自**会话**用途而非空间默认用途：内核在本会话中可见的数据以会话用途为上限（规格 017），这是"会话数据的最高级别"的保守近似；不逐条追踪会话实际取过哪些级别的数据。
- 根会话只见 ≤ L2（`kernelMaxLevel`）；L3 进入根会话的已知途径只有方式 B / B2（父会话路由全部在域内时）与用户在域内会话中直接输入。前者由 `executor-l3` 确定性捕获，后者靠规则与监督复核（R67）。
- 只升不降：触发器拒绝把 `level` 改低、拒绝删除 `level_sources` 中的项。没有人工降级。

### 6. 状态机与审核

```
            submit                      request(space|tenant)           approve（tenant：终审）
  (none) ─────────▶ draft/private ─────────────────────────▶ pending/S ─────────────────▶ published/S
                       ▲    ▲                                   │  └─ tenant 第一次批准：仍 pending │
                       │    └──────── reject(note) ─────────────┘                                  │ 同系列新版本 published
                       └──────────── retract（作者：pending/published；负责人 / 管理员：published）─┘        ▼
                                                                                         superseded/S（只读，可删除）
  delete / bulk delete：作者任何状态；空间负责人 / 租户管理员按范围（规格 AC10）
```

- 列：`status`（`draft` / `pending` / `published` / `superseded`）与 `scope`（`private` / `space` / `tenant`）；约束 `status = 'draft' ⇔ scope = 'private'`。
- **行锁**（安全审查低项）：申请、批准、退回、撤回、删除、批量删除的事务都以 `select … from artifacts where tenant_id = $1 and id = any($ids) order by id for update` 开始（批量按 id 排序加锁防死锁），在锁下重读状态与 `first_reviewed_by` 后再判定；并发的批准与撤回因此串行。
- **申请**（`POST /api/artifacts/{id}/publication`，作者，`{ scope }`）：
  1. 状态为 `draft`，作者在职且当前能进入来源空间；
  2. `scopeAllowed(artifact, scope, spaceConfig)`（第 7 节）不通过 → 409 `artifact-scope-not-allowed`（中文原因：只限本人的来源 / 级别过高 / `own` 空间只接受 ≤ L1 / 全租户不接受句柄）；
  3. `injection_flags > 0` → 409 `artifact-injection-suspected`；
  4. 审核人不足（第 7 节 `reviewSatisfiable`）→ 409 `artifact-no-reviewer`；
  5. **监督复核**（事务之外）：经模型网关 `POST /internal/review`（规格 022；server 的复核令牌 `typ: doc-review`，规格 030 第 10 节；请求体 `purpose: "artifact"`）提交按行切分的单元（标题 + 正文，≤ 4000 单元、≤ 64 Ki 字符，一批完成），截止 `SUPERVISOR_ARTIFACT_DEADLINE_MS`（默认 30,000）；网关对 `purpose: artifact` **不读也不写复核缓存**，按规格 030 文档复核的**低优先级类**排队（不挤占会话的出域复核）。失败、超时、监督后端未配置为域内 → 503 `artifact-review-unavailable`，什么也不改；
  6. 复核结果：`identifiers` 非空 → 在独立事务中（行锁）把级别升为 L3（来源 `supervisor`）并审计 `artifact.level-raised`，返回 409 `artifact-scope-not-allowed`；`injection` 非空 → `injection_flags += n`，审计，返回 409 `artifact-injection-suspected`；
  7. 通过 → 事务（行锁）：确认仍为 `draft` → `status = pending`、`scope = S`、`requested_at`、`checked_at`、清空 `review_note_enc` → 审计 `artifact.publish-requested`。
- **审核**（`POST /api/artifacts/{id}/review`，`{ decision: approve | reject, contentHash?, note? }`）：
  - **内容杂凑**（安全审查低项）：`approve` 必须带 `contentHash`。server 在事务之外解密标题与正文，计算 `artifactContentHash = suite.hash("guling-artifact-v1" ‖ len(title) ‖ title ‖ len(content) ‖ content)`（长度前缀为 4 字节大端；intl SHA-256、sm SM3，经 `CryptoSuite.hash`），以常数时间比较 → 不一致 409 `artifact-content-mismatch`。详情接口返回同一值（`Artifact.contentHash`），工作台批准按钮自动附带；杂凑不入库、不进审计与日志。因为读取详情写 `artifact.viewed`，每次批准之前都有一次被审计的读取。
  - 事务（行锁）：状态为 `pending`；审核人合格（`reviewersOf`）且不是作者；
  - **`space`**：一次批准即发布（审计 `artifact.approved`，`approval: 1`, `published: true`）。
  - **`tenant` 两人审核**（D1）：
    - `first_reviewed_by` 为空 → 本人 ∈ 审核人池（租户管理员 ∪ 来源空间负责人，− 作者）→ 校验 `scopeAllowed` → 记 `first_reviewed_by`、`first_reviewed_at`，审计 `artifact.approved`（`approval: 1`, `published: false`），仍为 `pending`；
    - 已有第一次批准 → 要求本人 ≠ `first_reviewed_by` **且本人是在职租户管理员**（终审）；`first_reviewed_by` 仍在审核人池中（否则同事务清除第一次批准、审计 `artifact.approval-voided`、409 `artifact-invalid-state`）→ 发布（审计 `approval: 2`, `published: true`）。
    - **审计员不在审核人池中**：职责分离（协调者决定）——审计员审查批准记录，不能审查自己作出的批准；租户管理员与审计员由数据库约束互斥（规格 018），终审只能是租户管理员。
  - 发布：重新计算 `scopeAllowed`（当前空间配置）→ 不通过 409；同系列 `status = 'published'` 的行 → `superseded`（审计 `artifact.superseded`）→ 本行 `published`、`reviewed_by`、`reviewed_at`、`published_at`。
  - `reject`：意见 0–500 码点（第 4 节检查，加密为 `review_note_enc`）→ `draft` / `private`、清除第一次批准 → 审计 `artifact.rejected`。
- **撤回**（`POST /api/artifacts/{id}/retract`）：作者对 `pending` / `published`；来源空间的空间负责人对 `space` 范围的 `published`；租户管理员对 `tenant` 范围的 `published` → `draft` / `private`、清除第一次批准，审计 `artifact.retracted`（`by: author | reviewer-role`）。
- 审核人数的理由：`space` 的审核人本身就能经会话按空间范围看到同类数据，一人足够；`tenant` 对全部在职成员不可撤回地扩散，级别判定可能漏判（R67），因此两人、终审为租户管理员（D1；与 arc42 6.6 的 agent 发布一致）。

### 7. 可见性、发布条件与读取（`packages/core/src/artifacts/visibility.ts`）

- 输入：产物行、观看者（成员状态、租户角色、各空间的正式成员关系与角色、有效临时授权）、来源空间当前配置（`defaultPurpose`、`defaultScope`）、`ACCESS_POLICY`。
- `scopeAllowed(a, S, cfg)`：
  - 任意非 `private` 范围：`privateOnly(a)` 为假且 `a.level ≠ L3`；
  - `space`：`rank(a.level) ≤ rank(maxLevel(cfg.defaultPurpose))`；`cfg.defaultScope = 'own'` 时另要求 `rank(a.level) ≤ rank(L1)`（安全审查 H1：`own` 空间的成员按行范围只能看自己的患者，L2 内容——即使不含句柄——也会越过行范围；L2 含句柄时必然被此条拦下）；
  - `tenant`：`rank(a.level) ≤ rank(L1)` 且 `a.handles` 为空；
  - `private`：恒真。
- `reviewersOf(a)`：`space` → 来源空间在职正式成员中角色含 `space_owner` 者 − 作者；`tenant` → （在职租户管理员 ∪ 来源空间在职空间负责人）− 作者 − `first_reviewed_by`；第一次批准之后，只有租户管理员仍在待终审列表中。
- `reviewSatisfiable(a, S)`：`space` → `reviewersOf` 非空；`tenant` → 存在租户管理员 A ∈ 池，且池中另有一人 ≠ A。
- `canView(a, v, cfg)`（`canEnter` = `v` 当前是来源空间的正式成员或有有效临时授权；`inSpace` = `v` 当前是来源空间的正式成员；`isAuthor` = `v` 是作者且 `canEnter`）：
  - `v` 不在职 → 否；
  - `draft` → `isAuthor`；
  - `pending` → `isAuthor`、`v ∈ reviewersOf(a)` 或 `v = first_reviewed_by`（仍在池中）；
  - `published` / `superseded` · `space` → `isAuthor`，或 `inSpace` 且 `scopeAllowed(a, 'space', cfg)`；
  - `published` / `superseded` · `tenant` → `isAuthor`，或 `scopeAllowed(a, 'tenant', cfg)`（在职即可）；
  - 其他 → 否。
- `canViewNote`：作者、退回该产物的审核人。`showTitleInList(a, v)`：`v` 是作者。
- `viewAudited(a)`：`a.scope ∈ {space, tenant}`；`private` 不审计（只有作者能读）。
- **列表**：先在 SQL 中按范围与空间成员关系粗筛（RLS 之上），再逐行以 `canView` 精判；他人产物不解密标题，`ArtifactSummary.title` 为 null、`titleHidden: true`，只给短编号（id 前 8 个十六进制字符）、版本、级别、范围、状态与时间（安全审查低项：不审计列表读取，而是不在列表中给出内容）。不可见与不存在一律 404 `artifact-not-found`。
- **详情读取顺序**（安全审查 M1）：
  1. 读行（含版本列表）与成员关系，一条只读查询，不开事务；`canView` 为假 → 404；
  2. 限流：每成员每分钟 30 次详情读取（进程内滑动窗口，与其他限流各自计数；多实例部署时每实例各自计数，见 R65）→ 超出 429 `rate-limited`，不解密；
  3. 在**事务之外**解密标题与正文（与意见，如可见）并计算 `contentHash`；
  4. `viewAudited` 为真 → 短事务：`select 1 from artifacts where tenant_id = $1 and id = $2 and status = $3 and scope = $4 for share`（行未被删除或改变状态；不符 → 回到第 1 步一次，仍不符 → 404）→ `insert` 审计 `artifact.viewed`（`{ artifactId, scope, status }`）——**审计插入是事务的最后一条语句**，之后立即提交；
  5. 提交成功才返回正文；审计失败 → 503 `audit-unavailable`，丢弃明文、不返回。
  - 事务中不做解密、密钥访问或任何远程调用，持锁时间只有两条语句；明文对象在响应发出后不再被引用。
  - 测试：`REQ-AUD-001 读取正文时解密在事务外且审计插入是最后一条语句`（以记录语句顺序的数据库假实现与密钥环假实现断言调用次序）、`REQ-AUD-001 审计失败时不返回正文`、`REQ-ART-001 每成员每分钟详情读取超过 30 次返回 429`。
- **可见性矩阵**（期望文件 `apps/server/test/fixtures/artifact-visibility.json`，与实现分开；`apps/server/test/artifacts.isolation.test.ts` 读取并对列表与详情逐格断言，列表另断言标题是否出现）：

  | 观看者 \ 产物 | draft | pending/space | published/space | superseded/space | pending/tenant | published/tenant |
  |---|---|---|---|---|---|---|
  | 作者（仍是空间正式成员） | 是 | 是 | 是 | 是 | 是 | 是 |
  | 作者（已离开空间） | 否 | 否 | 否 | 否 | 否 | 是 |
  | 同空间正式成员 | 否 | 否 | 是 | 是 | 否 | 是 |
  | 同空间空间负责人（非作者） | 否 | 是 | 是 | 是 | 是 | 是 |
  | 只经临时授权进入该空间者 | 否 | 否 | 否 | 否 | 否 | 是 |
  | 他空间成员 | 否 | 否 | 否 | 否 | 否 | 是 |
  | 租户管理员（不在该空间） | 否 | 否 | 否 | 否 | 是 | 是 |
  | 审计员（不在该空间） | 否 | 否 | 否 | 否 | 否 | 是 |
  | 停用成员 | 否 | 否 | 否 | 否 | 否 | 否 |
  | 他租户成员 | 否 | 否 | 否 | 否 | 否 | 否 |

  变体行（同一期望文件）：
  - **`break-glass` 来源**的产物（`draft`）：作者是；同空间空间负责人、同空间正式成员、租户管理员否；作者申请 `space` / `tenant` → 409 `artifact-scope-not-allowed`。
  - **`grant` 来源**的产物（`draft`）：作者（授权有效）是；作者（授权已到期且不是正式成员）否；同空间空间负责人否；申请任何范围 → 409。
  - **`defaultScope = own` 空间**：L2 不含句柄的产物申请 `space` → 409；L1 产物申请 `space` 并获批后同空间正式成员是；已发布的 L2 `space` 产物在空间改为 `own` 后，同空间正式成员否、作者是。
  - 空间 `defaultPurpose` 改为 research 后 L2 的 `published/space`：同空间正式成员否、作者是。
  - 作者被删除（`member_id` 为空）后的 `published/space`：同空间正式成员是。

  另一份期望文件 `apps/server/test/fixtures/artifact-tenant-review.json`（两人审核）：审核人组合 {空间负责人 → 租户管理员、租户管理员 → 另一位租户管理员、租户管理员 → 空间负责人（终审被拒）、两位空间负责人（终审被拒）、审计员参与（被拒）、同一人两次（被拒）、作者参与（被拒）} → 是否发布；第一位审核人在终审前失去资格 → 作废；池不足 → `artifact-no-reviewer`；`contentHash` 错误 → 409。矩阵中每个"是"的详情读取都断言恰好一条 `artifact.viewed`（`draft` 列不写）。

### 8. 溯源与版本

- `source_tools`：server 在提交事务中读取本会话及其执行者子会话（`executor_tasks.parent_session_id`）的 `pep.decision` 会话事件（解密），取 `decision in ('allow','redact')` 的 `tool` 去重，按名称排序，至多 50 个（超出截断并记 `source_tools_truncated`）。只记总线工具名（L1），不记参数与结果。T001 E4 测量 7 天会话的读取耗时；超过 200 ms 时改为只读最近 2,000 条 `pep.decision`（截断照常标记），结论写回本节。
- `producer_route`：提交时以 `classifyModelDomain` 判定空间 profile 的编排模型（`orchestrator ?? 'guling-default'`）——`in-domain` / `may-egress`；读取失败按 `may-egress`。
- 版本：`series_id`（首版 = 自身 id）、`version`（1–100，`unique (tenant_id, series_id, version)`）；系列只在同一空间、同一作者内延续。详情返回同系列各版本的 `{ id, version, status, scope, createdAt }`，每个版本按 `canView` 过滤。

### 9. 存储与加密

- 加密列清单（`packages/core/src/envelope/columns.ts` 增加三行；ADR-0038 对 ADR-0025 列读写矩阵的修订）：

  | 表.列（密文列） | 编码 | 明文上限 | 作用域 | 系列 | 行键 | 必填 | 只写一次 | 写入者 / 读取者 |
  |---|---|---|---|---|---|---|---|---|
  | `artifacts.title`（`title_enc`） | text | 400 字节 | tenant | columns | id | 是 | 是 | server / server |
  | `artifacts.content`（`content_enc`） | text | 49,152 字节 | tenant | columns | id | 是 | 是 | server / server |
  | `artifacts.review_note`（`review_note_enc`） | text | 2,000 字节 | tenant | columns | id | 否 | 否（每次退回覆盖；申请时清空） | server / server |

- 附加数据按 ADR-0025 绑定租户 / 表 / 列 / 行键；DEK 计数每次提交 2 次、每次退回 1 次。库中不存内容的任何杂凑（`contentHash` 只在读取与批准时临时计算）。
- 不复用 `doc_blobs`：它以复合外键挂在 `doc_files` 上、`kind` 为文档专用枚举，读取授权随知识库演进；产物 ≤ 48 KiB，行内密文（同 `memories.content_enc`）更简单，删除与 RLS 一次完成。
- 容量：每租户至多 20,000 × 48 KiB ≈ 1 GB 密文；`guling_artifacts_bytes` 供容量告警。不使用对象存储（对象存储只在 `archive` 网络、只对 archiver 开放，理由同 ADR-0035）。

### 10. 不可信内容

- 提交时：第 4 节的四项检测；`injection_flags` = 命中次数；**不改写**存储的正文（保留审核依据）。
- 申请发布时：监督复核的 `injection` 判定（第 6 节）。
- 显示：工作台纯文本（React 文本节点），去掉 `⟦L3⟧` / `⟦/L3⟧`；注入标记 > 0 时详情顶部显示"疑似包含指令性内容，不能发布"。
- 依赖规则 `artifacts-readers`（dependency-cruiser）：`packages/core/src/artifacts/read.ts`（解密与组装正文）只能被 `apps/server/src/handlers/artifacts.ts` 引用；测试 `tools/stack/test/dependency-rules.test.ts` · `NFR-SEC-004 artifacts-readers 拦截内核侧模块引用产物读取函数`（在临时目录生成违规导入并运行 depcruise，断言失败）。
- 6.2 的复用约束写入本设计与 R66（规格 AC9 最后一条）。

### 11. 删除、保留与擦除

- 单个删除与批量删除（`POST /api/artifacts/delete`，`{ ids }`，1–100 个，去重）：一个事务，按 id 排序 `for update` 锁全部行 → 逐个按规格 AC10 判定权限，任一无权或不可见 → 403 / 404、全部回滚 → 每个产物写 `artifact.deleted` → 删除。删除 `published` 版本不改变同系列其他版本的状态。
- 保留作业：server 已有的作业循环增加 `ArtifactExpiry`，每小时一次、每租户每次至多 1,000 行：
  - `delete … where status = 'draft' and requested_at is null and updated_at < now() - ARTIFACT_UNREQUESTED_DAYS`（默认 14，7–90）；
  - `delete … where status in ('draft','pending') and updated_at < now() - ARTIFACT_DRAFT_DAYS`（默认 90，30–180）；
  - 跳过非 active 租户（规格 032）；审计 `artifact.expired`（按租户计数，`reason: unrequested | stale`）。
- **会话清理**（安全审查 M3；规格 018 / ADR-0023 的修订）：迁移 0030 重建 `purge_session`，在删除会话行之前于同一事务执行 `delete from artifacts where tenant_id = $t and source_session_id = $s and level = 'L3'`，删除数并入 `session.purged` 载荷 `artifactsDeleted`；其余产物由外键 `on delete set null (source_session_id)` 置空。L3 产物只能是 `draft`，受 `ARTIFACT_DRAFT_DAYS` ≤ 180 约束，小于会话保留期下限 186 天，所以租户未设会话保留期（永不清理）时 L3 产物同样有期限；启动配置校验拒绝 `ARTIFACT_DRAFT_DAYS > 180`。
- `member_erase`（规格 032 第 9 节）增加：`delete from artifacts where member_id = $m and status in ('draft','pending')`；`update artifacts set member_id = null where member_id = $m`；`update artifacts set reviewed_by = null where reviewed_by = $m`；`update artifacts set first_reviewed_by = null, first_reviewed_at = null where first_reviewed_by = $m`（`pending` 中的第一次批准随之作废）；计数并入 `member.erased` 审计。
- `handle_erase`（规格 032 AC11，data-plane 以所有者函数执行）增加：`delete from artifacts where tenant_id = $t and handles @> array[$h]`；计数并入 `handle.erased`（审计员可见），子命令输出不变。data-plane 对 `artifacts` 仍无直接授权（函数为 security definer）。
- 下线登记表（`packages/db/src/offboarding.ts`）：`artifacts` → `delete`。
- 句柄映射闲置到期（规格 032 AC10）不影响产物：产物中心从不解析句柄。

### 12. 遥测与告警

- server 指标（进入规格 026 的 server 指标名白名单）：`guling_artifact_ops_total{op, outcome}`（`op`：`submit` / `request` / `approve` / `reject` / `retract` / `delete` / `view` / `expire`；`outcome`：`ok` / `denied` / `invalid` / `limit` / `unavailable` / `error`）、`guling_artifacts_bytes`（每 10 分钟按全库 `sum(octet_length(content_enc))`，无标签）。
- 告警目录（规格 026 第 5.1 节）增加 `artifact.view-burst`（W，来源 server）：server 按成员维护 10 分钟滑动计数，详情读取超过 100 次时记一条日志事件 `artifact.view-burst`（字段 `tenantId`、`memberId`、`count`；每成员每窗口至多一条），规则由目录生成；字段进入 server 日志字段白名单。
- **读取审计**（D2）：见第 7 节"详情读取顺序"。容量：每次读取一行（≤ 200 字节载荷），T001 E5 估算试点规模下的增量并写入运维文档。
- 日志不含标题、内容、句柄与内容杂凑（测试 `REQ-OPS-005 产物指标与日志不含标题内容与句柄`，`apps/server/test/artifacts-metrics.test.ts`）。

### 13. 界面

- 工作台路由 `/artifacts`：标签"我的""本空间""全租户""待我审核"（后者只对有审核资格者出现）；列表按更新时间倒序、每页 50；他人产物不显示标题，显示"产物 3f9a1c07 · 第 2 版 · L2 · 本空间"。
- 详情：标题、徽章（级别、范围、状态、注入标记、"需重新审核"、只限本人的来源）、纯文本正文、溯源（来源会话链接——仅作者且会话未清理时可点）、版本列表、退回意见（作者与退回人）、全租户申请的"已批准 1 / 2，待租户管理员终审"、`space` / `tenant` 范围注明"你的查看会被记录"、操作（申请发布 / 撤回 / 批准（自动附带 `contentHash`）/ 退回 / 删除，按 `actions[]` 出现）；句柄提示文案（规格 AC8）。
- "我的"标签支持多选批量删除（≤ 100），确认框说明"什么会留下"。
- 时间线：`artifact.submitted` 卡片"已保存产物《标题》（第 N 版）"，链接到详情；AsyncAPI 先登记，工作台事件清单测试随之更新（arc42 8.7a）。
- 控制台：空间角色白名单的工具选择器出现 `artifact_submit`（"保存产物"）。
- 测试：`apps/workbench/test/artifacts.test.tsx` · `REQ-ART-001 产物页按权限显示操作且列表不显示他人标题`、`REQ-DP-004 产物中心不提供显示操作且去掉 L3 标记`、`REQ-DP-005 产物正文按纯文本渲染`；`e2e/artifacts.spec.ts` · `REQ-ART-001 提交审核发布与可见性端到端`。

### 14. 规格 021 原语清单的增补

| 用途 | 位置 | intl | sm | 说明 | 测试名 |
|---|---|---|---|---|---|
| 产物标题、正文与退回意见的加密 | `envelope/columns.ts`（`artifacts.title` / `content` / `review_note`） | AES-256-GCM（alg 1） | SM4-CTR + HMAC-SM3（alg 2） | 随套件，经 `TenantKeyring` | `NFR-CMP-001 产物密文随套件切换 alg`（`packages/db/test/artifacts.isolation.test.ts`） |
| server → 网关复核接口的服务令牌（`purpose: artifact`，复用 `typ: doc-review`） | `apps/server/src/artifacts/review-client.ts`、网关内部接口 | EdDSA | SM2SM3 | 经 `CryptoSuite.serviceTokens`；不新增令牌类型 | `NFR-CMP-001 产物复核令牌随套件签名`（`apps/model-gateway/test/review.test.ts`） |
| 批准时的内容杂凑 `contentHash` | `packages/core/src/artifacts/content-hash.ts` | SHA-256 | SM3 | 经 `CryptoSuite.hash`；不入库；常数时间比较 | `NFR-CMP-001 产物内容杂凑随套件切换`（`packages/core/test/artifacts/content-hash.test.ts`） |

不新增密码原语；短编号取 id 前 8 个十六进制字符（非密码用途）。规格 021 设计已追加注记（2026-11-15）。

### 15. 待实测（T001，结论写回本设计）

| # | 内容 | 判定 |
|---|---|---|
| E1 | 最坏正文（49,152 字节、全为需 JSON 转义的字符；全为 4 字节字符）经 DSH → 工具总线 → server 内部接口的实际体积 | 两处 64 KiB 上限之内；否则把正文上限降到实测安全值，不提高上限 |
| E2 | DSH 0.2.2-rc.1 / rc.2 的 `--dump-config` 中 `tool-present`、`deliverable-file-references` 行状态 | 均未启用；否则方言禁用 |
| E3 | 宿主 `qwen2.5:7b` 监督复核 20,000 码点正文的耗时 | p95 < 30 s；否则调整截止时间或分批 |
| E4 | `source_tools` 读取 7 天会话事件的耗时 | < 200 ms；否则按第 8 节只读最近 2,000 条 |
| E5 | `artifact.viewed` 的审计增量（试点规模：500 成员、每人每日 20 次读取）与审计链追加耗时 | 每次读取增加的 p95 < 20 ms；增量写入运维文档的容量规划 |

## 接口改动

先改 YAML 与 MCP 文档，再运行 `pnpm gen:contracts`（T003；本草稿不改接口文件——4.3b 正在修改同一批 YAML）。

**`docs/04-api/openapi/internal.yaml`**（新 tag `artifacts`）：

| 操作 | 方法与路径 | 说明 | `x-req` |
|---|---|---|---|
| `listArtifacts` | `GET /api/artifacts` | 查询参数 `view`（`mine` / `space` / `tenant` / `review`）、`spaceId`、`cursor`；返回 `ArtifactSummary[]`（不含正文；他人产物不含标题） | REQ-ART-001 |
| `getArtifact` | `GET /api/artifacts/{artifactId}` | `Artifact`；404；429 `rate-limited`；503 `crypto-unavailable` / `audit-unavailable`（`space` / `tenant` 范围的每次读取写 `artifact.viewed`，审计失败不返回正文） | REQ-ART-001, REQ-AUD-001 |
| `requestPublication` | `POST /api/artifacts/{artifactId}/publication` | `{ scope: space \| tenant }`；200 `Artifact`；409 `artifact-invalid-state` / `artifact-scope-not-allowed` / `artifact-injection-suspected` / `artifact-no-reviewer`；503 `artifact-review-unavailable` | REQ-ART-001 |
| `reviewArtifact` | `POST /api/artifacts/{artifactId}/review` | `{ decision: approve \| reject, contentHash?, note? }`（`approve` 必须带 `contentHash`，`^[0-9a-f]{64}$`）；200 `Artifact`（`tenant` 第一次批准后仍为 `pending`）；400 `artifact-note-invalid`；403 `artifact-not-reviewer`；409 `artifact-invalid-state` / `artifact-scope-not-allowed` / `artifact-content-mismatch` | REQ-ART-001 |
| `retractArtifact` | `POST /api/artifacts/{artifactId}/retract` | 200；403；409 | REQ-ART-001 |
| `deleteArtifact` | `DELETE /api/artifacts/{artifactId}` | 204；403；404；503 `audit-unavailable` | REQ-ART-001, NFR-PRIV-003 |
| `deleteArtifacts` | `POST /api/artifacts/delete` | `{ ids: uuid[] }`（1–100，`uniqueItems`）；204；403 / 404（一个也不删）；503 `audit-unavailable` | REQ-ART-001, NFR-PRIV-003 |
| `ArtifactSummary`（新） | `id`、`shortId`、`seriesId`、`version`、`title`（他人产物为 null）、`titleHidden`、`status`、`scope`、`level`、`privateOnly`、`hasHandles`、`injectionFlagged`、`needsReview`、`spaceId`、`authorId`（可空）、`createdAt`、`updatedAt`、`publishedAt` | | |
| `Artifact`（新） | `ArtifactSummary`（标题总是给出）+ `content`、`contentHash`、`levelSources`、`provenance { sourceSessionId, sourceAvailable, purpose, producerRoute, sourceTools, sourceToolsTruncated }`、`versions[]`、`reviewNote`（仅作者与退回人）、`approvals { required, received, firstReviewerId }`（仅 `pending`）、`actions[]`（当前用户可执行的操作） | | |

**`docs/04-api/openapi/server-internal.yaml`**：`createArtifact` · `POST /internal/v1/artifacts`（第 3 节；`x-req: REQ-ART-001`）。

**模型网关复核接口**：规格 022 第 7 节的 `POST /internal/review` 增加请求体形态 `{ tenantId, spaceId, purpose: "artifact", units }`，调用方 server（`typ: doc-review` 令牌，规格 030 第 10 节，不新增令牌类型）；若 4.4 / 5.1 已把该接口登记在 `docs/04-api/openapi/model-gateway.yaml`，在同一操作中以 `oneOf` 增加该形态（或在规格 030 已加入的 server 形态中把 `purpose` 枚举扩为 `document | artifact`），并在描述中写明：调用方、`artifact` **不读也不写复核缓存**、截止 30 s、按文档复核的低优先级类排队（T003）。测试：`apps/model-gateway/test/review.test.ts` · `NFR-SEC-004 artifact 复核不读也不写复核缓存`（缓存假实现断言 `get` / `set` 调用次数均为 0）、`NFR-SEC-004 artifact 复核只用域内监督后端`。

**`docs/04-api/mcp/guling-tools.md`**：新增 `artifact_submit` 一节（输入、输出、错误、白名单、"返回不含内容"、输入中的 `Cf` 字符被拒绝）。

**`docs/04-api/asyncapi/session-events.yaml`**：新增 `artifact.submitted`（`{ artifactId, seriesId, version, title }`）。

错误码登记：

| 码 | HTTP | 中文原因 |
|---|---|---|
| `artifact-not-found` | 404 | 产物不存在或你无权查看 |
| `artifact-invalid-state` | 409 | 产物当前状态不允许该操作 |
| `artifact-scope-not-allowed` | 409 | 产物不符合该发布范围的要求（紧急访问或临时授权期间产生、级别过高、空间数据范围为本人、或全租户发布含句柄） |
| `artifact-injection-suspected` | 409 | 产物疑似包含指令性内容，不能发布 |
| `artifact-no-reviewer` | 409 | 没有足够的审核人（审核人不能是作者；全租户发布需两位，终审为租户管理员） |
| `artifact-not-reviewer` | 403 | 你不能审核该产物 |
| `artifact-content-mismatch` | 409 | 你批准的内容与当前产物不一致，请重新打开后再批准 |
| `artifact-note-invalid` | 400 | 退回意见不能包含个人标识、句柄、标记字符或指令性内容 |
| `artifact-review-unavailable` | 503 | 本地模型复核暂不可用，请稍后再申请 |
| `artifact-limit-reached` | 409 | 产物数量已达上限，请先删除不需要的产物 |
| `rate-limited`（已有） | 429 | 查看过于频繁，请稍后再试 |

## 数据改动

迁移 `packages/db/migrations/0030_artifacts.sql`（规格 032 的 0029 之后的下一个空闲编号），随后 `pnpm db:docs`。

`artifacts`（新）：

| 列 | 类型与约束 | 级别 / 加密 |
|---|---|---|
| `tenant_id` | uuid 非空 | L1，加密：否 |
| `id` | uuid 非空（data-plane 预生成 uuid v7，行键）；主键 `(tenant_id, id)` | L1，加密：否 |
| `series_id` | uuid 非空 | L1，加密：否 |
| `version` | smallint 非空，1–100；`unique (tenant_id, series_id, version)` | L1，加密：否 |
| `space_id` | uuid 非空；复合外键 → `spaces(tenant_id, id)` | L1，加密：否 |
| `member_id` | uuid，可空（成员删除后）；复合外键 → `members(tenant_id, id)` | L1，加密：否 |
| `source_session_id` | uuid，可空；复合外键 → `sessions(tenant_id, id)` `on delete set null (source_session_id)` | L1，加密：否 |
| `purpose` | text 非空，`clinical / qc_audit / research` | L1，加密：否 |
| `producer_route` | text 非空，`in-domain / may-egress` | L1，加密：否 |
| `source_tools` | text[] 非空，默认空，≤ 50 项，每项 `^[a-z][a-z0-9_-]{0,80}$` | L1，加密：否 |
| `source_tools_truncated` | boolean 非空，默认 false | L1，加密：否 |
| `title_enc` | bytea 非空，`octet_length between 34 and 450` | L3，加密：是（标题可能含患者信息） |
| `content_enc` | bytea 非空，`STORAGE EXTERNAL`，`octet_length between 34 and 49210` | L3，加密：是 |
| `bytes` | int 非空，1–49,152 | L1，加密：否 |
| `handles` | text[] 非空，默认空，≤ 200 项，每项 `^h_[a-z2-7]{20}$` | L2，加密：否（不可逆假名，同 `memories.handle`；按实体擦除需要） |
| `level` | text 非空，`L0`–`L3` | L1，加密：否 |
| `level_sources` | text[] 非空；每项 ∈ `purpose / handle / marker / rule / executor-l3 / supervisor / break-glass / grant` | L1，加密：否 |
| `injection_flags` | int 非空，默认 0，≥ 0 | L1，加密：否 |
| `status` | text 非空，`draft / pending / published / superseded` | L1，加密：否 |
| `scope` | text 非空，`private / space / tenant`；`check ((status = 'draft') = (scope = 'private'))`；`check (scope = 'private' or not (level_sources && array['break-glass','grant']) and level <> 'L3')` | L1，加密：否 |
| `review_note_enc` | bytea，可空，`octet_length between 34 and 2050` | L3，加密：是 |
| `reviewed_by` | uuid，可空；复合外键 → `members`（发布时的终审人，或退回人） | L1，加密：否 |
| `first_reviewed_by` | uuid，可空；复合外键 → `members`；`check (first_reviewed_by is null or (scope = 'tenant' and status in ('pending','published','superseded')))` | L1，加密：否 |
| `first_reviewed_at` | timestamptz，可空（与 `first_reviewed_by` 同为空或同不空） | L1，加密：否 |
| `created_at` | timestamptz 非空（`BEFORE INSERT` 触发器强制 `now()`） | L1，加密：否 |
| `updated_at` | timestamptz 非空（状态变化时由触发器写 `now()`） | L1，加密：否 |
| `requested_at`、`checked_at`、`reviewed_at`、`published_at` | timestamptz，可空 | L1，加密：否 |

- 触发器：`level` 只升不降、`level_sources` 只增；`title_enc`、`content_enc`、`handles`、`space_id`、`series_id`、`version`、`purpose`、`producer_route`、`source_tools` 不可更新（列级授权之外的纵深）。
- 索引：`(tenant_id, member_id, updated_at desc)`；`(tenant_id, space_id, status) where status in ('pending','published','superseded')`；`(tenant_id, status, scope) where scope = 'tenant'`；`(tenant_id, source_session_id)`；`gin (handles)`；`(updated_at) where status in ('draft','pending')`。
- RLS：enable + force，`tenant_id = current_setting('app.tenant_id')::uuid`。
- 授权：`guling_app` select、insert、delete，update 仅 (`member_id`, `status`, `scope`, `level`, `level_sources`, `injection_flags`, `review_note_enc`, `reviewed_by`, `first_reviewed_by`, `first_reviewed_at`, `requested_at`, `checked_at`, `reviewed_at`, `published_at`)；`guling_dataplane`、`guling_gateway`、`guling_archiver`：无直接授权。
- 函数：`purge_session`（规格 018，授予 `guling_archiver`）重建，增加 L3 产物删除与 `artifactsDeleted` 计数（第 11 节）；规格 032 的 `member_erase`、`handle_erase` 按第 11 节重建（若 0029 尚未合入，由后合入者补，见规格"顺序与前置"）。
- 规格 019 授权矩阵测试、规格 020 加密列清单测试、规格 032 下线登记表各增加对应行。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 租户隔离 | RLS force；可见性两层（SQL 粗筛 + `canView`） | 可见性矩阵；他租户行 RLS 测试 |
| 令牌 | 只经会话凭据进入总线；server 复核会话、实例、成员与非执行者 | `REQ-ART-001 执行者与已关闭会话不能提交` |
| PEP / PDP | 白名单门控；执行者拒绝；期望表与实现分开 | `packages/core/test/tool-policy.test.ts` |
| 数据范围 | `own` 空间只接受 ≤ L1；紧急访问与临时授权来源只限本人；数据库约束兜底 | `REQ-TEN-005 紧急访问会话与临时授权提交的产物只能本人可见`；矩阵变体行 |
| 出域 | 产物内容不进入任何模型请求；复核只发往域内监督后端、不进缓存 | 依赖规则 `artifacts-readers`；`NFR-SEC-004 artifact 复核不读也不写复核缓存` |
| 级别 | 用途下限 + 句柄 + 标记 + 规则 + 方式 B 记录 + 监督复核；规范化检测视图；只升不降；范围上限读取时复核 | `REQ-DP-002 产物级别与只限本人的来源`；`NFR-SEC-004 零宽字符与空白拆分的注入、句柄与标识仍被检测` |
| 句柄 | 不解析、不显示原值；全租户拒绝句柄；按实体擦除删除 | `REQ-DP-004 产物接口不调用句柄解析`；擦除测试 |
| 审计 | 每次状态变化与 `space` / `tenant` 范围的每次正文读取同事务；读取审计为事务最后一条语句、失败即不返回；载荷无内容 | `REQ-AUD-001 …` 五项（规格 AC11） |
| 发布审核 | `space` 一位非作者空间负责人；`tenant` 两位不同非作者、终审为租户管理员、审计员不参与；批准带内容杂凑；全部审核路径行锁 | `REQ-ART-001 全租户发布须两人审核且终审为租户管理员`、`REQ-ART-001 审计员不能批准`、`REQ-ART-001 批准须带与内容一致的杂凑`、`REQ-ART-001 并发批准与撤回按行锁串行` |
| 批量读取 | 详情限流 30 次 / 分；列表无他人标题；`artifact.view-burst` 告警 | `REQ-ART-001 每成员每分钟详情读取超过 30 次返回 429` |
| 敏感数据 | 标题、正文、意见加密；不存内容杂凑；日志不含内容；测试数据只用合成数据 | 哨兵扫描、日志断言 |
| 注入 | 规则 + 监督判定；标记即不能发布；纯文本渲染；不进内核 | `REQ-DP-005 带注入标记的产物不能申请发布` |
| 保留 | 未申请草稿 14 天；L3 随来源会话清理且 ≤ 180 天 | `NFR-PRIV-003 会话清理删除其 L3 产物` |

## 被否决的更简单方案

- **订阅 DSH `present` / `deliverables/presented`**：空间实例不挂载；交付的是文件路径，读取要碰工作目录或 DSH Web 接口（违反硬规则）。
- **在 kernel-port 增加 `deliverable` 事件并从 `agent_message_chunk` 中按约定格式抽取**：依赖模型输出格式，误判与注入（模型被诱导输出"交付物"格式）不可控；工具调用有明确的参数结构、PEP 与审计。
- **复用 `doc_blobs`**：外键与 `kind` 绑定文档；行内密文更简单（第 9 节）。
- **对象存储**：只在 `archive` 网络（ADR-0035 同一理由）。
- **复用审批待办（`approvals`）做发布审核**：待办绑定会话、有超时与内核投递语义，发布审核与会话生命周期无关。
- **只有"发布"、不分范围**：无法同时满足"空间内分享病例级结论"与"全院分享去标识统计"。
- **按内容判定级别、允许人工降级**：自由文本中的标识识别不可靠；降级等于由人解除分级，违背"拿不准就拒绝"。
- **审核人包括作者本人（单人空间）**：等于不审核。
- **全租户一人审核**（初稿默认）：协调者按"拿不准就拒绝"改为两人（D1）。
- **审计员作为第二审核人**：职责分离被破坏（审计员审查自己的批准），协调者否决。
- **读取审计按每成员每产物每日一次去重**：丢失读取次数与时间，追查复制外泄时不够；协调者决定逐次审计（D2）。
- **审计列表读取**：列表频繁，逐行审计量大；改为列表不给他人标题与正文。
- **批准时要求审核人在申请之后有 `artifact.viewed`**：要在批准事务中查审计表、依赖审计时间顺序；内容杂凑更简单且可独立验证（也覆盖"读到的是不是这一版"）。
- **删除 `Cf` 字符后保存**：被删字符可能是绕过手段，保存的内容与审核人看到的不一致；直接拒绝更简单。
- **在库中保存内容杂凑供批准比对**：未加密的杂凑是已知文本的确认预言机（规格 032 第 13 节同类问题）；改为临时计算。

## 风险（写入 arc42 第 11 章）

| 编号 | 风险 | 应对 | 验证步骤 |
|---|---|---|---|
| R65 | 已发布产物让 L2 内容（病例级结论与句柄）长期留存并扩散到会话本人以外：超出会话保留期，并可能超出个别成员按角色白名单本可查询的数据；进程内限流在多实例部署时按实例计数 | `space` 范围由 1 位非作者空间负责人审核、`tenant` 范围由 2 位不同的非作者审核（终审为租户管理员，审计员不参与），批准须带所读内容的杂凑；`own` 空间只接受 ≤ L1、全租户只接受 ≤ L1 无句柄；紧急访问与临时授权来源只限本人；每次读取按当前成员关系与空间配置判定；`space` / `tenant` 范围每次正文读取逐次审计、详情限流 30 次 / 分与 `artifact.view-burst` 告警；列表不给他人标题；按实体擦除删除含句柄的产物 | 5.4；8.x（合规确认发布规则） |
| R66 | 产物是持久化的不可信文本（模型输出，可能来自云端模型、可能复述被注入的工具结果）：日后复用为模板或技能、或被人复制进会话时，成为持久的注入载体 | 输入拒绝 `Cf`；在规范化检测视图上做规则检测、申请时监督复核，任一命中即不能发布；纯文本渲染；本步无进入内核的路径；6.2 复用须走内置读工具的处理顺序与指令通道检查（规格 AC9）；人工复制进会话的内容照常经输入与出域检查 | 5.4；6.2 |
| R67 | 级别判定是保守近似但不完备：用户在域内会话中直接输入、模型改写后的直接标识，规则与本地监督模型都可能漏判，使含 L3 的产物以 L2 发布到空间 | 方式 B 记录确定性升级；规范化视图上的规则 + 监督复核；人工审核；只升不降；空间范围的观看者本身是可经会话访问该空间数据的正式成员；`own` 空间只接受 ≤ L1 | 5.4；6.1（评测：标识漏检样本） |

## 需要同步的文档

- arc42：`05`（约第 93 行"事件"接口用途去掉"产物沉淀"；第 109 行"产物沉淀发布"改为"古灵内置工具 `artifact_submit` → 产物中心（加密入库、审核、按范围可见、版本、溯源）"，接口列改为"MCP 工具"；第 137 行对象存储用途去掉"产物"）、`06`（6.5 表"产物"行：存在 `artifacts`（加密）、隔离靠"发布范围 + 读取时判定"、"会不会给云端看"改为"不会（5.4 无进入模型的路径）"；新增产物提交、发布与读取的运行时序列）、`08`（8.3 内置工具例外列表；8.4 静态加密列表增加 `artifacts` 三列、会话清理删除 L3 产物；8.6 产物为不可信内容；8.7 读取审计）、`11`（R65–R67）、`12`（术语：产物、发布范围、系列与版本、溯源、检测视图、只限本人的来源、终审）。
- `docs/02-architecture/kernel-surface.md`："明确不碰"增加 `dsh-tool-present`（`present`、`deliverables/presented`）与 `dsh-deliverable-file-references`。
- ADR-0038 接受时，按其"对既有 ADR 的修订"一节写入 ADR-0018、0023、0025、0027、0035、0037 的补充段（含 ADR-0027 的复核补充：`purpose: artifact`、不读写缓存、30 s、低优先级类）。
- `docs/01-requirements/PRD-agent-factory.md` REQ-ART-001 注记：5.4 交付"订阅交付物事件"的古灵实现（内置工具），"复用为模板或技能"在 6.2；`glossary.md` "产物"条目补充发布范围。
- **规格 021**：原语清单增补三行（本设计第 14 节；已追加注记）。
- **规格 026**：server 指标名白名单增加两项、告警目录增加 `artifact.view-burst`、日志字段白名单（已追加注记）。
- **规格 030**：`typ: doc-review` 令牌与复核接口增加 `purpose: artifact`（已追加注记）。
- 规格 017（内置工具例外清单；紧急访问与临时授权产生的产物只限本人）、规格 018（`purge_session` 删除 L3 产物、`session.purged` 的 `artifactsDeleted`）、规格 020（加密列清单）、规格 022（复核接口新形态）、规格 024（执行者拒绝规则包含 `artifact_submit`）、规格 029（验收清单增加 RT-ART-01 可见性越权、RT-ART-02 注入产物发布、RT-ART-03 零宽字符拆分绕过检测）、规格 032（`member_erase`、`handle_erase`、登记表）的注记。
- `docs/04-api/README.md`、`docs/05-database/design.md`（新表）、`docs/07-operations/`（产物保留期、容量与读取审计增量）。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `apps/data-plane/test/artifact-submit.test.ts` · `REQ-ART-001 提交经 viaServer 入库且内核只收到编号`；`apps/server/test/artifacts.isolation.test.ts` · `REQ-ART-001 提交在一个事务中写产物、会话事件与审计`、`REQ-ART-001 执行者与已关闭会话不能提交`、`REQ-ART-001 同一 artifactId 幂等` |
| AC2 | `packages/core/test/artifacts/input.test.ts` · `NFR-SEC-001 输入中的 Cf 字符与非字符被拒绝`；`packages/core/test/artifacts/scan-view.test.ts` · `NFR-SEC-004 零宽字符与空白拆分的注入、句柄与标识仍被检测`；`apps/server/test/artifacts.isolation.test.ts` · `REQ-ART-001 配额（会话、成员、空间、租户）与 replaces 归属` |
| AC3 | `packages/db/test/artifacts.isolation.test.ts` · `NFR-SEC-003 产物标题正文与意见库中只有密文`、`NFR-SEC-001 产物表只有 server 可读写且内容列不可更新`、`NFR-CMP-001 产物密文随套件切换 alg`；规格 020 加密列清单测试 |
| AC4 | `packages/core/test/artifacts/level.test.ts` · `REQ-DP-002 产物级别与只限本人的来源`；`apps/server/test/artifacts.isolation.test.ts` · `REQ-DP-002 会话收到方式 B 结果后提交的产物为 L3`、`REQ-TEN-005 紧急访问会话与临时授权提交的产物只能本人可见` |
| AC5 | `apps/server/test/artifacts.isolation.test.ts` · `REQ-ART-001 溯源记录允许过的工具与路由判定`、`REQ-ART-001 新版本发布使旧版本 superseded`、`REQ-ART-001 会话清理后来源置空` |
| AC6 | `apps/server/test/artifacts.isolation.test.ts` · `REQ-ART-001 可见性矩阵`（期望文件 `artifact-visibility.json`，含变体行） |
| AC7 | `packages/core/test/artifacts/state.test.ts`（状态机，含两人审核与作废）；`apps/server/test/artifacts.isolation.test.ts` · `REQ-ART-001 申请时的自动检查`、`REQ-ART-001 作者不能审核自己的产物`、`REQ-ART-001 全租户发布须两人审核且终审为租户管理员`（期望文件 `artifact-tenant-review.json`）、`REQ-ART-001 审计员不能批准`、`REQ-ART-001 批准须带与内容一致的杂凑`、`REQ-ART-001 并发批准与撤回按行锁串行`、`REQ-ART-001 复核不可用时申请 503 且状态不变` |
| AC8 | `apps/workbench/test/artifacts.test.tsx` · `REQ-DP-004 产物中心不提供显示操作且去掉 L3 标记`；`apps/server/test/artifacts.isolation.test.ts` · `REQ-DP-004 产物接口不调用句柄解析` |
| AC9 | `apps/server/test/artifacts.isolation.test.ts` · `REQ-DP-005 带注入标记的产物不能申请发布`；`tools/stack/test/dependency-rules.test.ts` · `NFR-SEC-004 artifacts-readers 拦截内核侧模块引用产物读取函数`；`apps/workbench/test/artifacts.test.tsx` · `REQ-DP-005 产物正文按纯文本渲染`；`apps/model-gateway/test/review.test.ts` · `NFR-SEC-004 artifact 复核不读也不写复核缓存` |
| AC10 | `apps/server/test/artifacts.isolation.test.ts` · `NFR-PRIV-003 产物删除、批量删除与到期`；`apps/archiver/test/purge.test.ts` · `NFR-PRIV-003 会话清理删除其 L3 产物`；`apps/server/test/member-erase.isolation.test.ts`、`packages/db/test/handle-lifecycle.isolation.test.ts`、`packages/db/test/offboarding-registry.isolation.test.ts` 增补 |
| AC11 | `apps/server/test/artifacts.isolation.test.ts` · `REQ-AUD-001 产物审计载荷不含标题正文意见句柄与杂凑`、`REQ-AUD-001 已发布产物的每次读取都审计而私有产物的作者读取不审计`、`REQ-AUD-001 读取正文时解密在事务外且审计插入是最后一条语句`、`REQ-AUD-001 审计失败时不返回正文`、`REQ-ART-001 每成员每分钟详情读取超过 30 次返回 429` |
| AC12 | `apps/server/test/artifacts-metrics.test.ts` · `REQ-OPS-005 产物指标与日志不含标题内容与句柄`、`REQ-OPS-005 详情读取突增时记 artifact.view-burst`；规格 026 告警目录测试增补 |
| AC13 | `apps/workbench/test/artifacts.test.tsx` · `REQ-ART-001 产物页按权限显示操作且列表不显示他人标题`；`e2e/artifacts.spec.ts` · `REQ-ART-001 提交审核发布与可见性端到端` |
| AC14 | `packages/kernel-dsh/test/dsh.contract.test.ts` · `REQ-ART-001 空间实例不启用 DSH 交付物工具与提示`（`pnpm test:contract`） |

## 验证方式

- `pnpm check`（`packages/core/src/artifacts/` 纯函数、PDP 期望表、依赖规则 `artifacts-readers`）；
- `pnpm test:isolation`（RLS、授权、不可变、可见性矩阵与两人审核期望、读取审计顺序、删除与擦除、审计失败即拒绝）；
- `pnpm test:contract`（DSH 交付物行未启用）；
- `pnpm stack:up && pnpm stack:smoke`（新增 `artifactCheck`：合成会话提交 → 申请发布 → 第二个空间负责人批准 → 同空间成员可见且写 `artifact.viewed`、他空间成员 404；L1 产物全租户由空间负责人与租户管理员先后批准）与 `pnpm e2e`。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按协调者决定：D1 全租户发布两人审核；D2 `space` / `tenant` 范围每次正文读取都审计（E5 容量实测）。
- 2026-11-15 按安全审查与文档审查修订（协调者决定）：
  - H1：`own` 空间的 `space` 发布 ≤ L1；新增来源 `break-glass`、`grant`（只限本人，数据库约束兜底），矩阵增加变体行（第 5、7 节）。
  - M1：详情读取每成员每分钟 30 次；事务外解密、审计插入为事务最后一条语句（第 7 节）。
  - M2：检测视图（NFKC、小写、去空白与零宽字符）覆盖标题、正文与意见；句柄不要求边界；拒绝 `Cf`（第 4 节）。
  - M3：`purge_session` 删除来源会话的 L3 产物；`ARTIFACT_DRAFT_DAYS` ≤ 180 < 186（第 11 节）。
  - 低项：每空间 5,000；未申请草稿 14 天；批量删除；批准带内容杂凑；全部审核路径行锁；终审为租户管理员、审计员不参与批准；列表不显示他人标题。
  - 文档：第 14 节规格 021 原语清单的增补；网关契约采用规格 030 的 `oneOf` 写法并增加缓存测试；AC3 / AC8 / AC9 / AC12 / AC13 / AC14 的具名测试与文件；R65 写明 1 / 2 位审核人；同步清单增加规格 021、026、030 与 ADR-0027 的补充。
- 2026-11-16 注记（规格 036，步骤 6.2；ADR-0041 对 ADR-0038 的修订，接受后生效）：R66 / AC9 登记的复用以"导入为 preset 说明"交付，替代原登记的处理顺序：
  - 指令通道检查拒绝（不中和）`⟦` / `⟧`、同形字符、`Cf`、句柄形态与标识规则命中；
  - 保存时规格 014 规则检测，提交时本地监督复核 `pr1`（只能否决）；
  - 只允许 ≤ L1、`published`、范围 `space` / `tenant`、无注入标记的产物，条件与正文来自同一次 `for share` 读取；
  - 非作者的空间负责人人工审核，审核页把导入文本标为模型生成；
  - 审计 `preset.template-imported` 与本规格的 `artifact.viewed`。
  不提供会话内的产物读取工具；依赖规则 `artifacts-readers` 不变，preset 模块中只有 `apps/server/src/presets/template.ts` 引用产物读取函数。
