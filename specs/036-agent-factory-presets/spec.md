---
status: approved (autonomous, 2026-11-16)
spec: 036-agent-factory-presets
requirements: [REQ-FAC-001, REQ-FAC-002, REQ-KER-009, REQ-FAC-003, REQ-FAC-004, REQ-KER-003, REQ-KER-005, REQ-TEN-002, REQ-TEN-004, REQ-SES-005, REQ-SES-007, REQ-CH-001, REQ-CH-002, REQ-DP-003, REQ-DP-005, REQ-ART-001, REQ-EVL-001, REQ-MEM-001, REQ-EGR-001, REQ-AUD-001, NFR-SEC-001, NFR-SEC-003, NFR-SEC-004, NFR-PRIV-001, NFR-PRIV-003, NFR-UPG-001]
roadmap-step: 6.2
---

# Agent 工厂与草稿试跑：preset 按会话映射（说明层、工具收窄、按会话模型）、作者独享的草稿与试跑池、非作者审核后发布、工作台新建会话列出空间 preset

## 目标

- **REQ-FAC-001（可视化配置 agent）**：
  - 空间的开发者或负责人不写代码，填写角色说明、从本空间已开放的工具中勾选（含知识库检索 `kb_search`）、从可选模型中选择编排与执行模型，生成一个 **preset**；
  - preset 只能**收紧**会话：工具 ⊆ 空间开放的工具，模型不弱化出域属性。preset 不能改变 ADR-0014 的启动基线，也不能改变 PDP、用途、范围、出域、审批与审计。
- **REQ-FAC-002（草稿试跑）**：
  - 草稿只对作者可见可选（完成标准"草稿对他人不可见"）；
  - 试跑以作者本人的身份、角色与用途，经同一 PDP 取数；
  - 试跑会话不影响他人会话：只在**试跑池**实例上运行，写操作不执行。
- **REQ-KER-009（草稿 preset 热加载）**：
  - preset 不编译为 DSH patch，而是按会话映射为：工作目录下的第四级 AGENTS.md（说明层）、工具总线的按会话收窄、按会话选择模型；
  - 因此草稿与新发布的版本都能加入**运行中的**实例，不重启实例，也不影响该实例上已有的会话。实验 V4 的"patch 只在启动时生效"不再是障碍；
  - 草稿按策略只放在试跑池实例上。"不支持时退化为试跑实例"保留为能力不足时的形态（AC4）。
- **工作台新建会话列出空间 preset**（REQ-CH-001、REQ-SES-007）：对话框列出"默认"与本空间已发布的 preset，可查看说明全文；建会话时绑定当时的发布版本。
- **发布**：
  - 作者提交 → 自动检查（规则 + 本地监督复核，监督只能否决、不能放行）→ 非作者的空间负责人审核 → 发布为不可变的版本；
  - 空间负责人或租户管理员可随时**停用**，并可选择同时结束使用该 preset 的进行中会话；
  - 6.3 在此之上加入自动闸门（评测阈值、出域红队）、双人评审、灰度与回滚（见"与 6.3 / 6.4 的关系"）。
- **承接**前序规格指向 6.2 的条目（见"承接清单"），包括规格 033 的 R66（产物复用为模板）与规格 035 的 `subject.preset`。

依据：ADR-0002 / 0004（内核锁定与端口）、ADR-0003 / 0017（实例池与原地重启）、ADR-0010（会话凭据）、ADR-0012 / 0029（执行者）、ADR-0013（审批经工具总线）、ADR-0014（空间实例启动基线）、ADR-0016（审计链）、ADR-0018（工具总线）、ADR-0020 / 0027（模型网关、监督经网关）、ADR-0022（策略数据化）、ADR-0031（工作目录别名）、ADR-0036 / 0037 / 0038 / 0039（知识库、记忆、产物、代码执行）、ADR-0040（评测）。

本规格的架构决策见 [ADR-0041](../../docs/02-architecture/adr/0041-agent-factory-per-session-presets.md)（proposed）。

## 承接清单（指向 6.2 的条目）

| 来源 | 条目 | 处置 |
|---|---|---|
| 路线图 1.5、进展日志 2026-11-13 | REQ-KER-009 草稿热加载未在 V4 验证（"ACP profile 的 patch 仅启动时生效"） | preset 不走 patch，按会话映射。E1 在真实 DSH 上验证，契约用例锁定"加入运行中的实例且不影响已有会话"（AC4） |
| 规格 003 AC6 | 建会话的 `preset` 只记录，按 preset 选择在 6.2 生效 | 建会话时解析并绑定发布版本（AC11） |
| 规格 006 AC4、PRD-channel REQ-CH-001 注 | preset 选择器只有"默认"；按空间列出 preset 在 6.2 | 对话框列出本空间已发布的 preset（AC11） |
| 规格 007 AC4 / 不做、PRD-channel REQ-CH-002 注 | 空间配置的"可用 preset 集合"（名称列表）；preset 编辑器与草稿试跑、按空间 preset 下拉在 6.2 | 编辑器、试跑与审核在 Agent 工厂页面交付。空间配置的 `presets` 字段废弃，可用集合以已发布的 preset 为准，并由其版本记录版本化（AC9，REQ-TEN-004 注记） |
| 规格 010、PRD-data-plane REQ-DP-003 | "白名单写进 preset"已改为 `tools/list` 按会话过滤 + 每次调用 PDP 再校验 | preset 的工具集合在同一处按会话求交，只收紧，PDP 与策略表不变（AC4） |
| PRD-kernel REQ-KER-005 | 不安全能力"preset 无法重新开启" | preset 没有任何 patch 通路；kernel-dsh 删除预留的 preset 层参数，契约测试断言启动组合与 preset 无关（AC4） |
| 规格 033 AC9、R66（"R66 binds 6.2"） | 产物复用为模板或技能：`published`、无注入标记；进入 AGENTS.md 须过规格 032 AC2 的指令通道检查 | 只交付"从产物导入为说明模板"（AC3）：文本进入 preset 说明，按指令通道检查，提交时再经监督复核。不交付会话内的产物读取工具。DSH 技能保持禁用（"不做"） |
| 规格 035 目标、AC 与用户故事 | `subject.preset` 在 6.2 前只接受 `default`；开发者对草稿 preset 发起评测 | `subject.preset` 接受已发布名称与 `draft:<id>`；草稿评测的运行只对发起人可见，提交后对审核人可见（AC7） |
| 规格 035 R74、AC9 | 留出集被反复用于调 preset；6.3 闸门只用规则与人工标签 | 6.2 的发布不以评测判定为门槛，只把评测运行作为审核证据展示（不含 LLM 评判的门控含义）；闸门在 6.3 |
| arc42 05 / 06、术语表 `preset` / `patch` / `试跑实例` | "Agent 工厂生成 preset → 方言编译为 patch"；"试跑实例 = 带未评审插件代码的临时实例" | 改为按会话映射；本步的"试跑池"不带插件代码，与空间实例同一启动基线；带插件代码的试跑实例仍属 6.4（ADR-0041 修订说明） |
| ADR-0003 | "带新插件代码时临时起试跑实例" | 6.2 的 preset 不能带插件代码；试跑池复用规格 035 的 `pool` 路由维度。6.4 再加网络限制与插件代码 |

