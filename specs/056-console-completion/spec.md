---
status: approved (autonomous, 2026-11-28；原型期，用户要求补全古珀控制面)
spec: 056-console-completion
requirements: [REQ-CH-009, REQ-CH-002, REQ-TEN-002, REQ-PLG-003, REQ-DP-009, REQ-MOD-002, REQ-KB-002, REQ-KB-003, REQ-MEM-001, REQ-MEM-002, REQ-MEM-003, REQ-FAC-001, REQ-EVL-001, REQ-EVL-002, REQ-ART-001, REQ-APR-001, REQ-SES-008, REQ-SES-010]
roadmap-step: 原型期（古珀控制面补全）
---

# 古珀控制面补全：架构图中 12 个模块在管理控制台里都能看到、能用

## 目标

架构图"古珀控制面"有 12 个模块（下表）。控制台（`apps/workbench/src/console`，`#/console/*`）已经做完的是规格 007 / 045 / 048 / 054 的治理页面；知识库、记忆、评测、产物（路线图 5.2 / 5.3 / 5.4 / 6.1，仍为 `todo`）完全没有，审批、运行时池、数据权限、插件权限只有零散页面。本规格以**最简单方案**把 12 个模块都做到"演示时看得到、点得动、真的生效"，安全加固与完整规格（031 / 032 / 033 / 035）的其余部分推后（原型期第 1 条）。

硬规则照旧：只用合成数据；DSH 原样不动、不读 `DSH_HOME`；出域只经模型网关；新表带 `tenant_id` + RLS、只经仓储层；先写迁移与 `docs/04-api` YAML 再写代码；审计写入失败即拒绝该次写操作。

## 现状盘点（2026-11-28，提交 dee0200）

| # | 模块 | 现状 | 证据 |
|---|---|---|---|
| 1 | 组织 · 空间 · 成员（多租户 · RBAC） | 已实现可用 | `console/MembersPage.tsx`、`SpacesPage.tsx`、`members/MemberSpaces.tsx`、`platform/pages.tsx`（`TenantsPage`）、`PermissionsPage.tsx`；`internal.yaml` `/api/admin/members*`、`/api/admin/spaces*`、`/api/admin/tenants`；迁移 0001 |
| 2 | 数据权限策略（用途 · 范围 · 级别） | 部分：临时授权可收回；用途 × 级别策略是 core 常量，控制台看不到 | `GrantsPage.tsx`（`/api/space-grants*`，规格 017）；`packages/core/src/access-policy.ts`（`ACCESS_POLICY`，改动须安全审查）；空间用途在空间页 |
| 3 | 插件权限（工具白名单 × 角色） | 部分：数据插件按安装的角色上限 / 空间收窄、空间禁用、本地工具开关；没有逐工具 × 角色，也没有总览 | `data/SpaceDataPlugins.tsx`、`data/DataPluginDetail.tsx`、`installs/InstallsPage.tsx`；迁移 0028 `data_plugin_space_roles`；PEP 在 `packages/core/src/tool-bus.ts` |
| 4 | 插件 · 连接器注册（签名 · 版本 · 分发） | 已实现可用（签名以归档杂凑 + 完整性值 + 审核替代，ADR-0047） | `market/*`、`installs/InstallsPage.tsx`、`PluginsPage.tsx`（连接器）、`data/DataSourcesPage.tsx`、`platform/PackageDecisionsPage.tsx`；`internal.yaml` `market` 标签 |
| 5 | 模型注册与路由（本地 / 云端 · 密钥） | 已实现可用 | `ModelsPage.tsx`（目录、出域开关、空间路由）+ `settings/ModelProviders.tsx`（规格 054）；`model-providers.yaml`；迁移 0051 / 0054 |
| 6 | 知识库管理（入库 · 版本 · 出处） | 未实现 | 无表、无接口、无页面；路线图 5.1 / 5.2 `todo` |
| 7 | Agent 工厂（自建 → 生成 preset） | 已实现可用 | 工作台 `factory/FactoryPage.tsx`、`settings/AgentPresets.tsx`；控制台 `PresetsPage.tsx`（"Agent 审核"：审核、退回、下线）；`/api/me/preset-drafts*`、`/api/spaces/{id}/preset-reviews*`；迁移 0021；路线图 6.2 `done` |
| 8 | 评测与反馈（评测集 · 回归 · 点评） | 未实现：点赞 / 点踩只存在浏览器 `localStorage` | `components/Timeline.tsx`（`gl-feedback:` 键）；路线图 6.1 `todo` |
| 9 | 产物中心（沉淀 · 审核 · 发布） | 未实现 | 路线图 5.4 `todo` |
| 10 | 记忆管理（四个范围 · 确认 · 删除） | 部分：租户 / 空间 / 成员三级"偏好与约定"文本（渲染为 AGENTS.md）有接口，控制台没有编辑页；没有条目、候选确认与对象记忆 | `/api/instructions/{scope}/{scopeId}`（`instruction_texts`，迁移 0003）；渲染在 `packages/core/src/workspace.ts` `texts()` |
| 11 | 审批与人工确认（写回 · 紧急访问 · 提问） | 部分：紧急访问与访问授权有控制台页；写回 / 提问待办只在成员本人的工作台待办中，管理员无总览 | `BreakGlassPage.tsx`、`GrantsPage.tsx`；工作台 `components/ApprovalList.tsx`；`/api/approvals`（只本人）；迁移 0005 |
| 12 | 运行时池与版本（实例 · patch · DSH 版本） | 部分：实例列表 / 停止 / 重启 / 名额、按空间切内核版本；看不到能力与古灵下发给实例的配置（patch） | `InstancesPage.tsx`、`SpacesPage.tsx`（内核版本下拉）；`/api/admin/instances*`、`/api/admin/kernels`、`/api/admin/spaces/{id}/kernel` |

