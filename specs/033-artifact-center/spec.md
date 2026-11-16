---
status: approved (autonomous, 2026-11-15)
spec: 033-artifact-center
requirements: [REQ-ART-001, REQ-DP-002, REQ-DP-004, REQ-DP-005, REQ-AUD-001, REQ-OPS-005, REQ-TEN-005, NFR-SEC-001, NFR-SEC-003, NFR-SEC-004, NFR-PRIV-001, NFR-PRIV-003, NFR-CMP-001, NFR-UPG-001]
roadmap-step: 5.4
---

# 产物中心：以古灵内置工具提交交付物、加密入库、人工审核后按发布范围可见

## 目标

- **REQ-ART-001（产物中心）**：会话中的 agent 提交的交付物（报告、结论、清单等文本）入库为**产物**；作者申请发布，经审核后按**发布范围**（本人 / 空间 / 租户）可见；带版本与引用溯源（来源会话、用途、所用工具、产生模型的域内判定）。
- **完成标准**：交付物事件入库、审核、按发布范围可见——以 AC6 的可见性矩阵测试（期望文件与实现分开）、AC7 的状态机测试与 AC1 的入库测试验证。
- **承接**规格 032 设计第 11 节："后续规格（5.4 起）必须声明自己的下线动作"（AC10）。
- "复用为模板或技能"属于 Agent 工厂（6.2），本步只交付其前提：产物带注入标记与级别，并登记复用时必须满足的约束（AC9、R66）。

依据：ADR-0004（内核端口）、ADR-0010（会话凭据）、ADR-0014（空间实例基线）、ADR-0016 / 0023（审计）、ADR-0018（工具总线）、ADR-0019 / 0028（句柄与披露）、ADR-0022（策略数据化）、ADR-0025 / 0026（信封加密、国密套件）、ADR-0027（监督经网关）、ADR-0029（执行者与 L3）、ADR-0035（加密存平台库）、ADR-0037（删除权）；本规格的架构决策 [ADR-0038](../../docs/02-architecture/adr/0038-artifact-center-builtin-submit-and-scoped-publication.md)（proposed）。

## 现状盘点

| 要求 | 已有 | 缺口 |
|---|---|---|
| 交付物事件 | kernel-port `HarnessEvent` 没有交付物类型；DSH 的交付物机制是 `present` 工具（`dsh-tool-present`）+ 会话日志事件 `deliverables/presented`，声明的是**工作目录中的文件路径**；空间实例的 ACP 组合不挂载该工具，模型可见工具白名单也不含它（接触面清单"安全基线"，2026-11-15 查验 0.2.2-rc.1 的 `dsh-base` / `dsh-acp-app` patch） | 古灵拿不到 DSH 的交付物；即使拿到，读取文件也违反"不碰 DSH 内部"与"不开本地文件工具" |
| 内置工具 | 工具总线的 `ask_user` 经 `viaServer` 转调 server 内部接口（规格 004 / 010）；内置读工具 `kb_search`、`memory_lookup` 受角色白名单约束（规格 031 / 032） | 没有提交产物的工具 |
| 加密存储 | 租户 `columns` DEK 加密列（规格 020）；`memories.content_enc` 行内密文（规格 032）；`doc_blobs` 大块密文（规格 030） | 没有产物表 |
| 级别 | 用途 `maxLevel`（clinical / qc_audit L2、research L1）；执行者方式 B 把 L3 自由文本交回父会话（规格 024，`executor_tasks.seal_mode`）；规则 `scanRequest`；监督复核接口（规格 022 / 030） | 没有自由文本产物的级别判定 |
| 句柄 | 会话内由本人按权限显示（规格 023）；按实体擦除（规格 032） | 产物中的句柄没有处理规则 |
| 删除 | 下线登记表与完整性测试、`member_erase`、`handle_erase`（规格 032） | 产物表未登记 |

## 关键决定（摘要，详见设计与 ADR-0038）