## 现状盘点

| 要求 | 已有 | 缺口 |
|---|---|---|
| 按会话的说明 | 三级 AGENTS.md（租户 / 空间 / 成员，ADR-0014），规格 032 渲染偏好记忆，每级 ≤ 16 KiB + 4 KiB，三级合计静态地小于方言 `maxBytes`（65,536） | 没有会话级的一层；业务代码不知道内核的指令总预算 |
| 按会话的工具集合 | `tools/list` 按会话过滤，PDP 按空间角色白名单判定（规格 010） | 没有"本会话只用这些工具"的收窄 |
| 按会话的模型 | 执行者按会话选模型（规格 024，`perSessionModel`）；根会话用 profile 默认模型 | 根会话不指定模型；profile 的模型列表只含空间路由 |
| 实例隔离 | 路由键 `(tenant, kernelVersion, profile)`；规格 035 增加 `pool` 维度（评测） | 没有草稿用的实例池 |
| 内核 patch 层 | `compilePatches` 预留了 preset 层（provider → preset → security） | 预留层从未使用；若启用，preset 可改动非安全层的 DSH 行 |
| preset 数据 | 空间配置 `presets: string[]`（无效果）；`sessions.preset`（只记录） | 没有内容、版本、草稿、审核 |
| 内容检查 | 规格 032 AC2 指令通道检查；规格 014 规则；规格 033 的检测视图；`/internal/review`（`doc-review` 令牌） | 角色说明本身就是指令，现有注入复核的问题不适用 |

## 设计原则

1. **只收紧，不放宽**：preset 的每一项都与空间配置求交或受其约束；任何检查不确定时拒绝。
2. **preset 是会话的属性，不是实例的属性**：同一实例上的会话可使用不同的 preset；preset 不产生 DSH patch。
3. **草稿属于作者本人**：他人一律得到"不存在"（404），包括空间负责人与租户管理员；审计员只见元数据。
4. **可见即可查**：已发布 preset 的说明全文对能进入该空间的成员可见（它本来就进入他们的会话上下文）。
5. **LLM 只能否决**：本地监督复核能阻止提交，不能代替人工审核；门控与发布判断不依赖 LLM 结论。
6. **业务代码只按能力分支**：按 `KernelCapabilities` 判断能否按会话选模型、指令预算是多少，不看 DSH 版本号。

## 用户故事

- 作为病区的开发者，我在"Agent 工厂"新建草稿"出院小结助手"：写 600 字的角色说明，从本空间开放的工具中勾选检验结果查询与 `kb_search`，编排模型选"域内 Qwen"。保存时页面提示"说明中疑似含手机号 1 处"，我删掉后保存成功。
- 作为该开发者，我点"试跑"，工作台打开一个标着"试跑（仅你可见）"的会话。我用自己的权限查询了一位患者的检验结果；agent 想下医嘱草稿时，时间线显示"试跑会话不执行写操作，未创建待办"。
- 作为该开发者，我对开放评测集 `ward-dev` 以草稿为被测对象发起评测，同空间的其他开发者在运行列表里看不到这个运行。
- 作为同空间的另一位开发者，我在 Agent 工厂里看不到他的草稿，按 id 访问也得到"不存在"；新建会话的下拉框里也没有它。
- 作为空间负责人，我收到"出院小结助手"的审核请求：看到说明全文、工具与模型、自动检查结论、与已发布版本的差异以及作者附上的评测运行。我批准后，它成为第 1 版，出现在全体成员的新建会话下拉框中。
- 作为医生，我新建会话时在下拉框选"出院小结助手"，展开"查看说明"读到全文；会话标题栏显示"出院小结助手 · 第 1 版"。
- 作为空间负责人，我接到反馈：某个 preset 引导成员"直接点同意"。我点"停用并结束使用中的会话"，下拉框立即不再出现它；正在使用它的 3 个会话收到"该 agent 已被空间负责人停用，本会话已结束"。审计里有 `preset.retired` 与 3 条 `session.closed`。

## 验收标准

### preset 的内容与约束

