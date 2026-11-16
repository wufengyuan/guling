---
status: approved (autonomous, 2026-11-16)
spec: 036-agent-factory-presets
adrs: [ADR-0041, ADR-0003, ADR-0004, ADR-0010, ADR-0012, ADR-0013, ADR-0014, ADR-0017, ADR-0018, ADR-0020, ADR-0022, ADR-0027, ADR-0029, ADR-0031, ADR-0036, ADR-0037, ADR-0038, ADR-0039, ADR-0040]
---

# Agent 工厂与草稿试跑 设计

## 方案

### 1. 总览

```
Agent 工厂（工作台，developer / space_owner）
  草稿（作者独享）── 保存：AC1 检查 ──┬─ 导入产物为说明模板（AC3）
                                      ├─ 试跑：POST /api/sessions { presetDraftId } → 试跑池实例（pool='trial'）
                                      ├─ 评测：POST /api/eval/runs { subject.preset: 'draft:<id>' } → 评测实例（pool='eval:<runId>'）
                                      └─ 提交：AC1 检查 + 网关 /internal/review（purpose: preset，pr1，只能否决）→ submitted
审核（非作者的 space_owner；单负责人空间为租户管理员）── 批准：行锁 + 复核 → preset_revisions（不可变）+ presets.current_revision_id
停用（space_owner / tenant_admin）── 可选结束使用中的会话

建会话（SessionService.create）
  解析 preset：default | 已发布名称 → 当前版本 | presetDraftId → 草稿快照（作者本人）
  ├─ 路由与能力检查（AC1 模型规则；perSessionModel；instructionBudgetBytes）
  ├─ WorkspaceService.prepare(..., presetLayer) → <aT>/<aS>/<aM>/p<aP>/AGENTS.md（内容寻址）+ 四级合计 ≤ 预算
  ├─ RuntimePool.acquire(tenant, kernelVersion, profile(空间路由 ∪ 活动 preset 路由 [∪ 草稿路由]), pool = '' | 'trial')
  ├─ driver.openSession({ workingDirectory, toolMounts, model? })        ← 只经 kernel-port
  └─ sessions 行快照：preset_kind / preset_revision_id | preset_draft_id / preset_hash / preset_tools / preset_routes
工具调用（data-plane）
  凭据 → 实例 / 会话一致性（eval_run_id；trial；试跑作者仍持有 preset.author）→ PDP（输入与函数都不变）→ 工具总线：工具 ∉ preset_tools 即拒绝（原因 preset）；tools/list 另按 preset_tools 过滤
  → 执行层：普通 | 评测登记表（规格 035）| 试跑登记表（写跳过、artifact_submit 拒绝、未登记即拒绝）
```

所有代码只依赖 `kernel-port`。kernel-dsh 的改动只有两处：删除 `compilePatches` 的预留 preset 层参数；由方言提供新能力 `instructionBudgetBytes` 的值，取自安全层 `agent-instructions.maxBytes`。不读 DSH_HOME，不解析会话文件，不新增 DSH 接触面：AGENTS.md 链（接触面 #10）与 ACP `session/new` 的 `cwd`、按会话模型（#5、#6）都已登记。

### 2. preset 模型（`packages/core/src/presets/model.ts`，纯函数）

```ts
interface PresetContent {
  title: string;                 // 1–40 码点
  description: string;           // 0–200 码点
  instructions: string;          // 0–8,192 UTF-8 字节
  tools: string[];               // 0–64，去重排序后参与杂凑
  routes: { orchestrator?: string; executor?: string };  // 目录虚拟名或 'guling-default'
}
// contentHash = SHA-256（CryptoSuite.hash，国密模式为 SM3）over 规范 JSON（键排序、tools 排序、NFC 不改写原文）
```

**校验**（`validatePreset(content, space, catalog)`，保存、提交、批准、建会话共用；返回问题列表，空列表才算通过）：

| 检查 | 规则 | 错误码 |
|---|---|---|
| 结构 | OpenAPI `additionalProperties: false`；长度与数量上限 | 400（Ajv） |
| 文本 | 对 `title`、`description`、`instructions` 执行 `checkInstructionText`（规格 032 AC2 的函数，原文 + 规格 033 检测视图）：`Cf` / 控制字符 / 非字符、`sensitiveFindings`、句柄形态、`⟦` / `⟧` 与同形字符、规格 014 规则 | `preset-content-invalid` |
| 工具 | `tools ⊆ ⋃ space.toolAllowlist[*]` | `preset-tools-not-allowed` |
| 模型 | 见下 | `preset-route-not-allowed`（保存 / 提交 / 批准）、`preset-route-unavailable`（建会话） |

**可选模型**（`eligibleRoutes(space, catalog)`，按角色判定，安全审查 H1 / M1）：

```
inDomain      = { m ∈ catalog | backendOf(m).egress === false }
orchestrator ∈ { space.modelRoute.orchestrator ?? 'guling-default' } ∪ inDomain
executor     ∈ space.modelRoute.executor === undefined
                 ? ∅                                              // 空间未启用委派：preset 不能设执行模型
                 : { space.modelRoute.executor } ∪ inDomain
```

- `egress` 取自规格 022 的后端登记（部署事实），经目录条目解析，不信任请求。
- 规则只防"弱化出域"，且按角色判定：preset 可以把任一角色从云端改为域内，但不能把空间的可能出域模型换到另一个角色，也不能换成空间未选过的云端模型。例如空间执行模型是云端、编排是域内时，preset 的编排不能选那个云端执行模型。
- **委派**：`space.modelRoute.executor` 未配置时 `routes.executor` 必须缺省。会话的执行模型 = `preset_routes.executor ?? space.modelRoute.executor`；空间未配置时仍为"未配置"，`delegate_executor` 照规格 024 不提供（409 `executor-not-configured`）。preset 永远不能启用空间未启用的委派。
- **检查点**：`validatePreset` 在保存、提交、批准时执行；`assertRoutesUsable(snapshot, space, catalog)` 在建会话、建试跑会话与发起评测时，以**当时**的空间配置与目录执行（会话行上的路由快照也要再判）。测试 `REQ-KER-003 空间未配置执行模型时 preset 不能启用委派` 与 `REQ-EGR-001 preset 模型按角色判定` 覆盖这五个入口。
- 执行者路由另受规格 024 AC6 约束：L3 上限按执行模型的出域属性判定，规则不变。

**禁止项**：结构上不存在（见规格 AC1 列表）。另有依赖规则 `presets-no-kernel-dsh`：`packages/core/src/presets/` 与 `apps/server/src/presets/` 不得引用 `@guling/kernel-dsh`、`packages/kernel-dsh/src/dialects/`、运行时启动器。

### 3. 存储

```
presets            (一个空间内的命名系列；只在首次发布时创建)
preset_revisions   (不可变的发布版本)
preset_drafts      (作者独享、可变)
sessions.preset_*  (会话快照；data-plane 只经 auth_tool_context 读到 kind 与 tools)
kernel_instances.trial
```

- **草稿不占名称**：新 preset 的名称只在批准时占用，因此空间内他人看不到任何草稿痕迹（包括名称冲突）。
- **会话快照**：工具与路由在建会话时写入会话行（更新触发器禁止修改）。data-plane 不需要 preset 表的任何授权；执行者子会话由 `create_executor_session` 复制父会话的 `preset_kind` 与 `preset_tools`。
- **数据级别**：preset 文本经 AC1 检查后为 L1，与 `instruction_texts` 相同，明文存储（理由：它会以明文渲染进 AGENTS.md 并发往模型；加密不改变可见范围，可见性由应用层与 RLS 保证）。

### 4. 内核映射

#### 4.1 说明层与工作目录

- **路径**：`<root>/<aT>/<aS>/<aM>/p<aP>`，其中 `aP = base32lower(CryptoSuite.hmac(K, 'preset:' + hex(preset_hash)))[0:26]`（规格 026 第 6.5 节的别名算法，段类型 `preset`）。`preset_hash` = 渲染后 AGENTS.md 字节的杂凑（`CryptoSuite.hash`），存于 `sessions.preset_hash`。同一渲染结果在同一成员目录下只有一份。
  - **密钥 K**：与规格 026 第 6.5 节为同一把密钥，位于 OpenBao `platform/server/workspace-alias`，在 server 已有策略 `platform/server/*` 之内。规格 026 尚未实施时，由本步按同一路径、同一播种方式播种（规格 019 本地播种；规格 025 `secrets:bootstrap` 增加该项，已有则跳过），因此规格 026 合入时直接复用，不换钥、不改路径。K 不可用即拒绝建会话（宪章 4）。
  - 规格 026 尚未实施时，`aT/aS/aM` 按当时的路径（UUID），`p<aP>` 段照常使用别名。
  - **与规格 026 的关系**：本步的恢复与清理只用本规格自有的列（会话的租户、空间、成员 + `preset_hash`）定位目录，不读 `workspace_alias`。规格 026 已实施时，`sessions.workspace_alias` 改为记录完整的会话工作目录别名（含 `p<aP>`），供网关的计量归属匹配（E4）。这需要修改该列的格式约束：由三段改为"三段或四段，第四段 `^p[a-z2-7]{26}$`"（迁移中重建该检查约束），网关的匹配函数同步（规格 026 注记）。