## 优先级（原型期）

- **P0（本规格必做，演示要看起来完整且真的能用）**：控制面总览页与 12 模块导航；数据权限策略只读页；插件权限总览；审批总览；运行时与版本页（能力 + patch 摘要）；知识库（入库、版本、出处、检索试用）；记忆条目（租户 / 空间范围、候选确认、删除、渲染进 AGENTS.md）；评测（评测集、对模型跑、通过率、与上次比较）；反馈落库与控制台点评列表；产物（工作台"沉淀为产物"、控制台审核、发布）。
- **P1（本规格范围内、P0 之后做）**：数据插件逐工具 × 角色白名单（PEP 生效，须安全审查）；智能体检索知识库的 `kb_search` 工具（须安全审查）；成员在工作台"设置 › 我的记忆"管理个人记忆并建议空间记忆；工作台查看已发布产物；评测会话不出现在会话列表。
- **P2（不在本规格，记待办）**：用途 × 级别策略可编辑；嵌入 / 向量 / 重排与文档解析（规格 030 / 031）；对象记忆（句柄 + 加密）与会话后自动抽取候选（规格 032）；L2 明文列改信封加密；评判模型与留出集（规格 035）；审计"类别"筛选增加新类别；产物版本与复用为 skill。

## 各模块范围（最简单方案优先）

**1 组织 · 空间 · 成员**：沿用现有页面，不改。只调整菜单分组（见"导航"）。

**2 数据权限策略**：新只读页"数据权限策略"：表格列出当前策略版本、每个用途（临床 / 质控 / 科研）的可见级别上限、执行者上限、写操作决定、句柄参数、可否紧急访问、可否显示真实值；下方"空间用途"列出每个空间的用途与级别下限（来自既有空间列表）；"访问授权"作为页内标签复用 `GrantsPage`。数据来自新接口 `GET /api/admin/access-policy`（server 直接序列化 `ACCESS_POLICY`，不新建表）。**不提供编辑**（改策略须安全审查，P2）。