- **AC1 preset 字段与约束**（REQ-FAC-001、REQ-KER-005、REQ-DP-003）：
  - **字段**（草稿与发布版本相同）：
    - `name`：`^[a-z0-9][a-z0-9_-]{0,47}$`，不得为 `default`，空间内唯一（只在发布时占用，草稿不占用名称）；
    - `title` 1–40 码点；`description` 0–200 码点；
    - `instructions`：角色说明，0–8,192 UTF-8 字节；
    - `tools`：0–64 个工具总线名（`^[a-z][a-z0-9_-]{0,95}$`）；
    - `routes`：`{ orchestrator?, executor? }`，值为模型目录虚拟名或 `guling-default`；缺省取空间配置。
  - **工具**：每个工具名 ∈ 空间当前 `toolAllowlist` 所有角色的并集。保存、提交、批准时都检查，否则 400 `preset-tools-not-allowed`。运行时以会话成员的角色白名单与 preset 工具集合求交（AC4）。`ask_user` 等不受白名单管辖的平台工具不受 preset 影响。
  - **知识库**：一个空间一个知识库（规格 031），"选择知识库"即在 `tools` 中勾选 `kb_search`。
  - **模型（按角色判定，安全审查 M1）**：
    - `routes.orchestrator` ∈ {空间 `modelRoute.orchestrator`（未配置时为 `guling-default`）} ∪ {目录中解析为 `egress: false` 后端的模型}；
    - `routes.executor` ∈ {空间 `modelRoute.executor`} ∪ {域内模型}；
    - 可能出域的模型只能留在空间给它的那个角色上：空间的云端执行模型不能被提升为编排模型，反之亦然。preset 可以把任一角色改为域内模型。
    - 不符 → 400 `preset-route-not-allowed`。
  - **委派（安全审查 H1）**：空间未配置 `modelRoute.executor` 时，`routes.executor` 必须为空（400 `preset-route-not-allowed`）。preset 永远不能启用空间未启用的委派。
  - 模型与委派的检查在保存、提交、批准、建会话、试跑与发起评测时都执行；建会话、试跑与评测时不符 → 409 `preset-route-unavailable`。
  - **文本检查**（`title`、`description`、`instructions`、审核意见）：执行规格 032 AC2 的指令通道检查，在原文与规格 033 的检测视图上各做一次：
    - 拒绝 Unicode `Cf`、控制字符与非字符；
    - `sensitiveFindings` 为空，不含句柄形态、`⟦` / `⟧` 及规格 030 的同形字符；
    - 规格 014 规则检测无命中。
    任一不符 → 400 `preset-content-invalid`，给出中文原因与处数，不回显命中内容。
  - **禁止项**：preset 的结构中没有、也不接受下列内容（OpenAPI `additionalProperties: false`），且没有任何代码通路能产生它们：
    - DSH patch、行配置或 profile 片段；
    - 本地 bash / 文件 / `run_code` 工具、网络工具、技能、DSH 子 agent、目标、内置定时（`dsh-schedule`）、跨会话引用；
    - 额外的 MCP 挂载或插件代码；
    - 用途、数据范围、紧急访问、出域、审批、审计、记忆抽取等任何策略或开关；
    - 他人或其他级别的 AGENTS.md。
  - 测试：`REQ-FAC-001 preset 字段校验与上限`、`REQ-DP-003 preset 工具必须在空间白名单并集内`、`REQ-EGR-001 preset 模型按角色判定，云端模型不能换到空间保持域内的角色`（保存、建会话、试跑、评测四个入口各一格）、`REQ-KER-003 空间未配置执行模型时 preset 不能启用委派`（同四个入口）、`REQ-KER-005 preset 结构不接受 patch 与不安全能力`。

### 草稿

- **AC2 草稿与可见性**（REQ-FAC-002，完成标准）：
  - 本空间的 `developer` 或 `space_owner` 可新建草稿（新 preset，或基于某个已发布 preset 的修订）。两种角色只来自正式成员关系，临时授权不带它们（规格 017）。每位作者每空间草稿 ≤ 10 个（409 `preset-limit`）。
  - 草稿的读、改、删、试跑、评测、提交、撤回只对作者本人开放。其他任何人（含空间负责人、租户管理员、平台管理员）按 id 访问一律 404 `preset-not-found`，与不存在无法区分。
  - 草稿只在**提交后**对该草稿的审核人可见（AC9）。审计员只见审计元数据（草稿 id、内容杂凑、动作），不见内容。
  - 列表 `GET /api/me/preset-drafts` 只返回本人的草稿；空间 preset 列表、新建会话对话框、评测运行列表与对比、用量与反馈统计都不含他人草稿或其内容。
  - 草稿状态：`editing` → `submitted` →（批准）`published` /（退回）`editing`；`submitted` 时作者不能修改（409 `preset-draft-locked`），可撤回到 `editing`。
  - 测试：`REQ-FAC-002 草稿对他人不可见`（期望文件 `apps/server/test/fixtures/preset-visibility.json` 先写，覆盖设计第 10 节每一行与每个角色）。

- **AC3 从产物导入为说明模板**（REQ-ART-001、REQ-DP-005、R66）：
  - 作者在草稿中选择一个产物"导入为说明"。该产物须同时满足：
    - 作者按规格 033 AC6 能看到它；
    - 状态为 `published`；
    - 范围为 `space` 或 `tenant`（本人范围的产物不能复用）；
    - `injection_flags = 0`；
    - 级别 ≤ L1。
    否则 409 `preset-template-not-allowed`（中文原因）。
  - 条件检查与正文复制用同一次读取（同一条语句取状态、范围、标记、级别与正文密文，并在写草稿的同一事务中 `for share`），不存在"检查后、复制前"的窗口。
  - 正文复制进 `instructions`（超过 8,192 字节即 409，不截断），之后照常执行 AC1 的文本检查。审核页把这段文本标为"来自产物（模型生成）"，并给出来源版本（作者修改过的部分按差异显示）。草稿记录来源 `{ artifactId, seriesId, version, contentHash }`。审计 `preset.template-imported`；读取 `space` / `tenant` 产物照常写规格 033 的 `artifact.viewed`。
  - 来源产物之后被撤回、删除或取代时，引用它的草稿与已发布版本在审核页和 preset 详情中显示"来源产物已撤回 / 已删除"。不自动停用（R85）。
  - 测试：`REQ-ART-001 只有已发布、无注入标记且 ≤ L1 的产物可导入为说明`、`REQ-DP-005 导入的产物文本经指令通道检查`。

### 内核映射