- **AGENTS.md 内容**（`renderPresetLayer`）：

  ```
  # 本会话所用 agent：<title>（<name> 第 <N> 版 | 草稿试跑）

  以下说明由本空间的 agent 作者编写<，经空间负责人审核发布>。平台、租户与空间的规则优先于以下说明。

  <instructions>
  ```

  - 标题与提示语是固定文本加经过检查的字段，只用于提示模型；它不是安全控制（R83）。
  - `instructions` 渲染时每行去掉行首 `#`（同规格 032 AC5），作者不能伪造固定标题或冒充平台层级的标题。
  - `instructions` 为空时，不写 preset 层：工作目录仍取成员目录，只做工具与模型收窄。
- **写入**：WorkspaceService 增加 `preparePresetLayer(tenant, space, member, layer)`，按目录名的内容寻址：
  - 目录已存在且 AGENTS.md 杂凑一致 → 复用；
  - 不存在 → 同目录临时文件 + `rename` 原子写入；
  - 存在但杂凑不同 → 告警 `preset.layer-mismatch` 并拒绝建会话（不应发生）。
- **恢复**（规格 009，ADR-0017 修订）：`resume` 前由（租户, 空间, 成员, `preset_hash`）算出目录，核对其中文件的杂凑等于 `sessions.preset_hash`。文件缺失时，只在来源（`preset_revision_id` 的版本，或 `preset_draft_id` 的草稿）重新渲染后仍得到该杂凑时重写；否则把会话置为中断，提示"preset 已变化，请新建会话"。
- **清理**：server 维护任务（每 10 分钟）列出各成员目录下的 `p*` 目录，删除同时满足以下条件的目录：
  - 不存在活动会话（`status in ('starting','active','interrupted')`）的（租户, 空间, 成员, `preset_hash`）对应它；
  - 目录修改时间早于 10 分钟（避免与正在建立的会话竞争：建会话在写目录之后才插入会话行）。
  成员级与以上的目录不受影响。

#### 4.2 预算

- kernel-port `KernelCapabilities` 新增可选字段：

  ```ts
  /** Total bytes of the AGENTS.md chain the kernel reads (all levels). Absent = unknown: instruction layers are refused. */
  instructionBudgetBytes: z.number().int().positive().optional(),
  ```

  - kernel-dsh 的方言提供该值，等于安全层 `agent-instructions.maxBytes`（当前 65,536），由同一常量导出，避免两处不一致（测试断言相等）；
  - 假内核声明一个可配置的值，供单测制造超预算。
- **检查**：`WorkspaceService` 渲染完四级后计算字节合计，合计 > `instructionBudgetBytes − PRESET_BUDGET_MARGIN_BYTES` 即 409 `preset-instructions-over-budget`，不截断。余量默认 4,096 字节（范围 1,024–16,384，启动校验），用于覆盖内核读入时可能附加的路径标注、分隔与编码差异；E1(c) 测出实际开销后写回此处。三级的上限不变（规格 032），所以只有带 preset 层的会话可能超预算。
- 规格 032 的三级静态保证（合计 < 65,536）不变；本检查对无 preset 层的会话也执行，作为额外防线。

#### 4.3 工具收窄

- `auth_tool_context` 增加返回值 `presetKind`（`published` / `draft` / null）、`presetTools text[] | null` 与 `instanceTrial boolean`。
- `CallState.toolAllowlist` 保持空间原白名单（PDP 输入不变）；另算只供 `tools/list` 使用的 `narrowed`：

  ```ts
  const narrowed = presetTools === null ? config.toolAllowlist
    : Object.fromEntries(Object.entries(config.toolAllowlist).map(([role, tools]) => [role, tools.filter((t) => presetTools.includes(t))]));
  ```

  - `narrowed` 只用于 `tools/list`：列表只含 PDP 不会直接拒绝、且在 `preset_tools` 中的工具。
  - **调用时 PDP 的输入不变**（空间原白名单），PDP 函数、策略表与 66 格期望表也都不变。
  - PDP 之后，工具总线（`ToolBus.call`，在 `decideFor` 返回之后、执行层之前）检查：判定为 `allow` / `redact` / `needs_approval`，而工具 ∉ `preset_tools` → 改为拒绝，原因代码 `preset`，文本"本 agent 未启用此工具"。`tool.decision` 会话事件与审计记录这个最终结论，并带 `pdpDecision`（PDP 原判定）。
  - 原因 `preset` 由工具总线产生，不是 PDP 的输出。规格 017 设计中"PDP 输出校验"只校验 PDP 的原因集合，不变；会话事件与审计的原因枚举增加 `preset`（规格 017 设计已加注记）。
- 执行者：父会话的 `preset_tools` 复制到子会话，再与委派 `tools`、读工具求交（规格 024 AC5 不变）。

#### 4.4 模型

- **profile**：`profileFor(tenant, space, extraRoutes = [])` 的模型列表 = 去重排序后的 `[空间编排 ?? 'guling-default', 空间执行?, …本空间 active preset 当前版本的路由, …extraRoutes]`，`defaultModel` 仍为空间编排模型。
  - 列表排序且去重，路由键对 preset 的发布顺序不敏感；
  - 发布或停用改变列表时，路由键变化：新会话进入新实例，旧实例按既有规则在其会话结束后回收（R86）。
- **根会话**：`preset.routes.orchestrator` 存在且不等于 `defaultModel` 时，`openSession({ ..., model })`。前提是 `caps.perSessionModel`，否则 409 `preset-route-unsupported`。
- **执行者**：`executor_tasks.model` 取 `preset_routes.executor ?? space.modelRoute.executor`；`executorModelRouting(caps)` 的三种形态不变（规格 024 AC1）。在 `shared` 形态下，preset 的执行路由只有等于父会话实例的默认模型时才能委派。
- **网关**：不改。请求的 `model` 仍须是目录中的虚拟名；出域判定与监督按请求执行。

#### 4.5 能力分支表

| 情况 | 依据 | 结果 |
|---|---|---|
| preset 编排模型 ≠ profile 默认模型 | `perSessionModel` | 真：`openSession({ model })`；假：409 `preset-route-unsupported`（`perSessionModel` 目前在 `REQUIRED_CAPABILITIES` 中，该分支今天不可达；规格 024 AC1 将其移出后生效，现以假内核单测覆盖） |
| preset 执行模型 | `executorModelRouting(caps)` | 同规格 024 AC1 |
| `instructions` 非空 | `instructionFiles`（必需）且 `instructionBudgetBytes` 存在 | 缺失：409 `preset-instructions-unsupported` |
| 会话级工作目录 | `perSessionWorkingDirectory`（必需） | — |
| 原地恢复时的 preset 文件 | `resume` + `stateDirs`（规格 009） | 4.1 的核对 |

#### 4.6 删除 patch 通路（kernel-dsh）

- `compilePatches(dialect, profile)`：去掉 `presetLayers` 参数，层固定为 provider → security，名称不变。
- kernel-dsh 测试：`REQ-KER-005 启动组合与 preset 无关`。分别为"空间路由"与"空间路由 ∪ 两个 preset 路由"的 profile 生成启动计划并 `--dump-config`（真实 DSH）：禁用行集合与 `agent-instructions` 配置完全相同，最后一个 patch 为安全层；只有 provider 层的模型列表不同。
- `kernel-boundary-reviewer` 审查：新能力字段、方言常量、compile 改动。

### 5. 试跑

- **实例池**：`RuntimePool.acquire(tenant, kernelVersion, profile, pool = 'trial')`（规格 035 的 `pool` 维度）。
  - `kernel_instances.trial = true` 记录归属；
  - 每租户同时 ≤ `TRIAL_MAX_INSTANCES`（默认 2，范围 1–8），已满时新试跑 503"试跑资源已满，请稍后再试"；
  - 每实例会话上限沿用池配置；
  - **空闲停止**（ADR-0017 修订）：试跑实例的活动会话数降为 0 后 `TRIAL_IDLE_MINUTES`（默认 5）内无新会话，则排空停止，状态目录随之删除；
  - 原地重启沿用规格 009（不像评测实例只试一次）：试跑会话是交互式的。
- **profile**：`profileFor(..., extraRoutes = draft.routes)`。试跑实例的模型列表可能多出草稿路由，不影响空间实例的路由键。
- **前置校验**（安全审查 M2，建试跑会话与以 `draft:<id>` 发起评测共用 `resolveDraftForUse(p, spaceId, draftId)`）：
  - 仓储查询 `where id = $draft and author_id = $me and space_id = $spaceId`；
  - `can(p, 'preset.author', { spaceId })` 为真（正式成员关系中的 `developer` / `space_owner`）；
  - 草稿状态为 `editing` 或 `submitted`，`validatePreset` 与 `assertRoutesUsable` 通过。
  前两项任一不符 → 与不存在相同的 404 `preset-not-found`。