1. **捕获**：交付物由 agent 调用古灵内置 MCP 工具 `artifact_submit`（标题 + 文本）提交，经工具总线转调 server 入库，并写古灵会话事件 `artifact.submitted`。**不**订阅、不挂载 DSH 的 `present` / `deliverables/presented`，kernel-port 与 `KernelCapabilities` 不变。
2. **存储**：一张表 `artifacts`，标题、正文与退回意见以租户 `columns` DEK 行内加密（正文 ≤ 48 KiB，同 `memories`，不另建块表）；内容不可变，新版本是新行。
3. **检测视图**：句柄、标识规则、L3 标记与注入检测都在"标题 + 正文 + 意见"的规范化视图（NFKC、小写、去空白与零宽字符）上进行，句柄不要求边界；输入中的 Unicode 格式字符（`Cf`）直接拒绝。
4. **级别**：`max(会话用途 maxLevel, 含句柄 ? L2, 含 L3 标记 / 命中标识规则 / 会话收到过方式 B 的 L3 文本 ? L3)`；申请发布时再经本地监督复核，只升不降。会话中有过紧急访问（`break-glass`）或提交者经临时授权进入空间（`grant`）的产物**只能本人可见**。
5. **发布范围**：`private`（作者本人 = 会话本人）、`space`（来源空间的正式成员）、`tenant`（本租户全部在职成员）。L3 只能 `private`；`space` 要求级别 ≤ 空间默认用途的 `maxLevel`，空间 `defaultScope = own` 时要求 ≤ L1；`tenant` 要求 ≤ L1 且不含句柄。可见性每次读取时按当前成员关系与空间配置重新判定。
6. **审核**：不能自审；`space` 一位空间负责人；`tenant` 两位不同的非作者审核人，第二位（终审）必须是租户管理员；**审计员不参与批准**（职责分离）。批准请求须带审核人所读内容的杂凑；每条审核路径都对产物行加锁。
7. **读取**：列表不显示他人产物的标题；正文只经详情接口返回，每成员每分钟至多 30 次；`space` / `tenant` 范围产物的每次正文读取都写 `artifact.viewed`，解密在事务之外、审计插入是事务的最后一条语句，审计失败即不返回正文；作者读取自己的私有产物不审计。
8. **不进内核**：本步没有任何把产物内容交给内核或模型的路径；复用（6.2）须按不可信输入处理（R66）。
9. **删除与保留**：硬删除，可批量；从未申请过发布的草稿 14 天、其他未发布产物 90 天无变化即删除；来源会话被清理时其 L3 产物一并删除；成员删除时删除其未发布产物、已发布的去作者；按实体擦除删除含该句柄的产物；租户下线整表删除。

## 用户故事

- 作为病区医生（空间数据范围为全空间），我让 agent 汇总"本病区今日术后患者的护理要点"，agent 调用 `artifact_submit` 保存为产物；时间线上出现"已保存产物《今日术后护理要点》（第 1 版）"卡片，点开进入"产物"页看到全文（句柄 `h_…` 按原样显示）与溯源：来源会话、用途 clinical、用过的工具 `synth_list_inpatients`、产生模型"可能出域"。
- 我申请发布到本空间。系统自动检查：级别 L2、空间 `defaultScope = space`、本地监督复核未发现标识与注入 → 进入待审核；本空间的另一位空间负责人在"待我审核"中只看到编号、级别与范围，打开详情读完全文后批准，全空间成员可见。
- 第二天 agent 以 `replaces` 提交第 2 版，我申请发布并获批，第 1 版自动标为"已被取代"，仍可在版本列表中查看。
- 作为科研用途的成员，我把一份不含句柄的统计结论（L1）申请发布到租户，本空间负责人先批准、租户管理员终审批准后全院可见。
- 我试图把一份含句柄的报告发布到租户，申请被拒绝："含句柄的产物不能发布到全租户"；含 `⟦L3⟧` 标记的产物、紧急访问期间产生的产物只能自己看。
- 作为同空间的另一位医生，我能看到已发布的产物，但没有"显示真实标识"按钮；需要核对时我把句柄贴进自己的会话，按我自己的权限查询。
- 作为隐私负责人，患者删除请求经 `handles:erase` 执行后，含该患者句柄的产物（任何状态）一并删除，审计只记计数。

## 验收标准

### 捕获与入库