**3 插件权限**：新页"插件权限"：选一个空间，矩阵 = 该空间生效的插件（市场安装 + 数据插件 + 连接器插件）× 列（安装范围、空间禁用、角色上限、本空间收窄、生效角色、已确认工具及级别 / 用途、本地工具开关）。数据由新只读接口 `GET /api/admin/plugin-permissions?spaceId=` 在 server 汇总既有仓储；行内操作跳转到既有写入口（空间禁用、收窄、空间配置），不新增 P0 写接口。P1：数据插件**逐工具**角色白名单——迁移 0056 `data_tool_role_rules`，`PUT /api/admin/data-plugins/{installId}/tools/{server}/{tool}/roles`，只能在安装的角色上限内收窄；PEP（`tool-bus.ts` 数据插件分支）在既有生效角色之后再按工具过滤，不确定即拒绝；须安全审查与隔离测试。

**4 插件 · 连接器注册**、**5 模型注册与路由**、**7 Agent 工厂**：已实现，不改功能；菜单改名归组（"Agent 审核"并入"Agent 与质量"组）。

**6 知识库**（迁移 0057）：
- 按空间的知识库：文档（标题、级别 L0–L2；**拒绝 L3**）、版本（上传新版本后旧版本退出检索、仍可查看）、片段（按空行切段，每段带文档、版本、段号、字符偏移、所在标题——即"出处"）。
- 入库只接受 UTF-8 文本 / Markdown（≤ 1 MB，粘贴或上传），写入前过 `sensitiveFindings`（命中即拒绝，提示只用合成数据）。不做 PDF 解析、嵌入与向量（P2）。
- 检索：关键词检索（按空白与中文二元切词后 `ILIKE` 计分，取前 10），控制台"检索试用"显示命中片段与出处。
- 权限：租户管理员管全部空间，空间负责人管自己负责的空间；空间成员只经 P1 的 `kb_search` 读取。审计 `kb.document-created` / `kb.version-added` / `kb.document-retired`（只记 id、标题杂凑、级别、片段数）。
- P1 `kb_search`：data-plane 内置工具（与 `ask_user` 同处，`apps/data-plane/src/catalog.ts`），读操作，级别取片段级别，经工具总线 PEP（可能出域的会话按既有规则过滤）；`guling_dataplane` 只读授权。

**10 记忆管理**（迁移 0058）：
- 四个范围显示为四个标签：**租户**、**空间**、**成员**、**对象**。
- 条目表 `memory_items`：范围（tenant / space / member）、范围 id、内容（≤ 500 字，L1，写入与渲染时都过 `sensitiveFindings`，与偏好文本同一规则——它会进入可能出域的上下文）、状态（`candidate` / `confirmed`）、来源（`manual` / `suggested`）、提出人、确认人、时间。
- 确认：租户管理员确认租户范围候选，空间负责人（或租户管理员）确认空间范围候选；提出人不能确认自己的候选；拒绝即删除。管理员 / 负责人直接添加的条目为 `confirmed`。删除为硬删除，下一次新建会话即不再出现。
- 生效：`workspace.ts` 渲染 AGENTS.md 时，在各范围的偏好文本后追加该范围已确认的条目（"## 记忆"小节，逐条一行）；超长或命中规则即拒绝新建会话（沿用 `instructions.render-refused`）。
- 控制台"记忆管理"另提供租户 / 空间"偏好与约定"文本的编辑框（复用既有 `/api/instructions`）。**成员**标签只显示每位成员的条目数（不显示内容）；**对象**标签说明"对象记忆需实体句柄与加密存储，未开放"（P2）。
- 候选来源：P0 由成员在控制台外经接口提出（演示种子生成两条），P1 在工作台"设置 › 我的记忆"中管理个人记忆并"建议为空间记忆"。
- 审计 `memory.created` / `confirmed` / `rejected` / `updated` / `deleted`（只记 id、范围、内容杂凑）。