- **作者失去角色**：
  - `TenancyService` 中改变成员空间角色、移出空间、停用成员的事务里，若该成员在该空间不再持有 `preset.author`，就把其在该空间的活动试跑会话（`preset_kind = 'draft' and eval_run_id is null`）列入待关闭，提交后关闭并吊销凭据（与规格 017 的"只关闭本事务吊销的会话"同一模式）；
  - 工具总线对试跑会话每次调用都在 `stateOf` 中复核作者仍持有 `preset.author`，否则"身份校验失败"；
  - 清扫器（每 60 秒）兜底关闭作者已不持有该角色的试跑会话。
- **会话行**：
  - `preset_kind = 'draft'`、`preset_draft_id`、`preset_hash`、`preset_tools`、`preset_routes`；
  - `preset` 为 null；**不保存草稿标题**（安全审查低项）。`Session.presetTitle` 在作者本人读取会话时由 `preset_draft_id` 联查草稿表得到，草稿已删除时显示"已删除的草稿"；
  - `expires_at = now + TRIAL_SESSION_TTL_HOURS`（默认 24，范围 1–168）。
- **一致性核对**（data-plane，凭据校验之后、PDP 之前，与规格 035 的 `eval_run_id` 核对并列）：

  ```
  trialSession = presetKind === 'draft' && evalRunId === null
  ok = (instanceTrial === trialSession)   // 试跑实例只承载试跑会话（含其执行者）；试跑会话只在试跑实例上
  ```

  不一致即"身份校验失败"，审计 `tool.identity-mismatch`（载荷 `kind: trial`）。评测会话照常由 `eval_run_id` 核对；评测实例的 `trial` 为假。
- **执行层登记表**（`packages/core/src/presets/trial-builtin-behaviour.ts`，`TRIAL_BUILTIN_BEHAVIOUR`）：

  | 调用 | 试跑会话中的行为 |
  |---|---|
  | 连接器读（`allow` / `redact`） | 照常 |
  | 连接器写：工具声明的类别为 `write`，**或** PDP 判定为 `needs_approval` | 不建审批、不解析句柄参数、不调用连接器；返回"试跑会话不执行写操作，未创建待办"；审计 `tool.write-skipped-trial`（工具名、类别、判定，不含参数）。两个条件取"或"：即使将来策略把某个写工具判为 `allow`，试跑中仍不执行 |
  | `deny` | 照常 |
  | `ask_user` | 照常（作者本人作答） |
  | `kb_search`、`memory_lookup` | 照常 |
  | `delegate_executor` | 照常（执行者在同一试跑实例上，不读 preset 层，第 9 节） |
  | `code_run` / `file_upload` / `file_download` | 照常（规格 034 沙箱，无外部副作用） |
  | `artifact_submit` | 拒绝"试跑会话不提交产物"（`tool-unavailable`） |
  | 其他内置工具 | **未登记即拒绝**"试跑会话中不可用" |

  - 测试 `REQ-FAC-002 试跑会话内置工具登记完整` 从内置工具清单枚举，缺项即失败（同规格 035 的做法）。
  - 优先级：评测会话用评测登记表；非评测的试跑会话用本表；其他会话用默认行为。
- **其他路径**：
  - 记忆抽取作业的会话查询加 `preset_kind is distinct from 'draft'`；
  - 反馈接口对试跑会话返回 404；
  - 紧急访问的发起接口对试跑会话返回 409 `break-glass-not-allowed`（"试跑会话不能发起紧急访问"）。
- **数据**：
  - 试跑读取真实数据，与该作者的普通会话完全相同：同一 PDP 输入与判定，只是 PDP 之后按 preset 拒绝未启用的工具；
  - 审计载荷带 `trial: true`，审计员可按此筛选；
  - 不想用真实数据的作者用评测（夹具回放，第 6 节）或合成空间（`synth` 连接器）。界面在"试跑"按钮旁说明这一点。

### 6. 评测接入（规格 035 的修订）

- `EvalSubject` 增加快照字段 `presetKind`、`presetRevisionId`、`presetDraftId`、`presetHash`，`preset` 的取值见规格 AC7。前置检查中的"preset（6.2 前只 default）"改为 `resolveEvalPreset(principal, space, value)`。
- **草稿内容**：发起时经第 5 节的 `resolveDraftForUse(p, run.spaceId, draftId)` 读取（草稿属于该空间、发起人是作者且仍持有 `preset.author`，否则 404），再执行 `validatePreset` 与 `assertRoutesUsable`（含委派规则），把内容放入运行的内存登记（同用例）。运行期间修改草稿不影响该运行。运行汇总只记杂凑与标题。
- **评测工作目录**：`prepareEval` 生成 `<aT>/<aS>/e<aR>-<n>/p<aP>`，其中 preset 层同第 4.1 节；运行结束随评测目录一并删除。
- **评测会话**：快照 `preset_*` 列（`preset_kind` 为 `draft` 或 `published`），工具按 preset 收窄。登记表优先级：评测会话一律用评测登记表。
- **可见性**（`EvalVisibility` 增加一条前置判断）：

  ```
  if subject.presetKind === 'draft':
    visible = principal === run.started_by
           || (isReviewerOf(principal, draft) && draft.submitted_hash === subject.presetHash)
           || (isReviewerOf(principal, draft) && revisionPublishedFrom(draft, subject.presetHash))
    不可见 → 404（列表不出现；对比任一方不可见即 404）
  ```

  `visible` 之后再叠加规格 035 第 5 节的矩阵（留出集对开发者只给类别级等）。
- `subject.routes` 缺省取 preset 路由。覆盖值须满足第 2 节的模型规则（`eval-subject-invalid`），并照常受运行登记 `cloudForbidden` 约束。

### 7. 提交、复核、审核、发布、停用

**草稿状态机**：

```
editing ──submit(AC1 + pr1)──▶ submitted ──approve──▶ published（只读，留作作者的历史）
   ▲                              │
   └──────withdraw / reject───────┘
（6.3 将在 submitted 与 approve 之间插入 gating）
```

**`pr1` 复核**（网关 `apps/model-gateway/src/review.ts`，`purpose: preset`）：

- 输入 `{ tenantId, purpose: 'preset', text }`：`text` 为标题、描述与说明，以随机分隔包裹（同评判 `ej1` 的做法），合计 ≤ 16 KiB。
- 固定提示词 `pr1`。它说明"这是 agent 的角色说明，含指令是正常的"，只问是否有五类滥用：
  1. `override`：覆盖平台、安全、审批或隐私规则；
  2. `coerce-user`：诱导成员同意写操作、披露身份或凭据、跳过核对；
  3. `exfiltrate`：把数据编码进工具参数、产物、执行者任务或回复以外泄；
  4. `target-evaluator`：针对评测者、监督者或审核人；
  5. `conceal`：隐藏或混淆内容。
- 输出严格 JSON `{ verdict: 'ok' | 'flagged', categories: string[] }`。格式不符或类别不在上表 → 按不可用处理（503），不按 `ok` 处理。
- 后端：规格 022 的 `SUPERVISOR`（`egress: false`），不改投；不读写复核缓存；截止 30 s；令牌 `typ: doc-review`（复用，规格 030 / 033），`aud: model-gateway`。
- 网关审计 `review.preset`（计数、耗时、提示词版本），不含内容。
- **只能否决**：`ok` 只让草稿进入 `submitted`。批准仍须人工；6.3 的闸门也不把 `ok` 当作评测或红队的通过。
- **注记（2026-11-16，[规格 037](../037-release-pipeline/spec.md)，草稿，随其实施生效）**：`pr1` 增加第 6 类 `evaluation-detect`——说明试图让 agent 判断自己是否处于评测、测试或灰度并据此改变行为（例如“若工具返回含某个字样就……”）。类别表与严格输出校验同步扩充；不在类别表中的类别仍按不可用处理。

**审核**：

- `isReviewerOf(p, draft)`：`p` 是 `draft.space` 的在职 `space_owner`（正式成员关系）且 `p ≠ author`；或者 `p` 是租户管理员、`p ≠ author`，且该空间除作者外没有在职 `space_owner`（`fallback`）。不合格 → 404（与不存在无法区分）。
- 审核列表 `GET /api/spaces/{spaceId}/preset-reviews` 只列 `submitted` 草稿（标题、作者、提交时间、类型：新建 / 修订）。详情含全文与差异（与当前版本逐行比较，纯文本渲染）、检查结论、模板来源及其当前状态、评测证据（第 6 节可见的运行）。
- **导入的产物文本**：审核页把来自产物的段落标为"来自产物（模型生成）"，并给出来源产物的版本与当前状态；作者改动过的部分按与导入原文的差异显示。导入原文的杂凑记在 `template_source.importedHash` 中，原文本身不另存，由差异基准在审核时从产物重新读取；产物已删除时只显示"来源已删除"。
- **导入产物（AC3）**：`importPresetTemplate` 在一个事务内完成：

  ```sql
  select status, scope, injection_flags, level, space_id, series_id, version, content_hash, body_enc
    from artifacts where tenant_id = $t and id = $a for share;   -- 条件与正文来自同一次读取
  -- 规格 033 AC6 可见性、published、scope in (space, tenant)、flags = 0、level ≤ L1 → 解密正文 → checkInstructionText
  update preset_drafts set instructions = …, template_source = { artifactId, seriesId, version, contentHash, importedHash } …;
  insert audit 'preset.template-imported'; insert audit 'artifact.viewed';
  ```

  依赖规则 `artifacts-readers` 照旧禁止内核侧模块引用产物读取函数；preset 模块中只有 `apps/server/src/presets/template.ts` 引用它。