- **AC1 `artifact_submit`**（REQ-ART-001，ADR-0038；接口见设计第 3 节）：
  - 工具总线内置工具，输入 `title`（1–100 码点）、`content`（1–20,000 码点且 UTF-8 ≤ 49,152 字节）、可选 `replaces`（uuid）；`additionalProperties: false`。
  - **PDP**：执行者会话 → deny（"执行者会话不能使用该工具"，与 `ask_user` 同一条规则）；根会话受空间有效角色白名单（`toolAllowlist` 写 `artifact_submit`）与平台禁止清单约束，不在白名单即 deny 且不出现在 `tools/list`；用途不限。期望表写在期望文件中（设计第 3 节）。
  - data-plane 校验会话凭据后经 `viaServer` 以服务令牌转调 server `POST /internal/v1/artifacts`（`artifactId` 由 data-plane 预先生成，作为幂等键）；server 复核会话属于该租户、为 active、实例一致、不是执行者会话、成员在职且当前能进入该空间（正式成员或有效临时授权）。
  - server 在**一个事务**中：配额核对 → 计算检测视图、级别、句柄、注入标记与溯源（AC4、AC5、AC9）→ 加密写入 `artifacts`（`status = draft`、`scope = private`）→ 写会话事件 `artifact.submitted`（`{ artifactId, seriesId, version, title }`；`session_events` 载荷本就加密）→ 审计 `artifact.submitted`。任一步失败 → 回滚，工具返回 `服务暂不可用` / `加密服务暂不可用，请稍后重试`（失败即拒绝）。
  - 返回给内核的文本只含编号与版本：`已保存为产物草稿（编号 <uuid>，第 N 版）。用户可在"产物"页查看并申请发布。`——不回显内容。
  - **内核隔离**见 AC14。
- **AC2 输入校验、检测视图、上限与配额**（REQ-ART-001、NFR-SEC-001、NFR-SEC-004）：
  - 拒绝含 U+0000、除 `\n` `\t` 外的 C0 / C1 控制字符、**任何 Unicode 格式字符（`\p{Cf}`，含零宽字符、双向控制符、软连字符）**、孤立代理项、非字符码点的输入（`参数不正确`）；标题不含换行。退回意见同样校验。
  - **检测视图** `scanView` = 标题 + 换行 + 正文（退回时对意见单独计算）→ NFKC → 小写 → 删除全部空白（`\p{White_Space}`）与零宽 / 默认可忽略字符。句柄提取（`h_[a-z2-7]{20}`，**不要求前后边界**）、`scanRequest`、L3 标记与同形字符检测、`inspectText` 都在原文与 `scanView` 上各做一次，结果取并集。
  - `replaces` 必须是同一成员、同一空间的现存产物，否则 `参数不正确`（不泄露存在性）；新行 `series_id` 取被替换者的系列，`version` = 该系列现有最大版本 + 1（≤ 100）。
  - 上限：每会话 ≤ 20 次提交；每成员 ≤ 500 个现存产物；**每空间 ≤ 5,000 个**；每租户 ≤ 20,000 个；每成员每分钟 ≤ 10 次。超出 → `产物数量已达上限，请先删除不需要的产物` / `提交过于频繁，请稍后再试`。
  - 检测视图中的不同句柄 ≤ 200 个，否则 `产物中的句柄过多`。
- **AC3 存储与加密**（NFR-SEC-003、NFR-CMP-001，规格 020 / 021）：
  - `artifacts.title_enc`、`content_enc`、`review_note_enc` 以租户 `columns` DEK 加密（ADR-0025 格式，行键 `<id>`），随部署套件切换算法（alg 1 / 2，规格 021）；库中无标题、正文与审核意见的明文，也不存其杂凑（哨兵扫描为 0）。
  - 内容不可变：`guling_app` 只能更新状态类列；内容、标题、句柄、来源不可更新；级别只升不降（触发器）。
  - data-plane、model-gateway、archiver 对 `artifacts` 没有直接授权（只经 security definer 函数，AC10）；RLS enable + force。
  - 测试：`NFR-SEC-003 产物标题正文与意见库中只有密文`、`NFR-SEC-001 产物表只有 server 可读写且内容列不可更新`、`NFR-CMP-001 产物密文随套件切换 alg`（`packages/db/test/artifacts.isolation.test.ts`）。

### 级别、溯源与版本