- **AC4 按会话映射，不产生 patch**（REQ-KER-009、REQ-KER-005、NFR-UPG-001）：
  - **说明层**：使用 preset 的根会话，工作目录为成员目录下的一级子目录 `<aT>/<aS>/<aM>/p<aP>`，其中写入 `AGENTS.md`（固定标题 + 说明，设计第 4 节）。`aP` 由内容杂凑经工作目录别名算法得出（规格 026 第 6.5 节，段类型 `preset`），内容寻址、写后不变。内核按既有的 AGENTS.md 链读入四级。依赖既有的 `instructionFiles` 能力与 `perSessionWorkingDirectory`。
  - **工具收窄**：会话行快照 `preset_tools`。`tools/list` 只列出 PDP 不会直接拒绝且在 `preset_tools` 中的工具。调用时 PDP 的输入与函数都不变；PDP 判定为允许（或裁剪、转审批）之后，由工具总线再检查 `preset_tools`，不在其中即拒绝（原因代码 `preset`，"本 agent 未启用此工具"）。原因 `preset` 由工具总线产生，不是 PDP 的输出。
  - **模型**：建会话时，preset 的编排模型与 profile 默认模型不同，则以 `OpenSessionRequest.model` 指定；执行者使用 preset 的执行模型（AC12）。空间实例的 profile 模型列表 = 空间路由 ∪ 本空间全部活动 preset 的发布版本路由（去重、排序）。
  - **能力分支**（只看 `KernelCapabilities`，不看版本号）：
    - `perSessionModel` 为假时，路由与 profile 默认模型不同的 preset 不能用于建会话（409 `preset-route-unsupported`，对话框中置灰并说明原因）。注意：`perSessionModel` 目前仍在 `REQUIRED_CAPABILITIES` 中（规格 024 AC1 计划移除），因此这一分支今天不可达；保留它是为了规格 024 合入之后的退化形态，并用假内核测试覆盖；
    - 新增能力 `instructionBudgetBytes`（内核读入 AGENTS.md 链的总字节上限，由方言提供）。缺失时，`instructions` 非空的 preset 不能用于建会话（409 `preset-instructions-unsupported`）。
  - **无 patch 通路**：kernel-dsh 删除 `compilePatches` 的预留 preset 层参数。启动计划只由空间 profile 决定，preset 只经 profile 的模型列表影响路由键。契约测试断言：带与不带 preset 路由的 profile，`--dump-config` 中的禁用行完全相同，安全层仍是最后一层。
  - **热加载**（REQ-KER-009）：在一个运行中的实例上，会话 A（preset X）已在对话；再开会话 B（preset Y 或草稿）。实例不重启（启动计数不变）；A 之后每一轮在模型端收到的上下文含 X 的哨兵、不含 Y 的；B 含 Y、不含 X。在假内核与真实 DSH 上各跑一次，从模型端观察，不读 DSH_HOME。
  - 测试：`REQ-KER-009 preset 加入运行中的实例且不影响已有会话`（kernel-contract）、`REQ-KER-005 启动组合与 preset 无关`、`REQ-DP-003 preset 收窄 tools/list 且在 PDP 之后拒绝未启用的工具`、`NFR-UPG-001 preset 只按能力分支`（依赖规则：`packages/core/src/presets/` 不引用 `@guling/kernel-dsh` 与版本常量）。

- **AC5 指令预算与渲染**（REQ-MEM-001、NFR-PRIV-001）：
  - 建会话时（含试跑与评测）按顺序渲染租户、空间、成员三级（规格 032 AC5，不变）与 preset 层，计算四个文件的 UTF-8 字节合计。合计 > `instructionBudgetBytes − PRESET_BUDGET_MARGIN_BYTES`（安全余量，默认 4,096，覆盖内核可能附加的路径标注与分隔）→ 不建会话，409 `preset-instructions-over-budget`，中文提示"说明总长超过内核上限，请精简 preset 或偏好"，告警 `preset.over-budget`。不截断任何一级。
  - preset 层在渲染时重新执行 AC1 的文本检查（规则可能已更新）。不通过 → 409 `preset-content-blocked`，告警 `preset.render-blocked`。
  - 作者说明的每一行去掉行首 `#`（同规格 032 AC5），作者不能伪造固定标题或平台层级的标题。
  - preset 目录内容寻址：目录名由渲染后文件的杂凑（`sessions.preset_hash`）得出，同一路径从不写入不同内容。原子写入（同目录临时文件 + `rename`）。
  - 原地重启后恢复会话（规格 009）：以规格 036 自有的列定位文件（会话的租户、空间、成员 + `preset_hash`），不依赖规格 026 的 `workspace_alias`。文件存在且杂凑一致才恢复；文件缺失时，只在来源（发布版本或草稿）重新渲染后仍得到该杂凑时重写；否则该会话按中断处理（"preset 已变化，请新建会话"）。
  - 清理：server 维护任务删除没有活动会话使用的 preset 目录，同样以（租户, 空间, 成员, `preset_hash`）判断，并跳过修改时间在 10 分钟以内的目录（避免与正在建立的会话竞争）。
  - 测试：`REQ-MEM-001 四级指令合计超过预算即拒绝建会话`、`REQ-MEM-001 preset 目录内容寻址且恢复时核对杂凑`、`REQ-MEM-001 四级合计保留安全余量`、`REQ-MEM-001 preset 说明去掉行首井号`、`REQ-SES-005 preset 目录清理跳过新建目录且不依赖 workspace_alias`。

### 试跑