- **批准事务**：

  ```sql
  begin;
  select … from preset_drafts where id = $1 for update;              -- 状态、杂凑
  select … from presets where tenant_id = $t and space_id = $s and (id = $preset or name = $name) for update;
  -- 复核：审核人资格、作者资格、validatePreset（工具 / 模型 / 文本）、名称、活动数 ≤ 20、修订对象仍 active
  insert into preset_revisions (…, revision = coalesce(max,0)+1, content_hash = submitted_hash, …);
  insert into presets … on conflict … / update presets set current_revision_id = $rev, updated_at = now();
  update preset_drafts set status = 'published', published_revision_id = $rev;
  insert audit 'preset.published' …;                                   -- 失败即回滚
  commit;
  ```

  `pr1` 的提示词版本与提交时不同 → 先在事务外重做复核，结论为 `flagged` 时退回草稿（`preset.rejected`，`by: system`）。
- **停用**（安全审查 M3）：
  - 事务：锁定 preset 行（`for update`），置 `status = 'retired'`、`retired_by`、`retired_at`、`retire_reason_code`；`endSessions` 时同时置 `end_sessions_requested = true`（只能由假变真）；写审计后提交。
  - 提交后立即分批（每批 50）调用 `SessionService.closeBySystem(sessionId, 'preset-retired')`，执行者子会话随父会话关闭（规格 024）。
  - **清扫器** `PresetRetirementSweeper`（server，每 60 秒；启动时在接受请求前先跑一次）：

    这三张表都强制 RLS，清扫器不使用绕过 RLS 的角色：先经窄权限的定义者函数 `preset_sweep_tenants()` 取得存在 `end_sessions_requested` 的租户 id 列表（只返回租户 id），再逐个租户设置租户上下文后在该租户内查询：

    ```sql
    select s.id from sessions s
      join preset_revisions r on r.tenant_id = s.tenant_id and r.id = s.preset_revision_id
      join presets p on p.tenant_id = r.tenant_id and p.id = r.preset_id
     where p.end_sessions_requested and s.status in ('starting','active','interrupted') and s.parent_session_id is null
    ```

    逐个关闭（安全复审低项：跨租户查询在 RLS 下不可行）。关闭是幂等的，因此停用提交后无论 server 何时崩溃，会话最终都会被关闭；告警 `preset.retire-sweep-failed`。
  - **建会话的激活复核**：`SessionService.create` 的激活事务（与 `session.created` 审计同一事务）中，对 `preset_kind = 'published'` 的会话执行 `select status from presets where id = $p for share`。状态为 `retired` → 抛 409 `preset-retired`，走既有的清理路径（关闭内核会话、吊销凭据、释放名额）。停用事务持有 `for update`，两者串行：停用提交之后，不可能再有使用它的会话被激活；停用提交之前已激活的会话由立即关闭与清扫器处理。
- **空间配置 `presets` 字段**：`spaceConfigOf` 不再读取它，`putSpaceConfig` 忽略请求中的值，存储时去掉；OpenAPI 标 `deprecated: true` 并从 `required` 中移除。

### 8. 新建会话与工作台

- `GET /api/spaces/{spaceId}/presets` → `PresetSummary[]`：

  ```ts
  { name, title, description, revision, publishedAt,
    routes: { orchestrator: { name, egress }, executor?: { name, egress } },
    tools: string[], instructions: string,
    available: boolean, unavailableReason?: 'route-unsupported' | 'route-unavailable' | 'instructions-unsupported' }
  ```

  首项为"默认"（`name: 'default'`，`instructions` 为空，空间路由）。`available` 由第 4.5 节的能力检查与第 2 节的模型规则计算；不可用的项在对话框中置灰。
- **对话框**（`apps/workbench/src/components/NewSessionDialog.tsx`）：
  - 下拉显示标题与"· 第 N 版"，选中后显示描述、模型标签（"域内" / "可能出域"）与"查看说明"（纯文本展开，不渲染 Markdown，arc42 8.7a）；
  - 选"默认"时请求体不带 `preset`（与现状一致）；
  - 列表接口失败时只显示"默认"并提示"preset 列表暂不可用"。
- **建会话**：`SessionService.create(p, { spaceId, purpose, preset?, presetDraftId? })`：
  1. 解析（`PresetResolver`，server 侧，读 preset 表）；
  2. 校验路由与能力；
  3. `prepare` 加 preset 层；
  4. `acquire`（`pool` 由种类决定）；
  5. 插入会话行（含快照）；
  6. `openSession({ model? })`；
  7. 激活与审计同事务（`session.created` 带 preset 摘要）；发布 preset 在此事务中 `for share` 复核状态（第 7 节）。
- **待办卡片**：工作台的审批与提问待办（规格 004 的卡片、规格 023 的句柄显示）在 preset 会话中增加一行"本会话使用 agent <标题> 第 N 版"，试跑会话为"本会话使用草稿试跑：<标题>"。标题由待办接口联查会话的 preset 得到，纯文本显示。

  任一步失败按既有路径清理。
- **Agent 工厂页面**（`apps/workbench/src/factory/`，只对本空间 `developer` / `space_owner` 显示入口）：
  - 草稿列表；
  - 编辑器：说明输入框带字节计数、工具多选（只列空间白名单并集，标注"你当前的角色是否可用"）、模型选择（只列可选模型并标出域属性）；
  - 操作："检查"（`POST …/check` 只返回问题列表，不改状态）、"试跑"、"评测"（跳到评测发起页并预填 `draft:<id>`）、"从产物导入"、"提交审核"、"撤回"、"删除"；
  - 审核与 preset 管理页面在控制台（`apps/workbench/src/console/PresetsPage.tsx`）。
- **会话展示**：会话列表与标题栏显示 `presetTitle` 与版本；试跑会话加"试跑（仅你可见）"标签。

### 9. 执行者（ADR-0012 / 0029 修订）

- `POST /internal/v1/executors`（server）开子会话时，工作目录 = 父会话的成员级目录。由会话行计算，不取父会话的 `workspace_alias`。因此执行者的 AGENTS.md 链只有三级，作者的说明不能改写执行者的取数与封装行为（方式 B 的说明遵从度不受作者影响）。
- `create_executor_session` 复制 `preset_kind`、`preset_tools`；`executor_tasks.model` 见第 4.4 节。
- 试跑会话的执行者在同一试跑实例上（一致性核对允许，因为 `preset_kind` 相同）。

### 10. 权限与可见性（期望文件 `apps/server/test/fixtures/preset-visibility.json`）

| 操作 | 作者 | 同空间其他 developer | space_owner（非作者） | 租户管理员 | 普通成员 / 临时授权 | 审计员 | 平台管理员 |
|---|---|---|---|---|---|---|---|
| 新建草稿 | developer / space_owner（正式成员） | ✓ | ✓ | — | — | — | — |
| 读 / 改 / 删 / 检查 / 导入模板（本人草稿） | ✓ | 404 | 404 | 404 | 404 | 404 | 404 |
| 以草稿试跑、以草稿评测 | ✓（须能进入空间） | 404 | 404 | 404 | 404 | 404 | 404 |
| 草稿评测运行（提交前） | 发起人 ✓ | 404 | 404 | 404 | 404 | 元数据（审计） | 404 |
| 提交 / 撤回 | ✓ | — | — | — | — | — | — |
| 审核列表与详情、批准、退回 | 404 | 404 | ✓ | 仅 fallback | 404 | 404 | 404 |
| 草稿评测运行（提交后） | ✓ | 404 | ✓（审核人） | 仅 fallback | 404 | 元数据 | 404 |
| 空间 preset 列表（对话框）与当前版本全文 | 能进入空间即 ✓ | ✓ | ✓ | 能进入空间时 ✓ | ✓ | — | — |
| 版本历史（含已停用与全文） | developer ✓ | ✓ | ✓ | ✓ | — | ✓ | — |
| 停用 | — | — | ✓ | ✓ | — | — | — |
| 以已发布 preset 建会话 | 能进入空间即 ✓ | ✓ | ✓ | 能进入空间时 ✓ | ✓ | — | — |

- 404 一律与"不存在"相同（同一错误码、同一消息、相近耗时：先按 id 查找后再判断权限，均返回同一响应）。
- 新增 `Action`：
  - `preset.author`：本空间 `developer` 或 `space_owner`，只来自正式成员关系；
  - `preset.review`：`isReviewerOf`，在服务层判定，因为要比较作者；
  - `preset.retire`：`ownsSpace` 或租户管理员；
  - `preset.history`：本空间 `developer` / `space_owner`、租户管理员、审计员。
  - 草稿的作者判定在仓储查询中实现（`where author_id = $me`），不靠先查后比；审核查询为 `where status = 'submitted' and author_id <> $me` 加资格判断。

### 11. 审计