- **AC4 级别与只限本人的来源**（REQ-DP-002、REQ-TEN-005、NFR-PRIV-001；设计第 4 节）：
  - 提交时：`level = max(maxLevel(会话用途), 含句柄 ? L2, 含 ⟦L3⟧ / ⟦/L3⟧ 或其同形字符 ? L3, scanRequest 命中 ? L3, 本会话有 seal_mode 为 B / B2 的执行者 ? L3)`；记录 `level_sources`。
  - **只限本人的来源**（从提交时的会话状态读取）：`break-glass`——本会话存在任何紧急访问记录（进行中或已结束）；`grant`——提交者在提交时不是该空间的正式成员（经临时授权进入）。任一存在 → 该产物只能 `private`（申请任何范围 → 409 `artifact-scope-not-allowed`，原因"紧急访问或临时授权期间产生的产物只能本人查看"）。
  - 申请发布时：本地监督复核（规格 022 复核接口，`purpose: artifact`）判出直接标识 → 升为 L3（来源 `supervisor`）；复核不可用 → 本次申请 503 `artifact-review-unavailable`，级别与状态不变（可稍后重试）。
  - 级别没有人工降级；来源只增不减。
  - 测试：`REQ-DP-002 产物级别与只限本人的来源`（`packages/core/test/artifacts/level.test.ts`）；`REQ-DP-002 会话收到方式 B 结果后提交的产物为 L3`、`REQ-TEN-005 紧急访问会话与临时授权提交的产物只能本人可见`（`apps/server/test/artifacts.isolation.test.ts`）。
- **AC5 溯源与版本**（REQ-ART-001）：
  - 每个产物记录：来源会话（会话被清理后置空，界面显示"来源会话已按保留期清理"）、来源空间、作者、用途、提交时会话编排路由的域内判定（`in-domain` / `may-egress`，`classifyModelDomain`）、本会话及其执行者在提交前被允许调用过的总线工具名（≤ 50，取自 `pep.decision` 会话事件）。
  - 版本：同系列的版本列表对能看到其中任一版本的人可见（每个版本按自身范围判定）；某版本发布时，同系列此前已发布的版本在同一事务中改为 `superseded`（保留原范围、只读）。

### 发布范围与审核

- **AC6 可见性**（REQ-ART-001、REQ-TEN-005、NFR-SEC-001；矩阵见设计第 6 节）：
  - `private`（`draft`，含被退回）：作者本人，且作者当前能进入来源空间（正式成员或有效临时授权）。
  - `pending`：作者（同上）与合格审核人。
  - `space`（`published` / `superseded`）：来源空间当前的在职正式成员（不含只经临时授权进入者）。
  - `tenant`（同上）：本租户全部在职成员。
  - **读取时重新判定**：空间配置变化后不再满足发布条件（AC7 的上限）的已发布产物，对作者以外的人不可见，并在作者与空间负责人的列表中标为"需重新审核"。
  - **列表不显示他人产物的标题**：列表只对作者返回标题；他人的 `space` / `tenant` / `pending` 产物在列表中只显示短编号、版本、级别、范围、状态与时间。正文与标题只经详情接口返回（受 AC11 的读取审计与限流）。
  - 其他租户、停用成员、平台管理员一律不可见（RLS + 应用判定，两层各有测试）。
  - 测试：`REQ-ART-001 可见性矩阵`——范围 × 状态 × 观看者（作者、作者离开空间后、同空间正式成员、同空间临时授权者、空间负责人、他空间成员、不在该空间的租户管理员、审计员、停用成员、他租户成员）对列表与详情两个接口逐格断言（列表另断言标题是否出现）；另含 `break-glass` 与 `grant` 来源产物的行、`defaultScope = own` 空间的行。