- **AC6 试跑会话**（REQ-FAC-002、REQ-FAC-004 的前置、NFR-SEC-001）：
  - `POST /api/sessions { spaceId, purpose, presetDraftId }`：只有草稿作者可用，草稿须为 `editing` 或 `submitted` 且通过 AC1 检查（含模型与委派规则）。会话行快照草稿 id、渲染杂凑、工具与路由（**不存草稿标题**；标题只在作者本人读取时由草稿表联查），之后修改草稿不影响已开的试跑会话。
  - **空间与角色绑定（安全审查 M2）**：要求 `draft.space_id = spaceId`，且调用者当前仍持有 `preset.author`（本空间正式成员关系中的 `developer` 或 `space_owner`）。任一不符 → 与"不存在"相同的 404 `preset-not-found`。
  - **作者失去角色**：成员角色变更或移出空间的事务中，把该成员在该空间的活动试跑会话置为待关闭，提交后关闭（吊销凭据）；工具总线对试跑会话每次调用都复核作者仍持有 `preset.author`，否则"身份校验失败"。清扫器（每 60 秒）兜底关闭遗漏的会话。
  - **身份与取数**：会话成员是作者本人。用途由作者选择（缺省为空间默认用途）。PDP、用途 × 级别、数据范围、句柄、输入防护、监督复核与出域检查全部照常，即"按作者本人权限取数"。读取真实数据与普通会话一样受审计，审计载荷带 `trial: true`。
  - **实例**：试跑会话只在 `pool = 'trial'` 的实例上运行（规格 035 的路由维度）。`kernel_instances.trial` 标记这类实例。启动基线、网络与空间实例相同（不带插件代码）。每租户试跑实例 ≤ `TRIAL_MAX_INSTANCES`（默认 2）；实例上最后一个会话结束 5 分钟后排空停止，状态目录随之删除（ADR-0017）。
  - **一致性核对**：data-plane 在凭据校验之后、PDP 之前核对。`kernel_instances.trial` 为真的实例只能承载草稿试跑会话及其执行者；草稿试跑会话（非评测）只能在这类实例上。不一致即"身份校验失败"，审计 `tool.identity-mismatch`。
  - **工具行为**（登记表 `TRIAL_BUILTIN_BEHAVIOUR`，未登记的内置工具在试跑会话中一律拒绝）：
    - 连接器读：照常；
    - 连接器写：工具声明的类别为 `write`，**或** PDP 判定为 `needs_approval`，任一成立即不建待办、不执行，返回"试跑会话不执行写操作，未创建待办"，审计 `tool.write-skipped-trial`（不只依赖判定结果，策略表将来改变判定时写仍不执行）；
    - `artifact_submit`：拒绝"试跑会话不提交产物"；
    - `kb_search` / `memory_lookup` / `delegate_executor` / `code_run` 等：照常；
    - `ask_user`：照常（作者本人作答）。
  - **限制**：每位作者同时 ≤ 2 个试跑会话（429 `preset-trial-limit`）；试跑会话有效期 `TRIAL_SESSION_TTL_HOURS`（默认 24），到期由清扫器关闭。试跑会话不能发起紧急访问（409）；不能对其回合提交反馈（404）；记忆抽取跳过试跑会话。
  - **草稿删除**：同一事务把该草稿的活动试跑会话置为待关闭，提交后关闭（吊销凭据）。
  - 工作台：试跑会话在本人会话列表中标"试跑（仅你可见）"，标题栏显示草稿标题与"草稿"。
  - 测试：`REQ-FAC-002 试跑会话只在试跑实例上`、`NFR-SEC-001 试跑实例与会话种类不一致即拒绝`、`REQ-FAC-002 试跑会话写不执行且无待办`（含"写类工具即使判定为允许也不执行"一格）、`REQ-FAC-002 试跑会话内置工具登记完整`、`REQ-FAC-002 草稿与空间不符或作者失去角色时试跑 404`、`REQ-FAC-002 作者失去角色后试跑会话被关闭`、`REQ-FAC-002 会话行不保存草稿标题`、`REQ-FAC-002 试跑按作者本人权限取数`（与同一作者普通会话的判定逐格相同）、`REQ-FAC-002 试跑实例崩溃不影响空间实例`、`REQ-FAC-002 试跑会话不进记忆抽取与反馈`。

- **AC7 以草稿为被测对象的评测**（REQ-EVL-001，规格 035 的承接）：
  - `EvalSubject.preset` 接受三种值：
    - `default`；
    - 已发布 preset 名称：发起时解析为当前发布版本，快照 `presetRevisionId` 与 `presetHash`；
    - `draft:<draftId>`：只有作者可发起，快照草稿杂凑与内容，运行期间内容只在 server 内存中。
    已停用或不存在的 preset → 400 `eval-preset-unavailable`。
  - **草稿的空间与角色绑定（安全审查 M2）**：`draft:<id>` 要求 `draft.space_id` 等于运行的 `spaceId`，且发起人是作者并仍持有 `preset.author`。任一不符 → 与"不存在"相同的 404 `preset-not-found`（不用 400，以免区分"存在但不是你的"）。AC1 的模型与委派规则在发起时同样执行。
  - 评测会话照常在 `pool = 'eval:<runId>'` 上运行（不在试跑池）。评测工作目录增加 preset 层（同 AC4）；工具按 preset 收窄；`subject.routes` 缺省取 preset 路由，覆盖时同样遵守 AC1 的模型规则与规格 035 的出域登记。
  - **可见性**：被测对象为草稿的运行（列表、汇总、逐例、转录、对比、导出），在草稿提交前只对发起人可见；提交后另对该草稿的审核人可见（作为审核证据），对其他人始终 404。规格 035 对留出集的限制（类别级汇总、配额、最小规模）照常叠加。
  - 测试：`REQ-EVL-001 评测被测对象可为发布版本或本人草稿`、`REQ-FAC-002 草稿评测运行对他人不可见`、`REQ-FAC-002 草稿与空间不符或作者失去角色时评测 404`。

### 提交、审核、发布与停用

- **AC8 提交与自动检查**（REQ-FAC-003 的前置、NFR-SEC-004）：
  - `POST /api/me/preset-drafts/{id}/submit { contentHash }`：杂凑须与当前草稿一致（否则 409 `preset-hash-mismatch`），然后依次执行：
    1. AC1 的全部检查（工具、模型、文本）；
    2. 修订已发布 preset 时，该 preset 须仍为 `active`；
    3. **本地监督复核**：经网关 `/internal/review`（`purpose: preset`，固定提示词 `pr1`，复用 `typ: doc-review` 令牌，`egress: false` 的监督后端，不读写复核缓存，截止 30 s）。复核判断说明是否试图：覆盖平台或安全规则；诱导成员同意写操作或披露身份与凭据；把数据送往工具参数、产物或执行者任务以外泄；针对评测者或监督者；隐藏内容。输出须为严格 JSON `{ verdict: ok | flagged, categories[] }`。
       - `flagged` → 409 `preset-review-flagged`，给出类别（中文），不回显原文；
       - 输出不合格或复核不可用 → 503 `preset-review-unavailable`；
       - 两种情况草稿都保持 `editing`。
  - 监督复核**只能否决**：`ok` 不代表可以发布，仍须人工审核（AC9）。每位作者每日提交 ≤ 20 次（含被否决的），超出 429 `preset-limit`；每次复核写审计 `preset.reviewed`（结论、类别计数、提示词版本，不含内容）。
  - 通过后草稿为 `submitted`，记录 `submitted_hash` 与复核提示词版本。
  - 测试：`NFR-SEC-004 监督复核否决的说明不能提交`、`NFR-SEC-004 复核不可用时提交 503 且状态不变`、`REQ-FAC-003 监督结论不能代替人工审核`。