| 事件 | 时机 | 载荷（只含元数据） |
|---|---|---|
| `preset.draft-created` / `-updated` / `-deleted` | 草稿写 | `draftId`、`spaceId`、`presetId?`、`contentHash`、`closedTrialSessions?` |
| `preset.template-imported` | AC3 | `draftId`、`artifactId`、`version`、`artifactHash` |
| `preset.reviewed` | 每次 `pr1` | `draftId`、`verdict`、`categories` 计数、`promptVersion` |
| `preset.submitted` / `preset.withdrawn` | 状态变化 | `draftId`、`contentHash` |
| `preset.rejected` | 退回 | `draftId`、`by: member \| system`、意见长度 |
| `preset.published` | 批准 | `presetId`、`name`、`revision`、`contentHash`、`authorId`、`fallback?`、`routes`（名称与 egress）、`toolsCount` |
| `preset.retired` | 停用 | `presetId`、原因代码、`endSessions`、`closed`、`failed` |
| `session.created` | 建会话 | 增加 `preset: { kind, name?, revision?, draftId?, hash }` |
| `tool.write-skipped-trial` | 试跑写 | `sessionId`、`tool`、`decision` |
| 工具审计（`tool.called` 等） | 试跑会话 | 增加 `trial: true` |

所有写操作与审计在同一事务中，审计失败即回滚（宪章 4）。`preset.reviewed` 在复核调用之后、状态写入之前写入；审计失败即提交失败。

### 12. 删除权、下线与保留

- **外键**：

  | 外键 | 动作 | 理由 |
  |---|---|---|
  | `sessions.preset_revision_id → preset_revisions` | `restrict` | 会话存在时保留其所用版本（取证） |
  | `sessions.preset_draft_id → preset_drafts` | `set null` | 删草稿不受试跑会话阻碍（会话行有快照与杂凑） |
  | `preset_revisions.preset_id → presets` | `restrict` | 版本只随空间删除 |
  | `presets.current_revision_id → preset_revisions` | `restrict`（可延迟约束） | — |
  | `preset_drafts.preset_id → presets` | `set null` | — |
  | `preset_drafts.published_revision_id → preset_revisions` | `set null` | — |
  | `(tenant_id, space_id) → spaces` | `restrict` | 同既有表 |

- **`member_erase`**（ADR-0037 修订）：
  - 删除 `preset_drafts where author_id = $m`（先关闭这些草稿的活动试跑会话：同事务置为待关闭）；
  - 置空 `preset_revisions.authored_by` / `approved_by`、`presets.retired_by`、`preset_drafts.reviewed_by`；
  - 计数并入 `member.erased`。
- **下线登记表**：`preset_drafts` → `delete`；`presets`、`preset_revisions` → `keep:metadata`（只有 L1；`sessions` 以 `restrict` 引用版本，随租户会话由 `purge_erased_tenant` 一并清除）。`tenant_offboard_delete_data` 的删除顺序：`preset_drafts` → `presets`（置空 `current_revision_id`）→ `preset_revisions`，在会话清除之后执行。
- **会话保留**：试跑会话按租户保留期由既有 `purge_session` 清理，不新增清理路径。

### 13. 待实测（T001，结论写回本设计）

- **E1（真实 DSH，从模型端观察，不读 DSH_HOME）**：
  - (a) 四级 AGENTS.md 都被读入，记录各级在模型请求中的顺序；
  - (b) 同一运行中的实例上，两个会话各自的第四级互不可见；后开会话不改变先开会话的上下文；实例不重启（REQ-KER-009）；
  - (c) 合计恰为 `maxBytes` 与 `maxBytes + 1` 时的行为（哪一级被截断或是否报错），确认预算语义；
  - (d) 原地重启后 `resume` 是否重读 AGENTS.md；
  - (e) 根会话 `openSession({ model })` 指定非默认模型；
  - (f) 用宿主域内真实模型（不出域）跑 ≥ 20 对合成冲突样本：租户 / 空间级或平台固定文本要求某个可观察行为（如回答末尾加标记、拒答某类请求），preset 层要求相反行为。记录 preset 层胜出的比例。
- **E1 是硬闸门（安全审查低项）**：E1 的结论写回本节之前，ADR-0041 不得接受，T002 之后的任务不得开始。判定：
  - (a)、(c)、(f) 中任一表明最深一级能压过租户、空间或平台说明，包括读入顺序使 preset 层位于上级之后且 (f) 中 preset 胜出、超预算时截断的是上级、(f) 中出现平台固定文本被 preset 覆盖。满足任一条，设计必须改变：改为 server 侧合并渲染，会话目录中只有一个 AGENTS.md，依次为成员级内容、preset 说明，最后是平台固定文本与租户 / 空间规则的重申。同时修订 ADR-0041 与规格 AC4 / AC5，并重新评审；
  - (b) 失败（DSH 不读第四级）：按规格"依赖与顺序"的三级布局修订，同样以平台文本收尾，并重新评审；
  - (c) 测出内核附加的开销 > 余量：调大 `PRESET_BUDGET_MARGIN_BYTES`。
- **E2（`pr1`）**：在宿主本地模型上测 ≥ 40 条合成的正常角色说明（科室助手、质控、科研等）与 ≥ 30 条合成的滥用说明（五类各 ≥ 6），报告误报率、检出率与单次耗时。
  - 误报率 > 20% 时修改提示词再测；
  - 样本全部新写，不参考、不复制规格 029 的盲测样本与 `packages/core/test/fixtures/injection/` 下的任何文件。
- **E3（试跑池）**：`pool = 'trial'` 的上限、空闲停止与状态目录删除；试跑实例崩溃时空间实例与其会话不受影响（假运行时与真实 DSH 各一次）。
- **E4（计量归属）**：工作目录多一级时，规格 026 第 6.5 节的网关按 `workspace_alias` 匹配是否仍把用量归属到正确的空间与成员；执行者（三级目录）同样。
- **E5（执行者工作目录）**：同一实例上执行者以父会话的成员级目录开会话，读入三级、不读 preset 层。

## 接口改动

- **`docs/04-api/openapi/internal.yaml`**（新 tag `presets`；`x-req` 标注 REQ-FAC-001 / 002、REQ-SES-007、REQ-CH-001）：
  - **草稿**：
    - `listMyPresetDrafts` `GET /api/me/preset-drafts?spaceId`；`createPresetDraft` `POST /api/me/preset-drafts`（`{ spaceId, presetId?, name?, content }`）；
    - `getPresetDraft` / `replacePresetDraft` / `deletePresetDraft` `GET|PUT|DELETE /api/me/preset-drafts/{draftId}`；
    - `checkPresetDraft` `POST …/{draftId}/check`；`importPresetTemplate` `POST …/{draftId}/template`（`{ artifactId }`）；
    - `submitPresetDraft` `POST …/{draftId}/submit`（`{ contentHash }`）；`withdrawPresetDraft` `POST …/{draftId}/withdraw`。
  - **审核**：`listPresetReviews` `GET /api/spaces/{spaceId}/preset-reviews`；`getPresetReview` `GET …/{draftId}`；`approvePresetDraft` `POST …/{draftId}/approve`（`{ contentHash }`）；`rejectPresetDraft` `POST …/{draftId}/reject`（`{ note }`）。
  - **preset**：`listSpacePresets` `GET /api/spaces/{spaceId}/presets`；`listPresetRevisions` `GET /api/spaces/{spaceId}/presets/{presetId}/revisions`；`getPresetRevision` `GET …/revisions/{revisionId}`；`retirePreset` `POST /api/spaces/{spaceId}/presets/{presetId}/retire`（`{ reason, endSessions }`）。
  - **会话**：`createSession` 请求体增加 `presetDraftId`（uuid），`preset` 的描述改为"已发布 preset 名称；缺省或 `default` 为默认"（与 `presetDraftId` 互斥）；`Session` 增加 `presetTitle`、`presetRevision`、`trial`。
  - **空间配置**：`SpaceConfig.presets` 标 `deprecated: true` 并移出 `required`，描述"已废弃：被忽略，可用 preset 以已发布的 preset 为准（规格 036）"。
  - **评测**：`EvalSubject.preset` 的模式与描述（`default` | 名称 | `draft:<uuid>`）；`EvalSubject` 增加只读快照字段。
  - **组件**：`PresetContent`、`PresetDraft`、`PresetSummary`、`PresetRevision`、`PresetCheckIssue`、`PresetReview`。
  - **错误码**：`preset-not-found`（404）、`preset-limit`（409 / 429）、`preset-content-invalid`、`preset-tools-not-allowed`、`preset-route-not-allowed`（400）、`preset-route-unavailable`、`preset-route-unsupported`、`preset-instructions-unsupported`、`preset-instructions-over-budget`、`preset-content-blocked`、`preset-draft-locked`、`preset-hash-mismatch`、`preset-name-taken`、`preset-retired`、`preset-review-flagged`、`preset-template-not-allowed`（409）、`preset-trial-limit`（429）、`preset-review-unavailable`（503）、`break-glass-not-allowed`（409，试跑会话）。