- **AC7 审核流程**（REQ-ART-001、REQ-AUD-001；状态图见设计第 5 节）：
  - 状态：`draft` →（作者申请，选择 `space` / `tenant`）→ `pending` →（审核人批准；`tenant` 须两位不同审核人先后批准，第一次批准后仍为 `pending`）→ `published`；退回 → `draft`（带意见）；作者撤回 `pending` / `published` → `draft`；空间负责人（`space`）或租户管理员（`tenant`）可撤下已发布产物 → `draft`；新版本发布 → 旧版本 `superseded`。
  - **申请时的自动检查**（任一不通过 → 409，状态不变）：
    - 范围上限（`artifact-scope-not-allowed`，中文原因指明哪一条）：来源含 `break-glass` / `grant` → 只能本人；L3 → 只能本人；`space` 要求 `level ≤ maxLevel(空间 defaultPurpose)`，空间 `defaultScope = own` 时要求 `level ≤ L1`；`tenant` 要求 `level ≤ L1` 且不含句柄；
    - 注入：提交时检测命中数 > 0 或监督复核判为注入（`artifact-injection-suspected`）；
    - 审核人足够（`artifact-no-reviewer`）：`space` 至少一人；`tenant` 至少一位租户管理员加另一位不同的审核人。
  - **审核人**（都**排除作者**）：
    - `space`——来源空间的在职正式成员中角色含 `space_owner` 者；一人批准即发布。
    - `tenant`——审核人池 = 在职租户管理员 ∪ 来源空间的在职空间负责人；须两位**不同**的人批准，**第二次（终审）批准必须由租户管理员作出**；同一人不能批准两次；任一人退回即回到 `draft`。
    - **审计员不参与批准**（职责分离，协调者决定）：审计员审查批准记录，批准自己要审查的决定会使审计失去独立性；租户管理员与审计员由数据库约束互斥，所以终审只能是租户管理员。
    - 两人审核的理由：全租户发布对全部在职成员不可撤回地扩散（复制、截图），而级别判定是保守近似（R67）、可能漏判；与 arc42 6.6 的 agent 发布一致。
  - **批准须带内容杂凑**：批准请求体必须带 `contentHash`（详情接口返回的、按套件杂凑计算的标题与正文摘要）；server 重新解密并计算，不一致 → 409 `artifact-content-mismatch`。读取详情本身写 `artifact.viewed`，因此每次批准之前都有一次被审计的读取。
  - **加锁与批准时复核**：申请、批准、退回、撤回、删除、批量删除都在事务开始时对产物行 `select … for update` 并重读状态；批准时复核仍为 `pending`、本审核人仍合格、范围上限按当前空间配置仍满足；`tenant` 终审另复核第一位审核人仍在审核人池中，否则第一次批准作废（同事务清除、审计 `artifact.approval-voided`）并返回 409。退回意见 0–500 码点，经 AC2 校验，**检测视图中含句柄、L3 标记、标识规则命中或注入 → 400 `artifact-note-invalid`**；加密存储，只对作者与退回人可见。
  - 每次状态变化与审计同一事务；审计失败 → 回滚（503 `audit-unavailable`）。
  - 测试：`REQ-ART-001 申请时的自动检查`、`REQ-ART-001 作者不能审核自己的产物`、`REQ-ART-001 全租户发布须两人审核且终审为租户管理员`、`REQ-ART-001 审计员不能批准`、`REQ-ART-001 批准须带与内容一致的杂凑`、`REQ-ART-001 并发批准与撤回按行锁串行`、`REQ-ART-001 复核不可用时申请 503 且状态不变`（`apps/server/test/artifacts.isolation.test.ts`）。
- **AC8 句柄与显示**（REQ-DP-004，规格 023）：
  - 产物中的句柄按原样显示；产物中心**不提供**显示真实标识的操作（包括对作者本人），显示只在会话内按规格 023 进行；产物接口不调用 data-plane 的句柄解析。
  - 工作台在产物详情中提示："句柄是去标识的指代。如需核对，请在你自己的会话中按你的权限查询。"
  - `⟦L3⟧` / `⟦/L3⟧` 标记在显示时去掉（同时间线），L3 产物显示"含高敏内容，仅本人可见"。
  - 测试：`REQ-DP-004 产物中心不提供显示操作且去掉 L3 标记`（`apps/workbench/test/artifacts.test.tsx`）；`REQ-DP-004 产物接口不调用句柄解析`（`apps/server/test/artifacts.isolation.test.ts`，句柄解析客户端为断言调用次数为 0 的假实现）。

### 不可信内容

- **AC9 注入与渲染**（REQ-DP-005、NFR-SEC-004、R66）：
  - 产物内容是模型输出（可能来自云端模型、可能复述工具结果），按**不可信数据**处理：提交时以规格 014 `inspectText` 在原文与检测视图上检测并记录 `injection_flags`（只记次数，不改写正文）；申请发布时经监督复核判定注入。
  - 工作台一律按纯文本渲染（arc42 8.7a），不渲染 Markdown、不生成链接。
  - 本步没有把产物内容交给内核、模型或连接器的任何路径；依赖规则 `artifacts-readers` 禁止 `runtime-pool`、`sessions`、`kernel-*`、`apps/runtime-host`、`apps/data-plane`、`apps/model-gateway` 引用产物读取函数。
  - 登记给 6.2（复用为模板或技能）的约束：复用时内容按 `trust: untrusted-artifact` 经工具总线内置读工具的处理顺序（标记中和 → 输入防护与监督复核 → 级别与 L3 处理 → 审计）；进入 AGENTS.md 须满足规格 032 AC2 的指令通道检查；只有 `published` 且无注入标记的产物可被复用。
  - 测试：`REQ-DP-005 带注入标记的产物不能申请发布`、`NFR-SEC-004 零宽字符与空白拆分的注入、句柄与标识仍被检测`（`apps/server/test/artifacts.isolation.test.ts`、`packages/core/test/artifacts/scan-view.test.ts`）；`NFR-SEC-004 artifacts-readers 拦截内核侧模块引用产物读取函数`（`tools/stack/test/dependency-rules.test.ts`）；`REQ-DP-005 产物正文按纯文本渲染`（`apps/workbench/test/artifacts.test.tsx`）。