**8 评测与反馈**（迁移 0059）：
- 评测集（按空间，名称 + 用例列表；用例 = 输入提示 + 规则：`mustInclude[]`、`mustNotInclude[]`、可选 `regex`），最多 50 条用例；内容由管理员填写，只用合成数据。
- 运行：选择评测集与被测对象（模型名或空间 preset，缺省为空间默认），server 后台逐条**以发起人身份在该空间新建会话、发送用例、等回合结束取最后一条助手回复**（复用既有会话服务与事件流，不新增出域通道），按规则判定通过 / 失败，记录每条结果与回复摘要（前 2000 字）；单条超时 120 秒判失败；同一租户同时只跑一个运行；运行结束关闭这些会话。
- 回归：运行详情显示通过率，并与同一评测集的上一次已完成运行逐条对比（新失败 / 新通过）。
- 反馈：把工作台已有的点赞 / 点踩与意见从 `localStorage` 改为落库（`message_feedback`：会话、轮次、评分、意见 ≤ 500 字），只本人可改；控制台"评测与反馈 › 点评"按空间列出（会话 id 前 8 位、评分、意见、时间、成员），空间负责人与租户管理员可见。
- 审计 `eval.set-*`、`eval.run-started` / `eval.run-finished`、`feedback.recorded`。

**9 产物中心**（迁移 0060）：
- 沉淀：工作台每条助手回复的操作栏加"沉淀为产物"：填标题、选发布范围（本人 / 空间 / 租户），内容为该回复的文本（server 按会话 + 轮次从事件中取，校验会话属于调用者，不信任客户端内容）；内容过 `sensitiveFindings`，命中即拒绝。
- 状态：`draft`（本人可见）→ 申请发布 `pending` → `published` / `rejected`；发布后作者可撤回 `withdrawn`。范围为"本人"的直接 `published`。
- 审核：空间范围由该空间负责人、租户范围由租户管理员审核；作者不能审核自己的产物。控制台"产物中心"：待审核、已发布、全部（含来源会话、所用模型、作者、时间），内容按纯文本 / 受限 Markdown（`components/SafeMarkdown.tsx`）显示。
- P1：工作台侧栏"产物"列出本人可见的已发布产物。
- 审计 `artifact.created` / `submitted` / `approved` / `rejected` / `withdrawn`。

**11 审批与人工确认**：新页"审批与人工确认"，三个标签：**写回与提问**（新只读接口 `GET /api/admin/approvals?status=&spaceId=`：租户管理员看本租户全部，空间负责人看自己负责的空间；只给类型、状态、空间、成员、创建 / 到期 / 决定时间、是否逾期，**不给标题、问题与答复**；顶部按状态计数）、**紧急访问**（嵌入既有 `BreakGlassPage`）、**访问授权**（嵌入既有 `GrantsPage`）。决定仍由本人在工作台待办中完成（不改 REQ-APR 的处理人）。

**12 运行时池与版本**：新页"运行时与版本"，三个标签：**实例**（嵌入既有 `InstancesPage`）；**DSH 版本**（新只读接口 `GET /api/admin/runtime`：可选版本、生产版本、每个版本的 `KernelCapabilities`（来自 kernel-port，按能力名列出，不按版本号分支）、每个空间当前版本与实例数；切换版本复用既有 `PUT /api/admin/spaces/{id}/kernel`）；**下发配置（patch）**（新只读接口 `GET /api/admin/spaces/{spaceId}/kernel-profile`：古灵为该空间生成的内核配置摘要——内核版本、启用的能力、插件行名称、模型名称、AGENTS.md 各层是否有内容及字数；由 `SessionConfig.profileFor` 计算，**从不读取 `DSH_HOME` 或 DSH 写出的任何文件**）。

## 导航