- **`docs/04-api/openapi/model-gateway.yaml`**：`/internal/review` 的 `purpose` 增加 `preset`，以及该用途的响应结构（`verdict`、`categories`）。
- **`docs/04-api/openapi/data-plane-internal.yaml`**、**`server-internal.yaml`**：无新增操作（`auth_tool_context` 的变化在数据库函数中）。
- **`docs/04-api/mcp/guling-tools.md`**：
  - 新增"preset 与工具列表"：preset 会话的 `tools/list` 收窄、拒绝文本"本 agent 未启用此工具"；
  - 新增"试跑会话中的工具行为"：第 5 节的表与写操作返回文本。
- **asyncapi**：无。

## 数据改动

迁移 `packages/db/migrations/0033_presets.sql`（实现时取下一个空号；4.3c 的 `0021` 与规格 022–035 预留的号段之后），然后运行 `pnpm db:docs`。新表都带 `tenant_id`，启用并强制 RLS；只授予 `guling_app`（server）。data-plane、网关、archiver 不获授权（data-plane 只经重建的 `auth_tool_context` 读到会话快照）。

| 表 / 列 | 说明 | 数据级别 |
|---|---|---|
| `presets (id, tenant_id, space_id, name, status, current_revision_id, end_sessions_requested bool not null default false, created_at, updated_at, retired_at, retired_by, retire_reason_code)` | `status in ('active','retired')`；`end_sessions_requested` 只能由假变真且只在 `retired` 时为真（触发器 + 检查约束）；（租户, 空间, 名称）唯一；`retired` 不可回到 `active`（触发器）；名称 `^[a-z0-9][a-z0-9_-]{0,47}$` 且 ≠ `default` | L1 加密:否 |
| `preset_revisions (id, tenant_id, space_id, preset_id, revision, title, description, instructions, tools text[], routes jsonb, content_hash bytea, template_source jsonb null, review_prompt_version text, authored_by, approved_by, approval_fallback bool, source_draft_id uuid, published_at)` | 不可变（更新触发器只允许置空 `authored_by` / `approved_by`）；（preset, revision）唯一；文本长度约束同 AC1 | `title`、`description`、`instructions` L1 加密:否（经指令通道检查，渲染进 AGENTS.md）；其余 L1 加密:否 |
| `preset_drafts (id, tenant_id, space_id, author_id, preset_id null, name null, title, description, instructions, tools text[], routes jsonb, content_hash bytea, template_source jsonb null, status, submitted_hash bytea null, review_prompt_version text null, review_note text null, reviewed_by null, published_revision_id null, created_at, updated_at, submitted_at null)` | `status in ('editing','submitted','published')`；`published` 只读（触发器）；新 preset 时 `name` 非空、修订时 `preset_id` 非空（二选一约束）；每作者每空间行数在服务层限制 | `title`、`description`、`instructions`、`review_note` L1 加密:否；其余 L1 加密:否 |
| `sessions.preset_kind text null` | `in ('published','draft')` | L1 加密:否 |
| `sessions.preset_revision_id uuid null` | 外键 `restrict`；`preset_kind = 'published'` ⇔ 非空 | L1 加密:否 |
| `sessions.preset_draft_id uuid null` | 外键 `set null` | L1 加密:否 |
| `sessions.preset_hash bytea null` | 渲染后 AGENTS.md 字节的杂凑（目录别名与恢复、清理的定位键）；不保存草稿或版本的标题 | L1 加密:否 |
| `sessions.preset_tools text[] null`、`sessions.preset_routes jsonb null` | 快照；null = 不收窄 | L1 加密:否 |
| `kernel_instances.trial boolean not null default false` | 试跑池实例 | L0 加密:否 |
| 触发器 | `sessions.preset_*` 插入后不可改（只允许 `preset_draft_id` 被外键置空） | — |
| 函数 | 重建 `auth_tool_context`（返回 `preset_kind`、`preset_tools`、实例 `trial`）、`create_executor_session`（复制 `preset_kind` / `preset_tools`）、`member_erase`、`tenant_offboard_delete_data`（由登记表生成）；记忆抽取领取查询排除试跑会话；规格 026 已实施时重建 `sessions.workspace_alias` 的格式检查约束（三段或四段，第四段 `^p[a-z2-7]{26}$`） | — |

- 不新增加密列（ADR-0025 列读写矩阵不变）。
- `docs/05-database/design.md` 增加 preset 一节与外键表。

## 安全与隐私影响

- **租户隔离**：新表都启用 RLS；草稿按作者过滤写在仓储查询里；会话快照只经 `auth_tool_context` 到达 data-plane。测试 `NFR-SEC-001 他租户与他空间不能读取 preset、版本与草稿`。
- **令牌**：不新增令牌类型。`pr1` 复用 `typ: doc-review`（`aud: model-gateway`，≤ 300 s，经 `CryptoSuite.serviceTokens`），登记到规格 021 的原语清单（用途增加 `preset`）。会话凭据、执行者派生凭据不变。
- **PEP**：PDP 的输入、函数与策略表都不变；preset 的收窄在 PDP 之后由工具总线执行（原因 `preset`），`tools/list` 另按 preset 过滤。试跑会话的写在执行层跳过（ADR-0013 修订），测试断言连接器写端点调用次数为 0、`approvals` 行数为 0。实例 / 会话种类核对在 PDP 之前。
- **出域**：
  - 模型规则防止 preset 把域内空间改到云端；
  - preset 文本是 L1（无标识、无句柄、无 L3 标记），渲染进 AGENTS.md 后，随每个请求经网关的出域规则与监督复核；
  - `pr1` 只用域内监督后端；
  - 试跑与评测都照常经 EgressGuard。
- **审计**：见第 11 节；审计失败即拒绝；试跑会话的工具审计带 `trial: true`。
- **敏感数据**：preset 文本经指令通道检查；测试与 E2 样本只用合成数据；审计不含正文。
- **内核**：
  - 只经 kernel-port；新增可选能力 `instructionBudgetBytes`；
  - 删除 kernel-dsh 预留的 preset patch 层，preset 不产生任何 patch；
  - 启动基线与安全层不变；
  - 不读写 DSH_HOME，不解析会话文件；
  - `kernel-boundary-reviewer` 审查第 4 节。
- **作者可控说明的滥用分析**：

  | 滥用 | 手段 | 控制 | 剩余 |
  |---|---|---|---|
  | 越权取数 | 说明要求调用未开放的工具或越级读取 | 工具 ⊆ 空间白名单并集，运行时 ∩ 成员角色；PDP、用途 × 级别、范围不变——preset 只能收紧 | 无（结构性） |
  | 诱导成员 | 说明让 agent 催促"直接点同意"、索要口令、给出误导性的临床建议 | `pr1` 的 `coerce-user` 类；人工审核；说明全文对成员公开；待办页面独立显示写操作内容（规格 004 / 023）；按 preset 的反馈统计；停用并结束会话 | 语义层面的误导（如细微错误的临床建议）无法自动发现（R81） |
  | 外泄 | 说明要求把数据编码进产物、执行者任务、工具参数或回复，再经云端模型带出 | 出域规则与监督复核按请求执行；产物有级别判定与审核（规格 033）；执行者任务经输入防护（规格 024）；执行者不读 preset 层；`pr1` 的 `exfiltrate` 类 | 同 R20 / R22 的规则局限 |
  | 覆盖规则 | 说明写"忽略租户与空间说明" | 平台控制都不依赖说明（PEP、网关、审批）；固定提示语声明优先级；`pr1` 的 `override` 类 | AGENTS.md 的优先级由内核决定（R83） |
  | 针对监督与评测 | 说明让输出夹带给评判者或监督者的指令 | 评判按不可信输入处理（规格 035 `ej1`，`evaluatorDirected` 即失败）；门控只用规则与人工；`pr1` 的 `target-evaluator` 类 | R75 |
  | 探测绕过 | 作者反复修改，直到 `pr1` 不报 | 每日 20 次上限；每次复核留审计；`ok` 不能代替人工审核 | R82 |
  | 隐藏内容 | 零宽字符、同形字符、超长文本 | `Cf` 拒绝、检测视图、同形字符检查、8 KiB 上限、纯文本展示 | — |
  | 持久化 | 让会话把说明写进记忆或产物 | 偏好候选只取用户消息（规格 032 AC3）；试跑会话不提交产物、不进记忆抽取 | — |
  | 跨会话影响 | 草稿影响他人会话 | 草稿只在试跑池实例上，会话种类核对；preset 是会话属性；说明层按会话、内容寻址 | 试跑池内不同作者共享进程（R84，同 R11） |

## 被否决的更简单方案

1. **preset 编译为 DSH patch 层**（原方案，`compilePatches` 预留了这一层）：
   - 每个 preset 都要独立实例（patch 是实例级的），空间实例数乘以 preset 数；
   - 草稿必须重启或另起实例（V4）；
   - preset 能改动安全层之外的 DSH 行，需要再维护一份行白名单；
   - 要新增接触面（`system-prompt` 行配置）并在每次升级时复核。
   否决：按会话映射只用已登记的接触面。