### 删除、保留与擦除

- **AC10 删除与保留**（NFR-PRIV-003、REQ-ART-001）：
  - `DELETE /api/artifacts/{id}` 与**批量删除** `POST /api/artifacts/delete`（`{ ids }`，≤ 100 个，全部有权才执行、否则一个也不删）：操作者须按 AC6 能看到该产物，且为作者（任何状态）、空间负责人（来源空间、范围 `space` 的 `pending` / `published` / `superseded`）或租户管理员（范围 `tenant` 的同上状态）。硬删除，每个产物一条审计 `artifact.deleted`（id、系列、版本、范围、原因；不含标题与内容）。审计失败 → 一个也不删除。
  - **保留**：从未申请过发布（`requested_at` 为空）的草稿 14 天（`ARTIFACT_UNREQUESTED_DAYS`，7–90）无变化即删除；其他 `draft` / `pending` 90 天（`ARTIFACT_DRAFT_DAYS`，30–180）无变化即删除；由 server 作业循环执行，审计按租户计数 `artifact.expired`。已发布与已被取代的版本保留至被删除或租户下线。
  - **L3 产物以会话保留期为上限**：来源会话被清理（规格 018 `purge_session`）时，同一事务删除其 `level = 'L3'` 的产物，计数写入 `session.purged`；非 L3 产物只把 `source_session_id` 置空。L3 产物只能是 `draft`，受上条到期约束（≤ 180 天，小于会话保留期下限 186 天），所以无论租户是否设置会话保留期，L3 产物都不会比其来源会话活得更久。
  - **成员删除**（规格 032 `member_erase`）：删除其 `draft` / `pending` 产物；其已发布 / 已被取代产物保留，`member_id` 置空；其作为审核人的 `reviewed_by` / `first_reviewed_by` 置空（`pending` 中的第一次批准随之作废）。
  - **按实体擦除**（规格 032 `handle_erase`）：删除 `handles` 含该句柄的全部产物（任何状态），计数并入 `handle.erased` 审计。
  - **租户下线**：`artifacts` 登记为 `delete`；规格 032 的登记表完整性测试覆盖本表。
  - 测试：`NFR-PRIV-003 产物删除、批量删除与到期`、`NFR-PRIV-003 会话清理删除其 L3 产物`（`apps/server/test/artifacts.isolation.test.ts`、`apps/archiver/test/purge.test.ts` 增补）；规格 032 的 `member-erase`、`handle-lifecycle`、`offboarding-registry` 测试增补。

### 审计、遥测、界面与内核

- **AC11 审计与读取**（REQ-AUD-001）：
  - 事件：`artifact.submitted`、`artifact.publish-requested`、`artifact.level-raised`、`artifact.approved`（`approval: 1 | 2`、`published`）、`artifact.approval-voided`、`artifact.rejected`、`artifact.retracted`、`artifact.superseded`、`artifact.deleted`、`artifact.expired`、`artifact.viewed`；data-plane 照常写 `tool.called`。载荷只含标识、版本、范围、级别与来源、计数、原因码；**不含标题、正文、意见、句柄、内容杂凑**。审计失败 → 操作拒绝或回滚。
  - **`artifact.viewed`**（D2）：`space` / `tenant` 范围产物（含 `pending`、`published`、`superseded`）的**每次**详情读取一条，无论读取者是谁（包括作者与审核人）；作者读取自己的 `draft` 不写；列表接口不返回他人标题与正文，不算读取。
  - **读取顺序**：读行与判定可见性 → 限流（每成员每分钟 30 次详情读取，超出 429 `rate-limited`）→ **在事务之外解密** → 事务：以 `for share` 确认行状态未变 → **审计插入（事务最后一条语句）** → 提交 → 返回正文。审计失败 → 503 `audit-unavailable`，不返回正文。
  - 测试：`REQ-AUD-001 产物审计载荷不含标题正文意见句柄与杂凑`、`REQ-AUD-001 已发布产物的每次读取都审计而私有产物的作者读取不审计`、`REQ-AUD-001 读取正文时解密在事务外且审计插入是最后一条语句`、`REQ-AUD-001 审计失败时不返回正文`、`REQ-ART-001 每成员每分钟详情读取超过 30 次返回 429`（`apps/server/test/artifacts.isolation.test.ts`）。