一个控制台，菜单按模块分组（显示规则仍是"只是显示，每个请求由 server 判定"；既有页面键与标签不改，e2e 依赖它们；新页面键加入 `route.ts` 白名单）：

| 分组 | 菜单项（新增加粗） | 模块 |
|---|---|---|
| 总览 | **控制面总览**（`overview`，缺省落点） | 全部 |
| 组织 · 空间 · 成员 | 成员、空间 / 我负责的空间、权限说明 | 1 |
| 数据与插件权限 | **数据权限策略**（`data-policy`）、访问授权、**插件权限**（`plugin-permissions`）、空间数据插件 | 2、3 |
| 插件 · 连接器注册 | 市场审核、已安装插件、平台市场开放、连接器插件、数据插件、数据源 | 4 |
| 模型 | 模型目录 | 5 |
| 知识与记忆 | **知识库**（`knowledge`）、**记忆管理**（`memory`） | 6、10 |
| Agent 与质量 | Agent 审核、**评测与反馈**（`evaluation`）、**产物中心**（`artifacts`） | 7、8、9 |
| 审批与运行 | **审批与人工确认**（`approvals`）、紧急访问、**运行时与版本**（`runtime`）、个人实例与名额 | 11、12 |
| 其他 | 租户设置、审计 | — |
| 平台 | 不变 | — |

"控制面总览"：12 张卡片（模块名、子项、状态、一两个实时计数、跳转），计数在浏览器由各模块既有的列表接口组合（如待审版本数、待办逾期数、实例数、知识库文档数、待确认记忆数、最近评测通过率、待审产物数）；任一读取失败该卡片显示"读取失败"，不显示 0。可见性：新页面对租户管理员可见；知识库、记忆、评测、产物、插件权限、审批、运行时对空间负责人可见（只含其负责的空间）；数据权限策略对租户管理员、空间负责人、审计员可见。

## 接口与迁移

| 包 | YAML（新文件，server 以 `registerOpenApi(loadOpenApi('<名>'))` 注册） | 迁移 |
|---|---|---|
| A | `docs/04-api/openapi/console-governance.yaml`：`GET /api/admin/access-policy`、`GET /api/admin/plugin-permissions`、`GET /api/admin/approvals`、`GET /api/admin/runtime`、`GET /api/admin/spaces/{spaceId}/kernel-profile`；P1 `PUT /api/admin/data-plugins/{installId}/tools/{server}/{tool}/roles` | 0056（P1：`data_tool_role_rules`） |
| B | `knowledge.yaml`：`GET/POST /api/admin/spaces/{spaceId}/kb/documents`、`GET/DELETE /api/admin/kb/documents/{documentId}`、`POST /api/admin/kb/documents/{documentId}/versions`、`GET /api/admin/kb/versions/{versionId}/chunks`、`POST /api/admin/spaces/{spaceId}/kb/search` | 0057：`kb_documents`、`kb_versions`、`kb_chunks` |
| C | `memory.yaml`：`GET/POST /api/memory`、`PATCH/DELETE /api/memory/{itemId}`、`POST /api/memory/{itemId}/confirm`、`POST /api/memory/{itemId}/reject`、`GET /api/admin/memory/summary` | 0058：`memory_items` |
| D | `evaluation.yaml`：`GET/POST /api/admin/spaces/{spaceId}/eval-sets`、`GET/PUT/DELETE /api/admin/eval-sets/{setId}`、`GET/POST /api/admin/eval-sets/{setId}/runs`、`GET /api/admin/eval-runs/{runId}`、`PUT/DELETE /api/sessions/{sessionId}/feedback/{seq}`、`GET /api/sessions/{sessionId}/feedback`、`GET /api/admin/feedback`；`artifacts.yaml`：`GET/POST /api/artifacts`、`GET /api/artifacts/{artifactId}`、`POST /api/artifacts/{artifactId}/submit` / `approve` / `reject` / `withdraw`、`GET /api/admin/artifacts` | 0059：`eval_sets`、`eval_cases`、`eval_runs`、`eval_results`、`message_feedback`；0060：`artifacts` |