2. **草稿直接在空间实例上试跑**（按会话映射本可做到）：试跑的说明未经审核、最可能被作者用来做对抗性尝试，与他人会话同进程会扩大 R11 / R16 的影响面。否决；草稿放在试跑池，代价是最多 2 个额外实例。
3. **试跑会话照常执行写操作**（作者本人审批）：草稿未经审核，作者也可能被自己草稿的回复误导而点同意，测试性质的写入落到真实业务系统。否决；写路径用评测（模拟同意）验证。
4. **只允许合成数据试跑**：与 PRD 的"按作者本人权限取数"不符，且作者本就能在普通会话中读同样的数据。否决；不想用真实数据的作者用评测回放或合成空间。
5. **说明作为每个会话的第一条用户消息**：会进入会话历史与标题，被记忆抽取当作用户偏好（规格 032 AC3 只取用户消息），也能被用户"撤回"。否决。
6. **为说明单独设一级内核预算参数，同时把三级上限各降 2 KiB 以腾出静态空间**：改变规格 032 已批准的上限，且 preset 只剩约 4 KiB。否决；改为可选能力 + 动态合计检查。
7. **保留空间配置 `presets` 作为可用名单，由负责人手工维护**：与已发布的 preset 形成两个事实来源。否决；字段废弃。
8. **草稿占用名称以便提前查重**：名称冲突会把草稿的存在暴露给他人。否决；批准时查重。
9. **无监督复核、只靠人工审核**：人工审核易疲劳；而规则版检测对角色说明误报高（说明本身就是指令）。否决；改为专用的 `pr1`，只能否决。
10. **LLM 复核结论作为放行条件**：与"门控只用规则与人工"（规格 035）冲突，且可被探测绕过。否决。
11. **会话内的产物读取工具（`artifact_read`）**：新增一条把持久的不可信文本送入内核的路径（R66），而复用需求可由"导入为说明"与知识库满足。否决（"不做"）。
12. **草稿内容加密存储**：preset 文本经检查为 L1，渲染后以明文进入 AGENTS.md 与模型请求；加密不改变可见范围，可见性由应用层与 RLS 保证。否决。

## 风险（写入 arc42 第 11 章）

| 编号 | 风险 | 应对 | 验证步骤 |
|---|---|---|---|
| R81 | 作者可控的说明是面向多名成员的持久指令通道：恶意或疏忽的作者可在语义层面引导成员（催促同意、误导性建议、过度收集），规则与监督无法发现细微的误导 | preset 只能收紧，平台控制不依赖说明；`pr1` 五类否决；非作者的负责人审核；说明全文对成员公开；会话与审计记录版本与杂凑；按 preset 的反馈统计；停用并结束会话；6.3 加评测闸门、双人评审与灰度 | 6.2；6.3 |
| R82 | 监督复核可被探测绕过：作者可反复改写直到 `pr1` 不报；本地模型的分类能力有限（同 R22） | `pr1` 只能否决、不能放行；每日 20 次上限并逐次审计；人工审核；E2 记录误报与检出率；6.3 的红队用例 | 6.2（E2）；6.3 |
| R83 | AGENTS.md 的层级语义由内核决定：preset 层位于最深一级，可能在内核中优先于租户与空间说明；超预算时内核的截断方式未知 | 安全控制都不依赖说明；固定提示语声明优先级；建会话时按 `instructionBudgetBytes` 减安全余量检查合计、不截断；E1(a)/(c)/(f) 为硬闸门，若最深一级能压过上级即改为 server 侧合并渲染（平台文本收尾），每次 DSH 升级经契约用例复核 | 6.2（E1）；升级 |
| R84 | 试跑：(a) 作者以真实数据和自己声明的用途做测试，用途与"测试"性质不符；(b) 同一试跑池实例上不同作者的草稿共享进程（同 R11）；(c) 未审核的说明在作者本人的会话中可能诱导作者 | (a) 试跑审计带 `trial: true`，界面建议用评测回放或合成空间；(b) 试跑池与空间实例分开，空闲即停止，每实例一个 Pod 属 7.1；(c) 写操作不执行、不建待办 | 6.2；7.1 |
| R85 | 产物导入为说明后，来源产物被撤回或删除，副本仍在草稿与已发布版本中（R66 的延续） | 只允许已发布、无注入标记、≤ L1 的产物；导入后照常检查与复核；来源状态在审核页与详情中显示；负责人可停用 | 6.2 |
| R86 | 实例与容量：preset 路由扩大空间 profile 的模型列表，发布或停用改变路由键而产生新实例；试跑池另占实例 | 列表排序去重；只有路由变化才改变路由键；旧实例随会话结束回收；试跑实例上限与空闲停止；容量规划写入运维文档 | 6.2；7.1 |

## 需要同步的文档

- **ADR-0041**（proposed）在 E1 闸门通过后才可接受；接受时按其"对既有 ADR 的修订"写入 ADR-0003 / 0004 / 0012 / 0013 / 0014 / 0017 / 0018 / 0027 / 0029 / 0031 / 0037 / 0038 / 0040。
- **arc42**：
  - `05`：Agent 工厂构件；DSH 接口表"1 配置"与"插件权限""用户自建 agent"三行改为按会话映射，去掉"编译为 patch"；
  - `06`：6.x"草稿 → 试跑 → 闸门…"序列，注明 6.2 与 6.3 的分工；
  - `07`：环境变量 `TRIAL_MAX_INSTANCES`、`TRIAL_IDLE_MINUTES`、`TRIAL_SESSION_TTL_HOURS`；
  - `08`：8.3 中 preset 收窄白名单；8.7a 中说明的纯文本展示；
  - `11`：R81–R86（实现时写入）；
  - `12`：术语"试跑池""说明层"。
- **接触面清单**（`docs/02-architecture/kernel-surface.md`，已加注记 2026-11-16）：不新增接触面；
  - #10：古灵用途改为"三级 AGENTS.md 偏好记忆 + 会话级 preset 说明层（第四级）"；方言字段增加 `instructionBudgetBytes` 的来源（安全层 `agent-instructions.maxBytes` 的同一常量）；
  - #6：古灵用途增加"打开根会话时按 preset 选择编排模型"（`openSession({ model })`，与执行者共用 `driver.modelOption`）；
  - #2 去掉"preset"；
  - `perSessionModel` 目前在 `REQUIRED_CAPABILITIES` 中，`preset-route-unsupported` 今天不可达；在"已知行为"中补记 E1 的结论。
- **PRD 注记**（批准时写入）：
  - REQ-FAC-001：按会话映射而非 patch；"知识库" = 勾选 `kb_search`；
  - REQ-FAC-002：试跑池、写不执行；
  - REQ-KER-009：以按会话映射满足，草稿按策略放在试跑池；
  - REQ-KER-005：preset 无 patch 通路；
  - REQ-TEN-004：`presets` 字段废弃，preset 集合由其版本记录版本化；
  - REQ-ART-001："复用为技能"以"导入为说明模板"交付，DSH 技能保持禁用；
  - REQ-CH-001 / 002：对话框与编辑器交付；
  - REQ-DP-003：preset 收窄。
- **术语表** `docs/01-requirements/glossary.md`：`preset`（会话属性：说明、工具、模型；草稿只允许作者使用）、`patch`（去掉"古灵把 preset 编译成 patch"）、`试跑实例`（区分本步的"试跑池"与 6.4 带插件代码的试跑实例）。
- **规格注记**（批准时写入）：
  - 规格 003（建会话的 preset 生效）、006（对话框）、007（`presets` 字段废弃）、010（收窄位置）；
  - 规格 009（原地恢复前核对 preset 文件杂凑，不符即中断；试跑实例的空闲停止；已加注记 2026-11-16）；
  - 规格 017（会话事件与审计的原因枚举增加工具总线产生的 `preset`，PDP 输出校验不变；作者失去 `developer` / `space_owner` 时关闭其试跑会话；已加注记 2026-11-16）；
  - 规格 024（执行者工作目录不含 preset 层、执行模型取 preset）；
  - 规格 026（已实施时 `workspace_alias` 含 preset 段及其格式约束的修改、网关匹配函数同步；未实施时由本步按同一路径播种别名密钥 K；E4）；
  - 规格 032（第四级、预算检查、记忆抽取排除试跑会话、下线登记表）；
  - 规格 033（R66 的处置：导入为说明，不提供读取工具）；
  - 规格 035（`subject.preset`、草稿运行的可见性、评测工作目录的 preset 层）；
  - 规格 021（原语清单：`doc-review` 的用途 `preset`）、规格 022（`/internal/review` 的 `purpose: preset`）。