- **AC12 遥测**（REQ-OPS-005，规格 026）：`guling_artifact_ops_total`（`op`：`submit` / `request` / `approve` / `reject` / `retract` / `delete` / `view` / `expire`；`outcome`）、`guling_artifacts_bytes`（无标签）进入 server 指标名白名单；告警目录增加 `artifact.view-burst`（W，server：同一成员 10 分钟内详情读取 > 100 次时记一条日志事件，字段 `tenantId`、`memberId`、`count`）。标签取值为枚举；日志不含标题、内容与句柄。测试：`REQ-OPS-005 产物指标与日志不含标题内容与句柄`、`REQ-OPS-005 详情读取突增时记 artifact.view-burst`（`apps/server/test/artifacts-metrics.test.ts`）；规格 026 告警目录测试增补。
- **AC13 界面**：工作台"产物"页（我的 / 本空间 / 全租户 / 待我审核四个标签；他人产物在列表中不显示标题）、详情（纯文本正文、级别与注入标记徽章、全租户申请的"已批准 1 / 2"状态、`space` / `tenant` 范围详情页注明"你的查看会被记录"、溯源、版本列表、操作按钮按权限出现、批准按钮自动附带已读内容的杂凑）、批量删除、时间线 `artifact.submitted` 卡片、删除确认框的"什么会留下"；控制台空间角色白名单可勾选 `artifact_submit`。测试：`REQ-ART-001 产物页按权限显示操作且列表不显示他人标题`（`apps/workbench/test/artifacts.test.tsx`）；`REQ-ART-001 提交审核发布与可见性端到端`（`e2e/artifacts.spec.ts`）。
- **AC14 内核隔离**（REQ-ART-001、NFR-UPG-001）：kernel-port、`KernelCapabilities`、方言不变；业务代码不引用 `@deepseek-ai/*`、不按 DSH 版本分支（依赖规则既有）；接触面清单"明确不碰"登记 `dsh-tool-present` 与 `dsh-deliverable-file-references`；新内核若在 ACP 组合中启用这两行，方言 `disabledRows` 禁用并经 `kernel:check` 发现。测试：`REQ-ART-001 空间实例不启用 DSH 交付物工具与提示`（`packages/kernel-dsh/test/dsh.contract.test.ts`，`--dump-config` 中两行未启用、模型可见工具不含 `present`；`pnpm test:contract`）。

## 什么会留下（如实声明）

| 删除 | 留下 | 处置 |
|---|---|---|
| 单个产物 | 备份、WAL、PITR 中的密文 | 备份保留期（R62） |
|  | 已被他人复制、截图的内容 | 无法撤回；`artifact.viewed` 审计可追查谁读过 |
|  | 来源会话中的 `artifact.submitted` 事件（含标题）与工具调用参数（含正文） | 随会话保留期（REQ-SES-009） |
|  | 审计元数据 | 至审计保留期 |
| 按实体擦除 | 他人已复制的内容；会话事件中的句柄 | 同上；R63 |

## 已决定的事项

- **D1（协调者，2026-11-15；同日按安全审查修订）**：`tenant` 范围两人审核——两位不同的非作者审核人，终审必须是租户管理员；审计员不参与批准（职责分离）。理由：全租户扩散不可撤回、级别判定可能漏判（R67），拿不准就拒绝；审计员要审查批准记录，不能同时作出批准。
- **D2（协调者，2026-11-15）**：`space` / `tenant` 范围产物的每次正文读取都审计（一次一行、不含内容，审计失败即拒绝读取）；作者读取私有产物不审计（AC11）。理由：已发布内容离开了会话本人，读取记录是事后追查扩散（R65）与复制外泄的唯一依据；私有产物只是作者本人会话数据的副本，与会话时间线同等对待。
- **D3（协调者，2026-11-15，安全审查 H1 / M1–M3 与低项）**：`own` 空间的 `space` 发布 ≤ L1；紧急访问与临时授权来源只限本人；详情读取限流与审计顺序；规范化检测视图与拒绝 `Cf`；L3 产物随来源会话清理；每空间配额、未申请草稿 14 天、批量删除；批准带内容杂凑；每条审核路径行锁；列表不显示他人标题。

## 边界情况