每个操作带 `x-req` 与 `x-authz`，对外错误码登记（`invalid`、`not-found`、`forbidden`、`sensitive-content`、`level-too-high`、`self-review`、`eval-busy`、`audit-unavailable`）。每张新表：`tenant_id` + 外键到 `spaces` / `members`、`enable` + `force row level security`、`tenant_isolation` 策略、只授予 `guling_app`（B 的 P1 另给 `guling_dataplane` 只读）；每列注释 `L<n> 加密:否 …`。原型期明文的 L2 列（`kb_chunks.text`、`kb_versions.content`、`eval_cases.prompt`、`eval_results.reply_excerpt`、`message_feedback.comment`、`artifacts.content`）在注释中写"原型期明文，只用合成数据，上线前改信封加密"；`memory_items.content` 为 L1（写入前检测）。

复用的组件：`sensitiveFindings`（core）、审计写入与"审计失败即拒绝"（core `audit.ts`）、`attempt()` / 读取错误重试（`console/shared.tsx`）、`displayText` / `escapeInvisible`（`text/invisible.ts`）、`SafeMarkdown`、既有会话服务与事件流（评测）、`SessionConfig.profileFor`（patch 摘要）、kernel-port `KernelCapabilities`。

## 工作包（4 个，可并行）

共同约束：只改本包"拥有"的文件；每包在 core / db / server / workbench 中**新建自己的文件**；不跑本机 Docker、不部署（部署由协调者在集成后征得用户同意执行）；提交说明写验证方式与跳过的检查（`pnpm db:docs` 需数据库，待部署时补跑）。

**共享文件（并行期间只归 A 所有，其他包不得修改）**：`apps/workbench/src/console/ConsoleApp.tsx`、`console/route.ts`、`apps/workbench/test/console/console-shell.test.tsx`、`apps/server/src/app.ts`（`AppDeps` 与 `registerOpenApi` 行）、`apps/server/src/composition.ts`、`apps/server/test/stubs.ts`、`packages/core/src/index.ts`、`packages/db/src/index.ts`、`packages/contracts/src/index.ts`、`packages/contracts/src/permission-matrix.ts`、`packages/db/test/encryption-coverage.isolation.test.ts`、`tools/stack/src/demo-seed.ts`、`docs/06-roadmap/*`。B / C / D 在交付报告中给出**集成片段**（要导出的符号、`AppDeps` 字段、`registerOpenApi` 行、组合根构造、菜单项与页面组件、L2 明文例外列、演示种子函数名），由 A（或协调者）在**集成步骤**中一次应用；B / C / D 的 server 测试自行以 fastify + `registerOpenApi` 构造，不依赖 `buildApp`；core 测试以相对路径导入。`pnpm gen:contracts` 生成的 `packages/contracts/src/generated/<新 yaml>.ts` 归各自的包。