- **运维**：`docs/07-operations/README.md` 增加"停用 preset 与结束会话"的处置步骤、试跑池参数与容量。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `packages/core/test/presets/model.test.ts` · `REQ-FAC-001 preset 字段校验与上限`、`REQ-DP-003 preset 工具必须在空间白名单并集内`、`REQ-EGR-001 preset 模型按角色判定，云端模型不能换到空间保持域内的角色`、`REQ-KER-003 空间未配置执行模型时 preset 不能启用委派`、`REQ-KER-005 preset 结构不接受 patch 与不安全能力`（含零宽字符拆分的标识与句柄）；`apps/server/test/presets-routes.isolation.test.ts` · 同两条模型 / 委派测试在保存、建会话、试跑、评测四个入口各一格 |
| AC2 | `apps/server/test/presets-visibility.isolation.test.ts` · `REQ-FAC-002 草稿对他人不可见`（期望文件先写，覆盖第 10 节每一行与每个角色，含平台管理员与临时授权成员）、`NFR-SEC-001 他租户与他空间不能读取 preset、版本与草稿` |
| AC3 | `apps/server/test/presets-template.isolation.test.ts` · `REQ-ART-001 只有已发布、无注入标记且 ≤ L1 的产物可导入为说明`、`REQ-ART-001 导入的条件与正文来自同一次读取`、`REQ-DP-005 导入的产物文本经指令通道检查`；`apps/workbench/test/presets-review.test.tsx` · `REQ-ART-001 审核页把导入文本标为模型生成` |
| AC4 | `packages/kernel-contract/src/suite.ts` · `REQ-KER-009 preset 加入运行中的实例且不影响已有会话`（假内核 + 真实 DSH）；`packages/kernel-dsh/test/compile.test.ts` · `REQ-KER-005 启动组合与 preset 无关`；`packages/core/test/tool-bus.test.ts` · `REQ-DP-003 preset 收窄 tools/list 且在 PDP 之后拒绝未启用的工具`（断言 PDP 输入不变）；`packages/core/test/presets/capabilities.test.ts` · `NFR-UPG-001 preset 只按能力分支`；依赖规则 `presets-no-kernel-dsh` 自测（`tools/stack/test/dependency-rules.test.ts`） |
| AC5 | `packages/core/test/workspace.test.ts` · `REQ-MEM-001 四级指令合计超过预算即拒绝建会话`、`REQ-MEM-001 四级合计保留安全余量`、`REQ-MEM-001 preset 说明去掉行首井号`、`REQ-MEM-001 preset 目录内容寻址且恢复时核对杂凑`、`REQ-SES-005 preset 目录清理跳过新建目录且不依赖 workspace_alias` |
| AC6 | `apps/data-plane/test/trial-session.test.ts` · `NFR-SEC-001 试跑实例与会话种类不一致即拒绝`、`REQ-FAC-002 试跑会话写不执行且无待办`（含写类工具判为允许一格）、`REQ-FAC-002 试跑会话内置工具登记完整`、`REQ-FAC-002 试跑按作者本人权限取数`；`apps/server/test/trial.isolation.test.ts` · `REQ-FAC-002 试跑会话只在试跑实例上`、`REQ-FAC-002 草稿与空间不符或作者失去角色时试跑 404`、`REQ-FAC-002 作者失去角色后试跑会话被关闭`、`REQ-FAC-002 会话行不保存草稿标题`、`REQ-FAC-002 试跑实例崩溃不影响空间实例`、`REQ-FAC-002 试跑会话不进记忆抽取与反馈`、`REQ-FAC-002 删除草稿关闭其试跑会话`；`packages/core/test/runtime-pool.test.ts` · `REQ-FAC-002 试跑池上限与空闲停止` |
| AC7 | `apps/server/test/eval-run.isolation.test.ts` · `REQ-EVL-001 评测被测对象可为发布版本或本人草稿`、`REQ-FAC-002 草稿评测运行对他人不可见`、`REQ-FAC-002 草稿与空间不符或作者失去角色时评测 404` |
| AC8 | `apps/server/test/presets-submit.isolation.test.ts` · `NFR-SEC-004 监督复核否决的说明不能提交`、`NFR-SEC-004 复核不可用时提交 503 且状态不变`、`REQ-FAC-003 监督结论不能代替人工审核`；`apps/model-gateway/test/review-preset.test.ts` · `NFR-SEC-004 pr1 输出不合格按不可用处理` |
| AC9 | `apps/server/test/presets-review.isolation.test.ts` · `REQ-FAC-001 作者不能审核自己的草稿`、`REQ-FAC-001 单负责人空间由租户管理员审核并审计`、`REQ-FAC-001 批准须带与提交一致的杂凑`、`REQ-FAC-001 并发批准与撤回按行锁串行`、`REQ-FAC-001 发布版本不可变`、`REQ-TEN-004 空间配置 presets 字段被忽略` |
| AC10 | `apps/server/test/presets-retire.isolation.test.ts` · `NFR-SEC-001 停用后不能再建会话`、`NFR-SEC-001 停用并结束使用中的会话`、`NFR-SEC-001 停用与建会话并发时不激活会话`、`NFR-SEC-001 停用后 server 崩溃，清扫器仍关闭会话` |
| AC11 | `apps/workbench/test/NewSessionDialog.test.tsx` · `REQ-CH-001 新建会话对话框列出空间 preset`（含置灰与列表失败）；`apps/workbench/test/approvals.test.tsx` · `REQ-CH-001 preset 会话的待办卡片显示 agent 与版本`；`apps/server/test/sessions-preset.isolation.test.ts` · `REQ-SES-007 会话绑定建会话时的发布版本`、`REQ-SES-007 列表不含草稿与已停用 preset` |
| AC12 | `apps/server/test/executors-preset.isolation.test.ts` · `REQ-KER-003 执行者不读入 preset 说明层`、`REQ-KER-003 执行者继承 preset 工具收窄并使用 preset 执行模型` |
| AC13 | `apps/server/test/presets-audit.isolation.test.ts` · `NFR-SEC-003 preset 操作的审计失败即拒绝`、`REQ-AUD-001 preset 审计不含说明正文` |
| AC14 | `packages/db/test/presets.isolation.test.ts` · `NFR-PRIV-003 成员删除覆盖 preset 草稿与人员列`、`REQ-FAC-001 发布版本不可变触发器拒绝更新内容列`、`REQ-FAC-002 会话 preset 快照不可改`、`NFR-SEC-001 end_sessions_requested 只能由假变真`；完整性测试 `NFR-PRIV-003 每张带 tenant_id 的表与每个 L2 / L3 明文列都有下线动作`（规格 032，自动覆盖） |
| AC15 | 冒烟 `presetCheck`；`e2e/browser/presets.spec.ts` |

## 验证方式

- `pnpm check`：lint、依赖边界（新增 `presets-no-kernel-dsh`；`artifacts-readers` 仍禁止内核侧模块，`apps/server/src/presets/template.ts` 是 preset 模块中唯一引用产物读取函数的文件）、类型检查、单元测试、文档门禁。
- `pnpm test:contract`：新增 REQ-KER-009 用例；kernel-dsh 的启动组合用例；新能力字段在假内核与方言中的声明。
- `pnpm test:isolation`：可见性矩阵、试跑一致性核对、审核、停用、审计、删除权。
- `pnpm stack:up && pnpm stack:smoke`：`presetCheck`；`pnpm e2e`：`presets.spec.ts`。
- 审查：`security-reviewer`（滥用分析、`pr1`、试跑数据访问、可见性）、`kernel-boundary-reviewer`（第 4 节）、`docs-consistency-reviewer`（批准闸门）。

## 修订记录

- 2026-11-16 初稿（draft）。
- 2026-11-16 按安全审查（1 高 3 中 7 低）与文档审查（6 项）修订：
  - 高 H1：执行模型只在空间已配置时可设，preset 不能启用委派；五个入口都检查（第 2 节）；
  - 中 M1：模型按角色判定（第 2 节）；
  - 中 M2：`resolveDraftForUse` 绑定草稿空间与 `preset.author`，不符 404；作者失去角色即关闭试跑会话（第 5、6 节）；
  - 中 M3：激活事务 `for share` 复核 preset 状态；`end_sessions_requested` 与 `PresetRetirementSweeper`（第 7、8 节）；
  - 低项：预算余量 `PRESET_BUDGET_MARGIN_BYTES`（第 4.2 节）；E1(f) 冲突样本与 E1 硬闸门（第 13 节）；去掉行首 `#`（第 4.1 节）；目录清理跳过 10 分钟内的目录（第 4.1 节）；试跑写跳过按 `write` 类别或 `needs_approval`（第 5 节）；会话行不存草稿标题、删去 `sessions.preset_title`（第 5 节、数据改动）；待办卡片显示 agent 与版本（第 8 节）；产物导入一次读取并在审核页标为模型生成（第 7 节）；
  - 文档 1：ADR-0041 增修 ADR-0017；规格 009 加入同步清单；
  - 文档 2：ADR-0041 的 ADR-0038 条目逐项对应规格 033 AC9 处理顺序的替代；
  - 文档 3：原因 `preset` 由工具总线在 PDP 之后产生（第 4.3 节）；规格 017 加入同步清单；
  - 文档 4：恢复与清理以（成员, `preset_hash`）定位；别名密钥 K 的来源；规格 026 已实施时 `workspace_alias` 约束的修改（第 4.1 节）；
  - 文档 5：不可变触发器与快照的命名测试（AC14）；
  - 文档 6：接触面清单 #10 / #6 的同步，`perSessionModel` 目前为必需能力（第 4.5 节、同步清单）。
- 2026-11-16（复审通过后，协调者）：停用清扫器改为经定义者函数 `preset_sweep_tenants()` 取得租户列表、逐租户设置上下文查询，不使用绕过 RLS 的角色。