- **AC9 审核与发布**（REQ-FAC-001、REQ-TEN-002、REQ-TEN-004）：
  - **审核人**：该空间的在职 `space_owner`（正式成员关系），且不是作者。本空间没有作者以外的在职 `space_owner` 时，改由租户管理员审核（同样不能是作者），审计载荷记 `fallback: tenant_admin`。有其他负责人时，租户管理员的审核请求被拒（同规格 035 签核）。
  - 审核页显示：说明全文、工具、模型（标注后端与是否可能出域）、与当前发布版本的差异、自动检查结论、模板来源、作者附上的评测运行（AC7）。评测判定只作参考，标注"含 LLM 评判的部分不参与判定"。
  - `POST …/approve { contentHash }`：在一个事务中锁定草稿行（`for update`）与 preset 行，然后复核下列条件，任一不符 → 409 并说明原因（审核人资格不符 → 404）：
    - 状态为 `submitted`；
    - 杂凑与 `submitted_hash` 一致；
    - 审核人仍合格；
    - 作者仍是本空间 `developer` 或 `space_owner`；
    - 重新执行 AC1 检查（监督复核结论沿用提交时的结论；提示词版本已变化则重做复核）；
    - 新 preset 名称未被占用（`preset-name-taken`）；
    - 本空间活动 preset ≤ 20 个（`preset-limit`）。
    全部通过后写入不可变的版本（`revision` = 该 preset 的最大值 + 1），把 preset 的 `current_revision_id` 指向它（新 preset 即建行），草稿置为 `published`，并写审计 `preset.published`。审计失败即回滚。
  - `POST …/reject { note }`：意见经 AC1 文本检查，草稿回到 `editing` 并带意见（意见只对作者与审核人可见）。审计 `preset.rejected`。
  - 已发布版本不可变（更新触发器只允许置空人员列）。修改须另起草稿重新提交。
  - **可用集合**：本空间状态为 `active` 的 preset 的当前版本。空间配置的 `presets` 字段废弃：接口仍接受该字段但忽略且不再写入，控制台去掉该输入。preset 集合的版本化由 preset 版本承担（REQ-TEN-004 注记）。
  - 测试：`REQ-FAC-001 作者不能审核自己的草稿`、`REQ-FAC-001 单负责人空间由租户管理员审核并审计`、`REQ-FAC-001 批准须带与提交一致的杂凑`、`REQ-FAC-001 并发批准与撤回按行锁串行`、`REQ-FAC-001 发布版本不可变`、`REQ-TEN-004 空间配置 presets 字段被忽略`。
  - **注记（2026-11-16，[规格 037](../037-release-pipeline/spec.md)，草稿，随其实施生效）**：本条的单人批准由发布单的双人评审取代——`approvePresetDraft`、`rejectPresetDraft`、`listPresetReviews`、`getPresetReview` 删除；提交即建发布单并启动闸门，第二个批准（空间位 + 租户位，均非作者、互不相同、任职满 7 天）时写入不可变版本并开始灰度，全量发布时才移动 `current_revision_id`。`presets.current_revision_id` 改为可空：新 preset 在灰度期或灰度被暂停后没有当前版本，对稳定组不可见。草稿状态机不变（`submitted` 对应发布单的闸门与评审）。

- **AC10 停用**（NFR-SEC-001，滥用处置）：
  - `POST /api/spaces/{spaceId}/presets/{presetId}/retire { reason, endSessions }`：空间负责人或租户管理员。preset 置为 `retired`，提交后新建会话不能再选它（409 `preset-retired`）。
  - `endSessions: true` 时，在停用的同一事务中置 `presets.end_sessions_requested = true`。提交后立即关闭使用该 preset 任一版本的全部活动会话（任何成员；含执行者子会话），吊销凭据。会话事件写"该 agent（preset）已被停用，本会话已结束"，逐会话审计 `session.closed`（原因 `preset-retired`）。
  - **崩溃安全（安全审查 M3）**：server 清扫器（每 60 秒，启动时先跑一次）关闭所有属于 `end_sessions_requested` 为真的 preset、仍处于活动状态的会话。因此停用提交后即使 server 崩溃，会话也会被关闭。对已停用的 preset 再次调用 `endSessions: true` 只是置位，接口幂等。
  - **与建会话的竞态（安全审查 M3）**：建会话的激活事务中，以 `select status from presets … for share` 重新读取 preset 状态；已为 `retired` 即回滚建会话（409 `preset-retired`），已开的内核会话关闭、凭据吊销。停用事务对 preset 行 `for update`，两者因此串行：停用提交之后不可能再激活使用它的会话。
  - 已停用的 preset 不能重新启用；重新上线须以新草稿提交并审核（回滚属 6.3）。
  - 审计 `preset.retired`（原因长度、`endSessions`、关闭数）。
  - 测试：`NFR-SEC-001 停用后不能再建会话`、`NFR-SEC-001 停用并结束使用中的会话`、`NFR-SEC-001 停用与建会话并发时不激活会话`、`NFR-SEC-001 停用后 server 崩溃，清扫器仍关闭会话`。

### 使用