| 包 | 模块 | 拥有的文件 / 区域 | 迁移 | YAML | 测试 | 测试服务器上怎么验证 |
|---|---|---|---|---|---|---|
| **A 外壳与治理总览** | 1、2、3、4/5/7 归组、11、12 + 导航 + 集成 | 上列共享文件；新建 `console/OverviewPage.tsx`、`console/governance/*`（`DataPolicyPage`、`PluginPermissionsPage`、`ApprovalsPage`、`RuntimePage`）、`api/governance.ts`；server `handlers/console-governance.ts`；core `console-governance.ts`；db `console-governance.ts`；P1：`packages/core/src/tool-bus.ts` 数据插件分支、`packages/core/src/data-plugins/*`、`packages/db/src/data-plugins.ts` | 0056 | `console-governance.yaml` | core（策略序列化、审批总览只含元数据且按负责空间过滤、patch 摘要不含 `DSH_HOME` 路径）；server 路由（401 / 403 / 空间负责人只见自己空间）；web（菜单分组、新路由白名单、总览卡片读取失败不显示 0、审批表无问题文本）；P1：PEP 逐工具拒绝 + 隔离测试；e2e `e2e/browser/console-governance.spec.ts` | 管理员登录 → 控制台缺省进入"控制面总览"，12 张卡片有计数；"数据权限策略"显示三种用途的级别；"插件权限"选空间看到矩阵；"审批与人工确认"看到医生会话中的写回待办（无问题文本）；"运行时与版本"看到能力表与某空间的 patch 摘要并切换版本 |
| **B 知识库** | 6 | 新建 core `knowledge/*`、db `knowledge.ts`、server `handlers/knowledge.ts`、workbench `console/knowledge/*`、`api/knowledge.ts`、`tools/stack/src/demo-seed-knowledge.ts`；P1：`apps/data-plane/src/catalog.ts` 与 data-plane 内新文件 | 0057 | `knowledge.yaml` | core（切段与出处偏移、L3 拒绝、敏感检测拒绝、新版本使旧版本退出检索、审计失败拒绝、空间负责人越权 404）；server 路由；web（上传、版本列表、检索结果显示出处）；P1：`kb_search` 经 PEP、可能出域会话的级别过滤；e2e `e2e/browser/knowledge.spec.ts` | 管理员在"知识库"给演示空间上传合成《门诊随访规范》.md → 片段列表带段号与标题 → 上传第 2 版后检索只命中第 2 版、第 1 版仍可查看 → 上传含合成身份证号的文本被拒 |
| **C 记忆管理** | 10 | 新建 core `memory/*`、db `memory.ts`、server `handlers/memory.ts`、workbench `console/memory/*`、`api/memory.ts`、`tools/stack/src/demo-seed-memory.ts`；修改 `packages/core/src/workspace.ts`（只限 `texts()` 与渲染追加"## 记忆"）；P1：`apps/workbench/src/settings/*` | 0058 | `memory.yaml` | core（范围与角色矩阵、提出人不能确认、删除后渲染不再含该条、渲染时敏感检测拒绝、审计失败拒绝）；server 路由；web（四个标签、成员标签只有计数、对象标签说明）；e2e `e2e/browser/memory.spec.ts` | 管理员在"记忆管理 › 空间"确认一条合成候选"本科室随访电话统一称'随访专线'" → 医生新建会话问"随访电话怎么称呼"，回复使用该说法 → 删除后新会话不再出现；"偏好与约定"文本可编辑保存 |
| **D 评测、反馈与产物** | 8、9 | 新建 core `evaluation/*`、`artifacts/*`，db `evaluation.ts`、`artifacts.ts`，server `handlers/evaluation.ts`、`handlers/artifacts.ts`、评测后台执行器（server 新文件），workbench `console/evaluation/*`、`console/artifacts/*`、`api/evaluation.ts`、`api/artifacts.ts`、`tools/stack/src/demo-seed-quality.ts`；修改 `apps/workbench/src/components/Timeline.tsx`（反馈改为调用接口、"沉淀为产物"按钮）；P1：`apps/workbench/src/shell/Sidebar.tsx` 与新"产物"面板、`packages/core/src/sessions.ts` 的会话列表过滤 | 0059、0060 | `evaluation.yaml`、`artifacts.yaml` | core（规则判定、与上次运行对比、同租户单运行、超时判失败；产物状态机、作者不能审核、范围可见性矩阵、内容从事件取而非客户端、敏感检测拒绝；审计失败拒绝）；server 路由；web（Timeline 反馈调用接口、沉淀对话框、评测详情的新失败标记、审核队列）；e2e `e2e/browser/evaluation.spec.ts`、`artifacts.spec.ts` | 管理员建 3 条用例的合成评测集 → 对空间默认模型运行 → 看到通过率与逐条结果，再跑一次看到与上次对比；医生点踩并写意见 → 控制台"点评"出现；医生把一条回复"沉淀为产物"（空间范围）→ 空间负责人在"产物中心"批准 → 出现在"已发布" |