- 同一 `artifactId` 重放（data-plane 重试）→ 幂等返回已建的产物；同一 id 已属于其他会话 → 409，工具返回 `服务暂不可用`。
- 作者在 `pending` 期间离开空间：审核照常（产物属于空间）；作者在重新加入之前看不到它。
- 经临时授权提交的产物：授权到期后作者也看不到（除非成为正式成员），14 天后删除。
- 审核人同时是作者：不出现在合格审核人中；唯一的空间负责人申请发布本人产物 → `artifact-no-reviewer`（请租户管理员为空间再指定一位负责人）。
- 空间 `defaultScope` 由 `space` 改为 `own`：L2 的 `space` 产物对作者以外的人立即不可见（AC6 读取时判定）。
- 会话路由在提交后变化：溯源记录提交时的判定，不追溯更新。
- 紧急访问在提交之后才开始：已提交的产物不受影响；之后提交的产物带 `break-glass`。
- `replaces` 指向已删除的版本：`参数不正确`；系列中全部版本被删后系列消失。
- 租户密钥不可用：提交与正文读取 503 `crypto-unavailable`，列表整体失败（规格 020 AC7）。
- 已发布版本被删除后，同系列的 `superseded` 版本不会自动恢复为 `published`。
- `tenant` 申请：第一次批准后产物仍为 `pending`、界面显示"待终审"；第一位审核人不能再批准；第一位是空间负责人或租户管理员均可，终审必须是另一位租户管理员；作者此时撤回 → 第一次批准一并清除。
- 租户只有一位租户管理员、来源空间负责人就是作者：`tenant` 审核人池不足 → `artifact-no-reviewer`。
- 审核人打开详情后作者撤回再重新申请：内容不变，杂凑仍一致，但需重新走自动检查与批准。
- 批量删除中有一个无权删除：403，一个也不删。

## 顺序与前置

- **4.3b**（列级加密、`ENCRYPTED_COLUMNS`）：必需，先合入。
- **4.4**（监督复核接口）与 **5.1** 的 server 复核令牌（规格 030 第 10 节 `typ: doc-review`）：申请发布需要；未合入时申请一律 503 `artifact-review-unavailable`（失败即拒绝），提交与私有查看照常。若 5.4 先于 5.1 合入，由 5.4 按规格 030 的设计实现该令牌扩展。
- **4.5**（`purge_session`）：已合入；本步在迁移中重建该函数以删除 L3 产物。
- **4.10**（执行者）：`seal_mode` 检查随 4.10 存在；4.10 之前没有执行者，该来源为空。
- **5.3**（`member_erase`、`handle_erase`、下线登记表）：先合入者建立机制，后合入者补本表的行（5.3 的完整性测试会强制）。
- 本步与 5.1–5.3、5.5 可并行；6.2 的模板 / 技能复用依赖本步。

## 不做

- 订阅 DSH 的 `present` / `deliverables/presented`，或读取工作目录中的文件（"不碰 DSH 内部"、空间实例不开文件工具）。
- 二进制交付物（表格、文档、图片）：模型在空间实例中没有文件工具；代码执行服务（5.5）的文件产物如需入库，另立规格。
- 产物在会话中的读取工具、模板与技能复用（6.2）；导入知识库。
- 编辑产物内容（只能由会话提交新版本）；人工降级。
- 下载按钮与导出；Markdown 渲染。
- 产物中的句柄显示真实标识。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按协调者决定：D1 全租户发布两人审核；D2 `space` / `tenant` 范围产物的每次正文读取都审计。
- 2026-11-15 按安全审查（H1、M1–M3、低项）与文档审查修订：`own` 空间的 `space` 发布 ≤ L1、`break-glass` / `grant` 来源只限本人（AC4、AC7，矩阵增行）；详情读取限流、事务外解密、审计插入为最后一条语句（AC11）；规范化检测视图覆盖标题、正文与意见，拒绝 `Cf`，句柄不要求边界（AC2）；L3 产物随来源会话清理（AC10）；每空间配额、未申请草稿 14 天、批量删除；批准带内容杂凑；每条审核路径行锁；终审为租户管理员、审计员不参与批准；列表不显示他人标题；关键决定重新编号；AC3 / AC8 / AC9 / AC12 / AC13 / AC14 写出具名测试与文件。

- 注记（2026-11-16，[规格 036](../036-agent-factory-presets/spec.md) 实施，步骤 6.2）：R66 的处置：产物以“导入为说明”进入 preset（规格 036 AC3，5.4 恢复时交付），不提供会话内的产物读取工具。