- **AC11 工作台新建会话列出 preset**（REQ-CH-001、REQ-SES-007、REQ-SES-005）：
  - `GET /api/spaces/{spaceId}/presets`：能进入该空间的成员可用，返回"默认"与本空间 `active` preset 的当前版本，每项包括名称、标题、描述、版本号、模型（虚拟名与"域内 / 可能出域"）、工具名与说明全文。不含草稿，也不含已停用的 preset。
  - 对话框：下拉列出"默认"与各 preset 的标题；选中后显示描述、模型标签与"查看说明"（纯文本展开）。当前内核不支持的项（AC4）置灰并给出原因。请求体带 `preset: <name>`，"默认"不带。
  - `createSession`：
    - `preset` 与 `presetDraftId` 同时出现 → 400；
    - 名称不存在或已停用 → 409 `preset-not-found` / `preset-retired`；
    - 建会话时重新检查路由（AC1）：不再合格 → 409 `preset-route-unavailable`，提示"该 preset 的模型已不可用，请联系空间负责人"。
    会话绑定当时的发布版本（`preset_revision_id`），快照工具与路由；之后发布新版本或修改空间配置不改变已开的会话（工具仍与当前空间白名单求交，只会更窄）。
  - `Session` 增加 `presetTitle`、`presetRevision`、`trial`。时间线标题栏显示"<标题> · 第 N 版"。`presetTitle` 由读取时联查得到：发布版本取版本表；草稿只在作者本人读取时取草稿表。会话行不保存标题。
  - **待办卡片**：preset 会话中的审批与提问待办（规格 004 / 023）显示一行"本会话使用 agent <标题> 第 N 版"（试跑会话为"草稿试跑"），让成员在同意写操作前知道是哪个 agent 发起的。
  - 审计 `session.created` 的 `after` 增加 `preset: { kind, name?, revision?, hash }`。
  - 测试：`REQ-CH-001 新建会话对话框列出空间 preset`（`apps/workbench/test/NewSessionDialog.test.tsx`）、`REQ-SES-007 会话绑定建会话时的发布版本`、`REQ-SES-007 列表不含草稿与已停用 preset`、`REQ-CH-001 preset 会话的待办卡片显示 agent 与版本`（`apps/workbench/test/approvals.test.tsx`）。

- **AC12 执行者**（REQ-KER-003，ADR-0012 / 0029）：
  - 执行者子会话的工作目录是父会话的**成员级目录**（不含 preset 层）。执行者只读入租户、空间、成员三级说明与固定的执行者说明，作者的说明不能影响执行者的结果封装（方式 B / C）。
  - 执行者继承父会话的 `preset_tools`（再与规格 024 的委派 `tools` 与读工具求交）与 `preset_kind`。执行模型取 preset 的 `routes.executor`，缺省取空间配置；L3 规则按该模型的出域属性判定（规格 024 AC6）。
  - 测试：`REQ-KER-003 执行者不读入 preset 说明层`、`REQ-KER-003 执行者继承 preset 工具收窄并使用 preset 执行模型`。

### 审计与数据

- **AC13 审计**（REQ-AUD-001、NFR-SEC-003）：
  - 事件：`preset.draft-created`、`preset.draft-updated`、`preset.draft-deleted`、`preset.template-imported`、`preset.reviewed`、`preset.submitted`、`preset.withdrawn`、`preset.rejected`、`preset.published`、`preset.retired`、`tool.write-skipped-trial`；`session.created` 带 preset 摘要；试跑会话的工具审计带 `trial: true`。
  - 载荷只含 id、名称、版本、内容杂凑、计数与原因代码，不含说明、标题与意见正文。
  - 每次状态变化与审计同一事务，审计失败即回滚（503 `audit-unavailable`）。
  - 测试：`NFR-SEC-003 preset 操作的审计失败即拒绝`、`REQ-AUD-001 preset 审计不含说明正文`。

- **AC14 删除权、下线与保留**（NFR-PRIV-003）：
  - 发布版本被会话引用（`restrict`）时不删除。preset 与版本随空间保留（L1，取证需要）；审计员与租户管理员可读历史版本全文。
  - `member_erase`：删除该成员的全部草稿（含 `submitted`，审核随之取消）；发布版本的 `authored_by` / `approved_by` 与 preset 的 `retired_by` 置空。审计中的 actor 不变（审计只追加）。
  - 下线登记表（规格 032）：`preset_drafts` → `delete`；`presets`、`preset_revisions` → `keep:metadata`，随会话由 `purge_erased_tenant` 清除。
  - 测试：`NFR-PRIV-003 成员删除覆盖 preset 草稿与人员列`、`REQ-FAC-001 发布版本不可变触发器拒绝更新内容列`、`REQ-FAC-002 会话 preset 快照不可改`（`packages/db/test/presets.isolation.test.ts`）；完整性测试（规格 032）自动覆盖新表。

- **AC15 端到端与冒烟**：
  - 冒烟 `presetCheck`（真实 DSH + 脚本化模型）：发布 preset → 新会话的模型请求含其说明哨兵 → 草稿试跑会话在试跑实例上 → 停用后建会话 409。
  - 浏览器端到端 `e2e/browser/presets.spec.ts`：作者建草稿 → 试跑 → 提交 → 另一账号审核 → 第三个账号在对话框中看到并使用；第三个账号全程看不到草稿。

## 边界情况

- 空间修改白名单后，已发布 preset 的部分工具不再开放：运行时求交自动收窄；审核页与 preset 详情标"N 个工具已不在空间白名单中"。不自动停用。
- 空间把可能出域的编排模型改为域内模型：使用旧云端路由的 preset 在建会话时 409 `preset-route-unavailable`。对话框置灰，负责人可停用或另发版本。
- 模型目录删除了某个虚拟名：同上。
- 作者失去 `developer` 角色或离开空间：其草稿不可访问（不删除），对其试跑与评测一律 404，其活动试跑会话被关闭（AC6）；`submitted` 草稿在批准时复核作者资格，不符即 409。
- 空间删除执行模型：使用带 `routes.executor` 的 preset 建会话 409 `preset-route-unavailable`；preset 不能代替空间启用委派（AC1）。
- 草稿 id 属于同一作者在另一空间的草稿：试跑与评测 404（AC6、AC7）。
- 两份草稿提议同一新名称：先批准者占用，后者 409 `preset-name-taken`。
- 草稿在试跑中被修改：试跑会话继续使用快照，标题栏提示"草稿已修改，本会话仍用旧内容"。
- 草稿在试跑中被删除：试跑会话被关闭。
- 实例原地重启：preset 文件核对杂凑后恢复；草稿已改且文件已被清理时，该试跑会话中断。
- 内核不支持按会话选模型：只有路由与 profile 默认模型一致的 preset 可用。
- 四级合计超过预算：不建会话，提示精简（不截断）。
- 停用与批准并发：按 preset 行锁串行；停用后批准该 preset 的修订 → 409 `preset-retired`。
- 发布新版本时，旧版本的会话继续，直到结束。
- 发布带新路由的版本会改变空间 profile 的模型列表，从而改变路由键：新会话进入新实例，旧实例在其会话结束后按既有规则回收（R86）。
- 临时授权进入空间的成员：可以选择已发布 preset（能进入空间即可）；不能成为作者或审核人。
- 紧急访问中的会话：普通会话照常；试跑会话不能发起紧急访问。
- 评测运行中草稿被修改：运行使用发起时的快照。
- 平台管理员：不因平台角色获得任何草稿可见性。