**集成步骤（A 或协调者，在 B / C / D 合入后串行执行）**：应用各包的集成片段（导出、`AppDeps`、`registerOpenApi`、组合根、菜单项与页面、权限说明表新增行、L2 明文例外、演示种子调用）；总览卡片接上 B / C / D 的计数；跑 `pnpm check`、`pnpm test:isolation` 中新表的 RLS 用例；协调者征得用户同意后 `pnpm remote:redeploy`，在 http://121.41.217.86:18180/ 按上表逐包验证并补跑 `pnpm db:docs`；更新路线图与进展日志（"原型期：古珀控制面补全（规格 056）"）。

## 安全审查（原型期从简）

只对以下改动做一次安全审查：A 的 P1 逐工具角色白名单（权限 / PEP）；B 的 P1 `kb_search`（数据进入可能出域的会话）；C 的记忆渲染进 AGENTS.md（进入可能出域的上下文，必须过敏感检测、只 L1）。其余为只读汇总或复用既有路径，不另审。

## 不做（原型期）

用途 × 级别策略编辑；向量检索与文档解析；对象记忆与自动抽取；评判模型、留出集与发布闸门；产物版本、复用为 skill 与引用溯源的完整字段；审计类别筛选的新类别；L2 明文列加密（上线前必须完成，记入待办）。

## P1 实现记录（2026-11-29）

**数据插件逐工具 × 角色白名单**（迁移 0056）：`data_tool_role_rules` 按（安装、服务器、工具）记录角色，覆盖该安装的所有空间、跨版本保留；`roles` 为数组时与每个空间的角色上限 / 收窄求交（只能收窄），空数组即全部拒绝，`null` 删除规则（维持原行为）。数据面经 `data_tool_catalog`、显示复判经 `reveal_data_tool` 读到规则（两函数增加输出列 `tool_roles`）；规则变化推进目录代号使数据面缓存失效。PEP 在 `dataPreChecks` 中判定"同一个调用者角色同时在空间生效角色与工具规则中"，规则缺失或格式不对即拒绝；tools/list、tools/call、显示复判同一规则。写入 `PUT /api/admin/data-plugins/{installId}/tools/{server}/{tool}/roles` 只限租户管理员，角色须为本单位已定义的角色，审计 `data-tool.roles`（同一事务，失败即不生效）。控制台"插件权限"矩阵的"已确认工具"列显示工具规则与本空间生效角色，租户管理员可逐个工具"设置角色"。

**内置工具 `kb_search`**（迁移 0065，guling_dataplane 列级只读，不含 `kb_versions.content`）：参数只有 `query`（1–200 字）；空间与租户只取自已核验的会话凭据；只读启用中文档的当前版本，级别不高于该会话 PDP 判定的可见级别（临床 / 质控 L2、科研 L1、未知用途 L0；个人实例另按上限，域内标记过期时按 L2 工具拒绝）；执行者会话不可用；结果为带出处（文档、版本、段号、所在标题）的至多 5 段，先中和标记字符、丢弃命中敏感标识规则的片段、再经输入检查，审计 `tool.called` 写入失败即拒绝。未知的内置工具一律拒绝（不再当作 `ask_user`）；连接器名 `kb` 保留。试跑会话按 5.2 的计划正常执行 `kb_search`。

**有意的行为与待办**：`kb_search` 与 `ask_user` 一样是平台内置工具，不受空间工具白名单与预设收窄约束——空间内任何能新建会话的成员（含经访问授权进入者）都能检索本空间知识库中级别不高于其用途上限的文档（"空间成员只经 kb_search 读取"）。待办（P2）：空间配置增加"允许智能体检索知识库"开关；共享会话的检索限速（目前以 3 秒语句超时约束单次查询）。