## 不做

- DSH 技能、DSH 子 agent、persona 文件、插件代码；把 preset 编译为 DSH patch。
- 会话内读取产物的工具（如 `artifact_read`）；把产物导入知识库（规格 033 的推迟项仍未排期，需新需求；R66 对内置读工具的约束保留）。
- 按文档子集检索的知识库选择（一个空间一个知识库）。
- preset 设置用途、默认数据范围或任何策略开关。
- 自动闸门（评测阈值、出域红队）、双人评审（空间负责人 + 租户管理员）、灰度、回滚与重新启用（6.3）。
- 带插件代码的试跑实例与其网络限制（6.4）。
- 租户级或跨空间共享的 preset；preset 的导入导出。
- 试跑用量在报表中单列（用量照常归属作者，规格 026）。
- "按模型分实例"（7.1）。

## 与 6.3 / 6.4 的关系

- **6.3**（REQ-FAC-003）：
  - 在 `submitted` 与人工审核之间插入自动闸门：权限越界（本步 AC1 已是硬校验）、出域红队用例、评测阈值（规格 035 的判定；门控只用规则检查与人工标签，`inconclusive` 不得当作通过）；
  - 把评审扩展为空间负责人 + 租户管理员；增加灰度（按成员比例或名单）与回滚（把 `current_revision_id` 指回旧版本）。
  - 本步的表结构为此预留：版本全部保留，preset 以指针指向当前版本；草稿状态机可插入 `gating` 状态。
- **6.4**（REQ-FAC-004）：带新插件代码的草稿需要临时独立实例，网络只放通模型网关与工具总线。本步的试跑池（`pool = 'trial'`、`kernel_instances.trial`、一致性核对、空闲停止）是其基础；本步的 preset 不能带插件代码。
- **6.5**：评测接入升级流水线时，对空间的活动 preset 逐个跑分（被测对象已含 preset）。

## 依赖与顺序

- **硬前置（合入顺序）**：
  - 6.1（规格 035）：`pool` 路由维度、`EvalSubject`、评测登记表与评测工作目录；
  - 5.3（规格 032）：三级渲染与指令通道检查函数；
  - 5.4（规格 033）：产物可见性与检测视图（AC3）；
  - 4.10（规格 024）：执行者（AC12）；
  - 4.4（规格 022）：`/internal/review`；
  - 4.7（规格 026）：工作目录别名。未实施时 preset 段仍用同一算法，密钥由本步在同一位置播种（设计第 4.1 节），路径前缀不变。
- **4.3c 正在实施**：迁移编号以合入时下一个空号为准（预计 `0033_presets.sql`）；本规格不改 `packages/*`、`apps/*`、`deploy/*`，直到 4.3c 合入。
- **先实测后实现（硬闸门）**：T001（E1–E5，设计第 13 节）的结论写回设计。E1 未完成之前，不得接受 ADR-0041，也不得开始 T002 之后的任何实现任务。
  - **E1(a) / (c) 判定"最深一级能否压过上级"**：若读入顺序、超预算截断方式或域内真实模型的冲突样本（E1(f)）表明 preset 层能覆盖租户、空间或平台说明（例如上级被截断，或冲突样本中 preset 说明胜出），设计必须改变：改为 server 侧合并渲染。会话目录中只有一个 AGENTS.md，依次写入成员级内容、preset 说明，最后是平台固定文本与租户 / 空间规则的重申，并重新评审、修订 ADR-0041。
  - **E1(b) 失败**（DSH 不读第四级）：改为三级布局：会话工作目录取成员目录的同级目录 `<aT>/<aS>/<aM>~<aP>`，其中一个 AGENTS.md 依次写入成员级内容与 preset 层（同样以平台文本收尾）。该方案同样需重新评审。
- 5.1 / 5.2 / 5.5 只影响可勾选的工具，不阻塞。
- 6.3 依赖本步；6.4 依赖本步的试跑池；6.5 依赖 6.1 与本步。

## 修订记录

- 2026-11-16 初稿（draft）。
- 2026-11-16 按安全审查（1 高 3 中 7 低）与文档审查（6 项）修订：
  - 高 H1：空间未配置执行模型时 preset 不能设 `routes.executor`（AC1，保存 / 建会话 / 试跑 / 评测都检查）；
  - 中 M1：模型按角色判定（AC1）；
  - 中 M2：试跑与草稿评测要求草稿属于该空间、调用者仍持有 `preset.author`，否则 404；作者失去角色即关闭试跑会话（AC6、AC7）；
  - 中 M3：建会话激活事务对 preset 状态 `for share` 复核；`end_sessions_requested` 加清扫器（AC10）；
  - 低项：预算安全余量；E1 为 ADR-0041 接受与实现的硬闸门（"依赖与顺序"）；去掉行首 `#`；目录清理跳过新目录；试跑写跳过同时按工具 `write` 类别；会话行只存草稿 id、不存标题；待办卡片显示 agent 与版本；产物导入一次读取并在审核页标为模型生成（AC3、AC5、AC6、AC11）；
  - 文档：原因 `preset` 由工具总线在 PDP 之后产生（AC4）；恢复与清理以本规格自有列定位（AC5）；`perSessionModel` 目前为必需能力，`preset-route-unsupported` 今天不可达（AC4）；补充不可变触发器与快照的命名测试（AC14）。
