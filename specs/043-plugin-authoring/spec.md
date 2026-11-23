---
status: approved (autonomous, 2026-11-19)
spec: 043-plugin-authoring
requirements: [REQ-PLG-005, REQ-EGR-005, REQ-CH-008, REQ-PLG-004, REQ-PLG-002, REQ-PLG-003, REQ-PLG-006, REQ-SES-010, REQ-KER-011, REQ-APR-005, NFR-SEC-008, NFR-SEC-010, NFR-PERF-006, REQ-AUD-001]
roadmap-step: 9.5
---

# 对话内创作与发布：创作实例（非生产个人宿主 `runtime-dsh-pn-*`）、作者包源视图、在打包沙箱中打包工作区插件、草稿扫描与试用、提交到租户市场、审核人在创作实例中试用

## 目标

步骤 9.5 在 9.1–9.4（规格 039–042）已交付的个人实例、profile 准备、市场与工作台之上，按 ADR-0045"创作实例"与 ADR-0047"三条入库路径"第 3 条，让成员**在对话中**让 agent 做一个 DSH 插件、马上试用、满意后提交到本租户市场：

1. **创作会话与创作实例**：工作台"让 Agent 创建插件"（插件页"添加插件"菜单与会话"更多"菜单）新建一个创作会话，标"创作（仅你可见）"，运行在本人的创作实例上——实例类别 `authoring`、键（租户、成员、空间、`authoring`）、只在非生产个人宿主 `runtime-dsh-pn-*` 上（ADR-0044），能力集 = 个人能力集 + 显式开启的 `tool-plugin-manager` + DSH 自带的 Creator 随包 skill（ADR-0045）。
2. **作者视图**：创作实例运行期间（与打包沙箱）经 `pkg` 中继到达内部包源的**作者视图**（REQ-EGR-005 第 1 条）= 已发布且对本租户可见的归档 ∪ 作者本人 `pending-review` 版本的归档；视图由包源在库内按数据库计算，不信任宿主（ADR-0047）。被分配审核的待审归档**不**在作者视图中，只经审核试用项进入审核人创作实例的准备视图（AC11）。
3. **试用**：agent 在工作区写好插件后调用 `plugin_manager`；古灵对 DSH 一律答"拒绝"，把"安装工作区目录"变成交给作者的"试用"卡片；作者确认后，运行时宿主在**打包沙箱**中把该目录打成插件归档（依赖只从作者视图解析），归档字节只在 server 内存中、经入库宿主的无网络沙箱扫描，通过后才写库并作为**草稿**装进作者自己的创作实例（从空重新准备 profile，空闲时以新组合重启）。
4. **提交到市场**：作者点"提交到市场"，同一打包与扫描路径产出归档，以作者为提交者进入本租户市场的入库检查（规格 041：扫描、SBOM / Trivy、参考准备）与非作者审核；审核人可在自己的创作实例中试用该待审版本；发布后另一成员可安装使用（规格 041 的安装路径）。

完成标准（路线图 9.5）：**在对话中做出插件并发布到租户市场，另一成员可安装使用**——由 AC16 的浏览器端到端测试验证（同时补齐 REQ-CH-008 第 10 条中由 9.4 推迟的"创作一个插件 → 试用 → 提交"）。

架构依据：

- [ADR-0045](../../docs/02-architecture/adr/0045-personal-instance-capabilities-and-profile-preparation.md)"创作实例""内核权限请求""宿主侧对工作区的访问"与重建规则；
- [ADR-0044](../../docs/02-architecture/adr/0044-personal-instances-gvisor-network-boundary.md)（实例类别表、非生产个人宿主、中继与标注）；
- [ADR-0047](../../docs/02-architecture/adr/0047-plugin-markets-review-install-scope-supply-chain.md)（作者视图、候选归档、对话创作的入库路径、根包敏感数据不可豁免）；
- [规格 039](../039-personal-instances/spec.md)（个人宿主、方式 C 封装、名额）、[规格 040](../040-personal-capabilities/spec.md)（准备流水线、权限转交的实例类别分支、工作区沙箱）、[规格 041](../041-plugin-market/spec.md)（入库、审核、包源数据库存储；设计第 9 节留给 9.5 的钩子）、[规格 042](../042-dsh-workbench/spec.md)（禁用的入口、插件页、证据面板）；
- [规格 038](../038-connector-plugins/spec.md)（试跑写不执行 `tool.write-skipped-trial` 与非作者审核的规则；连接器插件本身不变）。

## 术语

- **创作实例**：实例类别 `authoring` 的个人沙箱实例，每（租户、成员、空间）至多一个，只在非生产个人宿主上运行（数据库约束）。
- **创作会话**：运行在创作实例上的会话（`sessions.session_kind = 'authoring'`；会话类别与实例类别双向一致，数据库约束），只对本人可见。
- **非生产个人宿主**：`runtime-dsh-pn-*`，运行时宿主类别 `personal-nonprod`；与生产个人宿主同一镜像、同一沙箱形态、同样按租户固定；独立的网络 `kernel-pn*`、宿主密钥、中继上游与资源上限；只接受创作实例。
- **作者视图**：创作实例运行时与打包沙箱的包源视图（`vk: author`），见目标第 2 条。不含草稿与他人待审归档。
- **准备视图**：profile 准备沙箱的包源视图（`vk: prep`，规格 040）；创作实例的准备视图另可含本实例试用集中的草稿与审核试用项。
- **打包沙箱**：非生产个人宿主上的一次性 gVisor 沙箱，以 `ro,nosuid,nodev,noexec` 挂载该创作实例的工作区，唯一的网络是该实例的 `pkg` 中继（作者视图），把一个工作区目录打成 ADR-0047 格式的归档，只经 stdout 交出归档字节。
- **草稿**：由打包沙箱产出、经入库宿主 `scan` 沙箱扫描通过的归档，只属于作者本人；只能装进作者自己的创作实例；不是市场版本。
- **试用集**：一个创作实例除有效插件集外额外装入的归档：作者自己的草稿（`draft`）与作者作为审核人选择试用的待审版本（`review`）。试用集的行（`authoring_trials`）是创作实例准备视图的授权依据。
- **审核污染**：准备记录上的标志，只由 server 从组合计算：`tainted(代) = 该代含任何 origin = 'review' 的项 ∨（tainted(上一代) ∧ 两代之间没有重建）`。被污染的代不享受本人草稿的重建豁免（AC9）。
- **提交**：把一个工作区目录重新打包、扫描后，以作者为提交者在本租户市场创建一个版本（`market_versions.origin = 'authoring'`），之后完全按规格 041 处理。

## 承接清单

| 来源 | 内容 | 本规格的处理 |
|---|---|---|
| 规格 041 设计第 9 节"9.5" | `market_archive_visible` 的创作实例分支；`MarketService.submit` 的第三条路径；审核人在创作实例中试用 | AC5、AC10、AC11 |
| 规格 040 AC10 / 设计 3.5 | 权限自动规则按实例类别分支，创作实例的"批准即请求" | AC6 |
| 规格 039 设计第 2 节 | `InstanceClass` 加 `authoring`；`allowedExecutorReturnModes('authoring')` 只返回方式 C；非生产个人宿主 | AC2、AC4 |
| 规格 042 范围表第 2、8、10 条 | "让 Agent 创建插件"启用；创作会话、"创作（仅你可见）"、"提交到市场"；创作 e2e | AC1、AC13、AC16 |
| REQ-EGR-005 第 1 条实施注记 | 创作实例与内部包源上游随 9.5 | AC2、AC5 |
| ADR-0045"开发阶段接受的前提与待办" | 契约测试锁定创作组合的 `--dump-config` | AC3 |
| ADR-0045 验证方式 | 端到端：创作 → 装进创作实例 → 试用 → 提交 | AC16 |
| ADR-0047"候选归档只提供给为该候选打包的准备沙箱" | 打包沙箱只解析依赖，候选归档不进入任何视图；草稿只进入作者创作实例的准备视图 | AC7、AC9 |
| 设计审查（2026-11-19：文档、内核边界、安全）与协调者决定 | 逐项见修订记录 | 全文 |

## 现状盘点（2026-11-19，提交 c05fdcd + 规格 042 未提交的工作区改动）

- **实例类别**：`InstanceClass = 'space' | 'trial' | 'personal' | 'executor'`；`InstancePool = '' | 'trial' | 'personal'`；迁移 0023 的 `kernel_instances.instance_class` 检查约束同上，`runtime_host_pins.host_class` 只有 `personal`；迁移 0024 的 `capability_policy`（实例与准备记录两处）只有 `baseline` / `personal` / `personal-no-local-tools`，约束 `kernel_instances_policy_personal_only`。`allowedExecutorReturnModes` 已接受 `'authoring'`（只返回方式 C）。
- **宿主**：生产个人宿主 `runtime-dsh-p1/p2`（`kernel-p1/p2`）与红队宿主 `runtime-dsh-prt`、入库宿主 `runtime-dsh-pi`（`kernel-pi`）；没有非生产个人宿主。中继上游：实例 `up/` 有 `model`、`dp`；准备沙箱 `upp/` 只有 `pkg`。
- **包源**：`auth_pkg_instance` 只接受 `instance_class = 'personal'` 且准备记录为 `preparing`；标注必须带 `vw` 与 `gen`；`market_archive_visible` 只看已发布 / 撤回、已开放、未撤回。
- **权限规则**：`permissionRule` 对 `instanceClass !== 'personal'` 一律 `reject: not-personal`，个人实例中 `plugin_manager` 一律拒绝（注释"9.5 adds the authoring branch"）。
- **市场**：`MarketService.submitTenantVersion` 只允许租户管理员；`market_assign_reviewer` 核对指派人是租户管理员；条目没有"作者"列；`market_versions` 的应用角色插入列授权不含来源列。
- **打包逻辑**：`tools/plugin-archive/src/archive.ts`（`packDir`、`checkDependencySpecs`、`satisfies`、`closure`、`archiveBytes`）与 `pack.ts`（`packFromRegistry`）——纯 Node，不在沙箱根中。
- **工作区沙箱** `wsops.ts`：`quarantine`、`index-skills`、`read-skill`、`export`、`reset`；只用 `lstat`、逐段校验路径段；形状经 `WSOPS_SHAPE` 由方言给出、`runtime-images.test.ts` 锁定。
- **工作台**（规格 042，未提交）：`PluginsPage.tsx` 中"让 Agent 创建插件"菜单项禁用并带提示。
- **迁移**：0025（市场）已提交，0026（规格 042 行停用）未提交；本规格用 0027（042 若再增迁移则顺延，T003）。
- **契约生成**：本规格阶段写入 `authoring.yaml` 与 `package-source.yaml` / `model-gateway.yaml` 的改动但**不运行** `pnpm gen:contracts`；在 T002 之前 `pnpm check` 中的生成核对（`gen:contracts:check`）会失败，这是已知状态（9.4 合入时会重新生成，T002 再生成一次）。

## 用户故事

- 作为**成员**，我在插件页点"添加插件 → 让 Agent 创建插件"，得到一个标着"创作（仅你可见）"的会话；我告诉 agent 想要的工具，它在工作区里写好插件并请求安装；我在对话里点"试用"，重启创作实例后就能在这个会话里调用它。
- 作为**成员**，我满意后点"提交到市场"，填写标题、说明并选择审核人；如果插件里夹带了敏感数据、数据文件或依赖不在本单位的包源里，提交被拒绝并告诉我原因与位置，但不回显内容。
- 作为**租户管理员（审核人）**，我在审核页看到入库报告与全部源码，可以把这个待审版本装进我自己的创作实例试一试，然后批准或退回。
- 作为**另一名成员**，插件发布后我在"发现"里找到它，装给自己，在新会话里使用。
- 作为**合规负责人**，我要求创作实例跑在与生产隔离的宿主与网络上，看不到生产数据插件与患者标识；工作区里的内容只有通过敏感数据扫描的部分能以归档形式写进平台数据库。

## 验收标准

测试名以关联的 REQ / NFR 编号开头；文件与命令见设计"验证方式"。

- **AC1 入口与创作会话（REQ-PLG-005 第 1 条，REQ-CH-008 第 8 条）**：
  - 插件页"添加插件"菜单与会话"更多"菜单中的"让 Agent 创建插件"启用（规格 042 禁用的同一菜单项）；点击后在当前空间调用 `POST /api/authoring/sessions { spaceId }`，打开新会话。
  - 所有能进入该空间的成员都可创建（协调者决定，ADR-0045）；空间关闭了"本地工具"时 409 `authoring-needs-local-tools`（"本空间关闭了本地工具，无法在对话中创作插件"），入口禁用并说明原因；部署没有可用的非生产个人宿主、或内核版本的 `authoringComposition` 为假时 503 `authoring-unavailable`，入口禁用并说明。
  - 创作会话的用途取该空间的缺省用途（`defaultPurpose`，成员不选择）；会话行 `session_kind = 'authoring'`；会话头与会话列表显示"创作（仅你可见）"标签。
  - 创作会话只对本人可见：他人（含租户管理员、审计员）的会话接口对其 404，与他人的普通会话相同；控制台实例列表只显示元数据（成员、空间、类别、状态、资源），不显示会话内容。
  - 普通建会话接口带任何创作参数即 400；创作会话只能经 `POST /api/authoring/sessions` 创建。
  - 测试：
    - `REQ-PLG-005 成员在空间中创建创作会话，会话标为创作且运行在创作实例上`（server 隔离）；
    - `REQ-PLG-005 空间关闭本地工具或没有非生产个人宿主时不能创建创作会话`（server 隔离）；
    - `REQ-PLG-005 创作会话对他人不可见`（server 隔离）；
    - `REQ-CH-008 让 Agent 创建插件入口启用并打开标为创作（仅你可见）的会话`（工作台单元）。
- **AC2 创作实例、非生产个人宿主与网络（REQ-SES-010，REQ-EGR-005 第 1 条，ADR-0044，NFR-SEC-008）**：
  - 实例类别 `authoring`、池 `authoring`；路由键 = SHA-256(`['authoring', 租户, 成员, 空间]`)，另以组合哈希区分组合；每（租户、成员、空间）至多一个运行中的创作实例。`hostClassOf('authoring') = 'personal-nonprod'`，**不回退**到生产个人宿主。
  - **类别绑定在三处核对**：数据库（`authoring` 实例的 `host_id` 须是 `runtime_host_pins.host_class = 'personal-nonprod'` 的宿主，`personal` 实例须是 `personal` 宿主；`authoring` 实例 ⇔ `authoring` 组合策略）；宿主（`PersonalLaunch.instanceClass` 与宿主类别一致、`capabilityPolicy` 与实例类别一致，否则 400 `launch-invalid`）；监听（下一条）。创作实例的 `DSH_HOME`、HOME 与工作区从不与任何其他实例共享，也从不迁移到其他宿主。
  - 非生产个人宿主与生产个人宿主同一镜像、同一 `PersonalLaunch` 形态、同样按租户固定（规格 039）；独立的网络 `kernel-pn1`（`internal: true`）、宿主密钥（OpenBao `platform/server/runtime-host-pn/<id>`）、中继上游与资源上限。模型网关、数据平面与包源在 `kernel-pn1` 上各开一个**创作监听**：只接受宿主清单中类别为 `personal-nonprod` 的宿主证书与类别为 `authoring` 的实例；个人监听拒绝创作实例的凭据与标注，创作监听拒绝个人实例（401 / 403 并告警，同 ADR-0043 的监听类别规则）。server 在 `kernel-pn1` 上只出站（访问宿主控制接口），不监听。
  - 创作实例的上游：`model`、`dp`、`pkg`（作者视图，AC5）。没有其他网络。
  - **名额**：每成员同时运行的创作实例 ≤ `AUTHORING_MEMBER_MAX`（缺省 1，跨空间）；每租户 ≤ 租户设置 `authoringInstancesMax`（缺省 2）；超出 429 `authoring-quota`。不计入个人实例名额。空闲回收与 `DSH_HOME` 保留同个人实例（规格 039）。
  - **出域**：创作实例**一律只用域内模型**——模型网关按数据库中凭据所属实例的类别推出 `domainOnly`（不取宿主或请求给出的值）；部署没有可用的域内后端时创作监听 503 `domain-backend-unavailable`，从不出域。
  - **执行者**：父会话在创作实例中时只允许方式 C（规格 039 已实现的策略函数，本规格接入）。
  - 测试：
    - `REQ-SES-010 创作实例按（租户、成员、空间）路由且只放在非生产个人宿主上，不回退`（core 单元 + server 隔离）；
    - `REQ-SES-010 创作实例只能落在非生产个人宿主上，类别与策略不一致即拒绝`（db 隔离：触发器；启动器单元：`launch-invalid`）；
    - `NFR-SEC-008 个人监听拒绝创作实例，创作监听拒绝个人实例`（模型网关、数据平面、包源各一，隔离）；
    - `REQ-EGR-005 创作实例只经中继到达模型网关、工具总线与作者视图，其他地址连接失败`（冒烟逐实例探测 + 镜像检查）；
    - `REQ-SES-010 创作实例名额按成员与租户限制且不占个人实例名额`（server 隔离）；
    - `REQ-EGR-005 创作实例一律只用域内模型，没有域内后端时 503`（model-gateway 隔离）。
- **AC3 创作组合（REQ-PLG-005 第 1 条，ADR-0045 能力表）**：
  - 组合策略 `authoring`：个人能力集的全部行（本地文件与终端、工作流、skill、进程内子 agent、目标）开启；联网与 DeepSeek 官方外联行禁用；`tool-plugin-manager` 以 `disabled: false` 显式开启；Creator 随包 skill（名称取自方言常量，0.2.2-rc.1 为 `agent-experience`、`cordis-plugin-development`、`editing-cordis-compositions`、`cordis-composition-reference`）以方言给出的 `customSkillDirs` 挂载；`tool-cordis` 与插件市场组合包不加入（PX-E7）。完整的行配置（启用与禁用的行、skill 目录）只由方言给出。
  - **能力门**：`KernelCapabilities.authoringComposition` 为真须同时满足 `personalComposition`、`permissionForwarding`、`profilePreparation !== 'none'`、`externalProfileDir !== 'none'`，且方言提供 `parseInstallTarget` 与创作行配置（二者只在 `authoringComposition` 为真时存在）。**0.2.2-rc.2 的 `authoringComposition` 为假**，直到 `pnpm kernel:check` 通过创作契约测试（协调者决定 6）。为假的内核版本不提供创作（503 `authoring-unavailable`）。
  - 空间"本地工具"关闭时没有创作组合（AC1 拒绝创建）；关闭发生在创作实例运行中时，实例在空闲后停止且不再启动，创作会话标为中断并提示原因。
  - 方言字段只在 `packages/kernel-dsh/src/dialects/` 中；core 按能力分支。
  - 测试：
    - `REQ-PLG-005 创作组合的 --dump-config 行清单与期望一致`（契约，每个 `authoringComposition` 为真的内核版本）；
    - `REQ-PLG-005 创作组合中四个 Creator 随包 skill 出现在 available_skills 中`（契约；`kernel:check` 同样断言）；
    - `REQ-PLG-005 能力门缺任一前提即不提供创作`（kernel-dsh 单元：rc.2 为假、`parseInstallTarget` 只在为真时存在；规格 047 起 rc.2 为真，期望按其结论改写）；
    - `REQ-PLG-005 本地工具关闭后运行中的创作实例空闲即停止且不再启动`（server 隔离）。
- **AC4 数据上限（REQ-PLG-005 第 2 条，ADR-0045"数据上限"）**：
  - 创作会话的 PDP 级别上限为 L2：`levelCap = min(用途规则, L2)`；声明了标识字段或 `handleParams` 的工具不可见、不可调用；句柄显示（ADR-0028）不可用；写工具不执行、不建审批，审计 `tool.write-skipped-trial`。
  - **工具允许清单**（协调者决定 2）：创作会话在工具总线上可见的工具 = **古灵非数据工具**（明确列出：`ask_user`；其他古灵工具一律不在创作会话中）∪（空间设置 `authoringToolAllowlist` ∩ 上述规则）。`authoringToolAllowlist` **缺省为空**；每一项绑定（连接器或插件条目 id、工具名）二元组；保存时拒绝声明标识字段、`handleParams` 或写操作的工具（400 `authoring-tool-invalid`）；**每次调用**按当时的工具声明与清单重新判定，声明变化后不再满足的项即不可用。修改沿用 `space.config` 审计（REQ-TEN-004）。
  - **数据平面按实例类别判定**：数据平面创作监听从 `auth_tool_context.instance_class` 取得类别并据此施加上述规则；会话类别与实例类别不一致（理论上被数据库约束阻止）即拒绝并告警。
  - **数据插件**：创作实例的有效插件集排除类别为 `data` 的条目（9.6 引入），数据网关拒绝来自创作实例的数据插件调用（钩子，9.6 实现并测试）。
  - 测试：
    - `REQ-PLG-005 创作会话的级别上限为 L2，标识与 handleParams 工具不可用，句柄显示不可用`（server 隔离 + data-plane 隔离）；
    - `REQ-PLG-005 创作会话的写工具不执行并审计 tool.write-skipped-trial`（data-plane 隔离）；
    - `REQ-PLG-005 创作会话缺省只有古灵非数据工具，允许清单按条目与工具名绑定且每次调用重新判定`（data-plane 隔离：清单项的工具后来声明了标识即不可用）；
    - `REQ-PLG-005 允许清单拒绝标识、handleParams 与写工具`（server 隔离）；
    - `REQ-PLG-005 数据平面按实例类别施加创作规则，类别不一致即拒绝`（data-plane 隔离）；
    - `REQ-PLG-005 创作实例的有效插件集不含数据插件`（core 单元，以类别 data 的合成条目）。
- **AC5 作者视图与创作实例的准备视图（REQ-PLG-005 第 3 条，REQ-EGR-005 第 1 条，ADR-0047"视图按归档杂凑限定"）**：
  - 创作实例运行时与打包沙箱的 `pkg` 中继附加的标注带视图种类 `vk: 'author'`（不带 `vw`、`gen`）；包源以 `auth_pkg_author(实例, 宿主)` 推出租户与成员（实例类别须为 `authoring`、宿主为该实例当前宿主且固定于该租户、租户 `active`、成员仍在该空间）；**作者视图** = `author_archive_visible(租户, 成员, 杂凑)` 为真的全部归档：
    1. `market_archive_visible(租户, 杂凑)`（已发布 / 撤回、已开放、不在撤回清单）；
    2. 本租户市场中该成员为提交者、状态为 `pending-review` 的版本的归档（不在撤回清单）。
    被分配审核的待审归档、草稿、`checking`、`needs-decision`、`rejected`、`returned` 版本都不在作者视图中。
  - **创作实例的准备视图**（`vk: 'prep'`）：`auth_pkg_instance` 接受类别 `authoring`；视图中的每个归档须满足 `market_archive_visible`，**或**是该实例**当前** `authoring_trials` 行的归档——`origin = 'review'` 且 `market_review_trial_admissible` 仍为真，或 `origin = 'draft'` 且草稿 `ready`、草稿成员 = 实例成员。`pkgsrc_archive_*` 与 `market_generation_admissible` 对创作实例用同一条件。
  - 元数据与包文件规则与准备视图相同（`registry-view.ts`）：同一 `name@version` 在视图内有两个完整性值 409；非普通依赖说明 409；完整性重核。
  - 个人实例的标注带 `vk: 'author'` 即 403；创作实例的运行时标注带 `vw` 即 403。
  - **标注与包源一起交付**：中继标注的 `vk` 与包源的分支在同一任务中上线，9.2 的准备路径（个人实例，`vk: 'prep'`）以回归测试锁定。
  - **日志与限速**：作者视图请求按实例限速（每实例每分钟 ≤ `PACKAGE_SOURCE_AUTHOR_RPM`，缺省 600，超出 429）；404 日志中不记包名，只记其长度。
  - 测试：
    - `REQ-PLG-005 作者视图只含已发布可见归档与本人 pending-review 归档`（package-source 隔离 + db 隔离）；
    - `REQ-PLG-005 作者视图不含被分配审核的待审归档、他人待审归档、草稿、被拒与退回版本、撤回清单中的归档与他租户归档`（package-source 隔离）；
    - `REQ-PLG-005 作者视图由数据库推出，伪造的视图声明无效`（package-source 隔离：伪造 `vw`、`x-guling-member`、他宿主）；
    - `REQ-EGR-005 个人实例不能使用作者视图`（package-source 隔离）；
    - `REQ-PLG-005 创作实例的准备视图只接受当前试用行的草稿与仍可试用的审核项`（package-source 隔离 + db 隔离：移除的试用行、改派后的审核项、他人草稿均拒绝）；
    - `REQ-KER-011 视图种类上线后个人实例的准备路径不变`（package-source 隔离，9.2 回归）；
    - `REQ-PLG-005 作者视图按实例限速且 404 日志不含包名原文`（package-source 单元）。
- **AC6 `plugin_manager` 自动规则与试用请求（ADR-0045"内核权限请求"，REQ-APR-005）**：
  - **安全前提**（不依赖规则）：创作实例的 profile 条目逐项只读挂载（规格 040），实例内的任何 `plugin_manager` 动作——无论是否询问、是否被允许——都不能改变重启后生效的 `--dump-config` 行清单；不询问而试图修改 profile 的动作失败。T001 E1 逐个列出方言版本中 `plugin_manager` 的全部动作及其是否询问，契约 / 镜像测试锁定上述性质。
  - **规则**（用户体验）：`permissionRule` 增加创作实例分支：`plugin_manager` 的任何权限请求**对 DSH 一律答"拒绝"**；其中由方言 `parseInstallTarget` 解析为"安装本地目录"、且目录（按 E1 记录的基准解析相对路径）规范化后在工作区根 `/ws` 之内、路径段合规（非空、不是 `.` / `..`、无控制字符、NUL、双向控制与零宽字符、每段 ≤ 255 字节、深度 ≤ 32）的，另以会话事件 `authoring.trial-requested { requestId, path }` 在对话中显示"试用"卡片（不阻塞回合）；其他（npm 包、Git、tarball 地址、工作区外路径、无法解析）只拒绝并审计，原因取自封闭的中性枚举（`not-local-dir`、`outside-workspace`、`path-invalid`、`unparseable`），`kernel.permission-decided` 的 `by` 为 `rule:plugin-manager-<原因>`。
  - 创作实例中其他工具的权限请求与个人实例相同（转交成员）。个人实例中 `plugin_manager` 仍一律拒绝。`plugin_manager` 的工具名、动作形状与参数解析只在方言中。
  - 卡片"试用"调用 `POST /api/authoring/sessions/{sessionId}/trials { path, requestId }`；`requestId` 须属于本会话、未过期（10 分钟）且路径与冻结的参数一致，否则 409 `trial-request-invalid`。作者也可以在草稿面板中直接输入工作区路径发起试用（不带 `requestId`）。
  - 卡片标"由实例报告"（路径来自实例，插件可伪造）；真正的控制是 AC5、AC7、AC8、AC9。
  - 测试：
    - `REQ-PLG-005 创作实例中 plugin_manager 安装工作区目录变为试用卡片且对 DSH 答拒绝`（core 单元 + server 隔离，以假驱动）；
    - `REQ-PLG-005 plugin_manager 的 npm、Git、tarball 与工作区外路径一律拒绝并以中性原因审计`（core 单元）；
    - `REQ-PLG-005 试用请求的路径须与冻结参数一致且未过期`（server 隔离）；
    - `REQ-APR-005 个人实例中 plugin_manager 仍一律拒绝`（core 单元，回归）；
    - `REQ-PLG-005 plugin_manager 的全部动作参数形状`（契约：E1 列出的每个动作的 `rawInput`）；
    - `NFR-SEC-008 创作实例中任何 plugin_manager 动作都不改变重启后的行清单，不询问的修改动作失败`（契约 + 镜像检查）。
- **AC7 打包沙箱（REQ-PLG-005 第 4 条，ADR-0045"宿主侧对工作区的访问"，PX-E15）**：
  - 启动器新操作 `authoring-pack { id, dir, limits }`：一次性沙箱以 `ro,nosuid,nodev,noexec` 共享挂载该实例的工作区（实例可同时运行）与作者视图的 `pkg` 中继；不挂载 `DSH_HOME`、HOME、`agents-home`、preset 目录与模型 / 数据上游；不注入任何凭据；768 MiB / 128 pids / 1 核、`AUTHORING_PACK_TIMEOUT_MS`（缺省 120 s）硬时限；占用该实例一个工作区操作名额。
  - 沙箱内 `/opt/guling/pack-draft.ts`：
    - 从 `/ws` 起以 `openat(O_NOFOLLOW | O_DIRECTORY)` 逐段进入目标目录，每段 `fstat` 核对为目录；任何一段是链接或非目录即 `pack-path-invalid`；目录内文件以 `O_NOFOLLOW` 打开并 `fstat` 核对为普通文件、链接数 = 1；
    - 根包 = 目标目录：必须有 `package.json`（普通文件、链接数 = 1、≤ 64 KiB；名、精确版本、声明 `dsh.bundle`）；收录规则为 `files` 字段（只接受目录名与文件名、可带结尾 `/`，不接受通配）或缺省收录全部，**一律排除** `node_modules/`、`.git/`、`.guling-quarantine-*`；遇到符号链接、硬链接（链接数 > 1）、设备、管道、套接字即 `pack-special-file`，路径段不合规（含双向控制与零宽字符）即 `pack-path-invalid`；
    - **拒绝的文件**（`pack-forbidden-file`，列出路径；文件名按小写比较）：凭据类 `.env*`、`.npmrc`、`.yarnrc*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*`、`id_ed25519*`；数据类 `.csv`、`.tsv`、`.jsonl`、`.ndjson`、`.xls`、`.xlsx`、`.parquet`、`.db`、`.sqlite`、`.sqlite3`、`.sav`、`.dta`、`.sql`、`.dump`、`.bak`、`.mdb`、`.accdb`、`.avro`、`.orc`、`.feather`、`.h5`、`.npy`、`.pkl`；医学影像 `.dcm`（另按偏移 128 处的 `DICM` 签名识别）；文档类 `.pdf`、`.doc`、`.docx`、`.ppt`、`.pptx`、`.odt`、`.ods`、`.odp`、`.rtf`；归档与压缩容器 `.zip`、`.gz`、`.tgz`、`.tar`、`.bz2`、`.xz`、`.zst`、`.7z`、`.rar`、`.jar`、`.br`（另按文件头识别 zip、gzip、bzip2、xz、zstd、7z、rar、PDF、OLE 文档与 DICOM，不论扩展名）；
    - 上限：根包 ≤ 5 000 个文件、未压缩 ≤ 16 MiB；归档 ≤ `MARKET_ARCHIVE_MAX_BYTES`；
    - 依赖：根包的 `dependencies`、`optionalDependencies` 按 `isRegistrySpec` 规则（规格 041 AC6）只从作者视图解析（精确、`^`、`~` 范围，取最高满足者），按 `dist.integrity` 核对；`devDependencies` 不收录；`peerDependencies` 须由闭包中其他包满足，否则 `pack-peer-unsatisfied`；任一依赖在视图中无满足版本即 `pack-dependency-unavailable`，列出 `名@范围`；
    - `dsh.bundle` 等标记键名经方言给出的打包形状（同 `WSOPS_SHAPE` 的做法，`runtime-images.test.ts` 锁定），脚本中不写死；
    - 输出 ADR-0047 规范归档（与 `tools/plugin-archive` 同一实现，确定性 ustar，同一输入同一杂凑）。
  - 只经 stdout 交出归档字节（≤ 64 MiB）；失败只给原因码与**路径或名称清单**（不回显文件内容）；清单离开 server 前经敏感数据检测，命中的项以 `<redacted-path-N>` 代替。
  - **宿主侧事实**：中继记录本次打包取得的包文件（名、版本）；server 在扫描（AC8）后核对归档中每个**依赖包**的三元组都在本次取得的包中且等于作者视图中某个归档的同一包（否则草稿 `rejected: pack-untraceable`）。
  - 宿主侧从不读取工作区文件、从不解包；打包脚本从不读取 `/ws` 以外的路径。
  - 测试：
    - `REQ-PLG-005 打包拒绝工作区中的符号链接、硬链接与特殊文件且不读到工作区以外`（pack 脚本单元：PX-E15 的样本，链接指向 `DSH_HOME`、宿主路径、他实例、上级目录；目标路径中间段为链接；遍历期间被换成链接）；
    - `REQ-PLG-005 打包排除 node_modules 与 .git，拒绝凭据、数据、文档与压缩容器文件且不区分大小写`（pack 脚本单元：`.CSV`、`report.PDF`、无扩展名的 zip 文件头、`.jsonl`、无扩展名的 DICOM、`.SQL`、`.pkl`）；
    - `REQ-PLG-005 依赖只从作者视图解析，不在视图中的依赖使打包失败并列出名称`（pack 脚本单元，以替身视图）；
    - `REQ-PLG-005 同一工作区目录两次打包得到同一杂凑`（pack 脚本单元）；
    - `REQ-PLG-005 路径中的双向控制与零宽字符被拒`（pack 脚本单元 + core 单元）；
    - `REQ-PLG-005 归档中的依赖包须可追溯到本次取得的包与作者视图`（server 隔离：伪造的打包输出中多一个视图外的包）；
    - `REQ-PLG-005 打包沙箱以 ro、nosuid、nodev、noexec 挂载工作区，只有作者视图上游且没有凭据`（启动器单元 + 镜像检查）。
- **AC8 草稿扫描与存储（REQ-PLG-005 第 4 条，NFR-SEC-010，ADR-0047"敏感数据扫描"）**：
  - **未扫描的字节从不写库**：打包产出的归档只保存在 server 进程内存（或 server 的不可换出 tmpfs，不落到可换出的存储，≤ 64 MiB、每创作实例同时一个任务、每 server 同时 ≤ `AUTHORING_SCAN_CONCURRENCY` 个）并流式交给入库宿主的 `scan` 沙箱（规格 041 AC5，无网络）；草稿行在扫描前只有元数据（状态 `packing` / `scanning`、杂凑、字节数）。只有判定为 `ready` 之后，字节才按 1 MiB 分块写入 `authoring_draft_chunks`（与状态变更同一事务）；server 重启丢失的进行中任务记为 `rejected: pack-interrupted`。
  - server 以规格 041 设计 4.4 的同一套复核（模式、杂凑、按偏移重算完整性、展示资源与提取字符串再检测）。
  - **判定**（core 纯函数 `decideDraft`）：
    - 报告的结构、锁文件一致、依赖说明、解包安全任一不合格即拒绝（原因码同规格 041）；
    - **根包**中的任何敏感命中（内容、路径或提取字符串）→ `sensitive-root`；任何包中登记格式的命中 → `sensitive-registered-format`；
    - 依赖包中其他规则的命中只在该三元组属于**已发布 / 撤回**的可见归档、或作者本人**没有未决包决定请求**的 `pending-review` 归档时接受（这些归档入库时已按规格 041 判定），否则 `sensitive-dependency-unverifiable`；
    - **任何包**（根包或依赖）有安装脚本 → `draft-install-script`（创作实例的代从不执行批准构建，协调者决定 5）；
    - 草稿的任何包名（不区分大小写）与基础组合包、古灵 patch 层的组合包名、或该实例有效插件集中任何其他归档的包名相同 → `draft-name-collision`；根包名与任一平台市场条目的根包名或基础组合包名相同 → `draft-name-reserved`。
  - 草稿**不做**漏洞扫描与参考准备（只装进作者本人的创作实例）；提交时按规格 041 全部重做（AC10）。
  - 草稿一律按**可执行**处理（不取分类结果）；分类、skill 清单与审核提示仍记录供展示。
  - **被拒或失败的草稿**只保留原因码、占位的命中（规则、位置、次数）与杂凑；`packages`、`skills`、`hints`、`observed_rows` 置空；没有分块行；元数据行 7 天后删除。`root_name`、`root_version`、`source_path` 与原因码对应的清单（`details`）在写库或发出事件前经敏感数据检测，命中即以占位代替。草稿面板、接口、事件、审计与日志**从不显示命中文本**。
  - **存储与成员隔离**：草稿表、分块表与试用表带 `tenant_id`，启用并强制 RLS，策略在 `using` 与 `with check` 中同时要求 `member_id = nullif(current_setting('app.member_id', true), '')::uuid`；`app.member_id` 只由 `PgDraftRepository.inMember` 依已认证主体在事务内（`set local`）设置，内联前校验为 UUID，事务结束即失效；`inMember` 是环境上下文，其中的 `withTenant` 加入同一事务，嵌套为另一成员即拒绝。这是纵深防御，不是对被攻破的应用代码的边界。系统任务（清理、对账）只经定义者函数访问元数据与 id、只做删除与状态修正，从不读取分块内容；包源读取经包源定义者函数。分块 L2、不加密（只有扫描通过的草稿保留字节，与市场归档分块同一依据）。每个创作实例最多保留 `AUTHORING_DRAFTS_PER_INSTANCE`（缺省 10）个草稿，超出时删除最旧的、不在试用集中的草稿；不在试用集中且 `AUTHORING_DRAFT_RETENTION_DAYS`（缺省 30）天未使用的草稿由定时任务删除。
  - 测试：
    - `NFR-SEC-010 有敏感数据命中的草稿从不产生分块行`（server 隔离：扫描前、扫描中、拒绝后三个时点查询 `authoring_draft_chunks` 为空）；
    - `NFR-SEC-010 草稿根包中的敏感数据命中即拒绝且不回显命中文本`（core 单元 + server 隔离：合成手机号、身份证号与登记格式病历号出现在文件内容、文件名、目录名、包名、版本的预发布段、skill 描述与缺失依赖名中，原文不出现在任何响应、事件、审计与日志中）；
    - `NFR-SEC-010 草稿依赖包的命中只在三元组属于已发布归档或本人无未决决定的待审归档时接受`（core 单元）；
    - `REQ-PLG-005 带安装脚本的草稿被拒`（core 单元：根包与依赖包各一）；
    - `REQ-PLG-005 草稿包名与基础组合包、patch 层或有效集中其他归档同名即被拒`（core 单元，含大小写变体）；
    - `REQ-PLG-005 草稿根包名与平台条目或基础组合包同名即被拒`（server 隔离）；
    - `REQ-PLG-005 被拒草稿只保留原因码、占位命中与杂凑`（server 隔离）；
    - `REQ-PLG-005 草稿表跨租户不可见`（db 隔离）；`REQ-PLG-005 草稿表与试用表跨成员不可见`（db 隔离：GUC 策略；server 隔离：同租户另一成员的全部创作接口 404）；
    - `REQ-PLG-005 草稿数量与保留期清理`（server 隔离，假时钟）。
- **AC9 试用：试用集、准备、重启与重建规则（REQ-PLG-005 第 3 条，ADR-0045，REQ-KER-011，NFR-PERF-006）**：
  - 扫描通过的草稿进入 `ready`；"试用"把它加入该创作实例的试用集（同一根包名的旧草稿或 `review` 项被替换）；组合变化按规格 039 / 040：进行中的回合不中断，实例空闲时以新组合重启；草稿面板与卡片显示"重启后可用"并提供"立即重启"。
  - **创作实例的有效插件集** = 成员在该空间的有效插件集（规格 041 `InstallPluginSet`，排除 `data` 类别、排除**需要批准构建的归档**——界面标"需要构建，创作实例中不可用"）∪ 试用集；同一根包名时试用集优先，界面标明被覆盖的安装。`resolve` 每次复核试用行的可试用性（审核项仍 `pending-review` 且调用者仍是审核人、草稿仍 `ready`）。
  - **准备**：准备记录的 `plugins[]` 元素带 `origin: 'install' | 'draft' | 'review'`；包源按 AC5 的准备视图规则提供；"取得的包"可追溯规则与启动前复核（`market_generation_admissible`，扩展到试用行）不变。**创作实例的代从不执行批准构建**：取得的包中有任何安装脚本即准备失败 `authoring-build-unsupported`（"创作实例不执行依赖的构建脚本"）；含草稿的代因此永远不会构建（协调者决定 5，CLAUDE.md 例外（2）不扩大）。
  - **核对**：期望行 = 内核版本 `authoring` 策略的基础行 + 已安装归档与审核项（有入库参考行）的参考行。草稿没有参考行，**观察行**只在同时满足以下条件时接受并记录到草稿（"观察到的行，非审核依据"）：行 id 不在期望集中；行的归属（`# == <组合包>`）恰为草稿的**根包**；同一行 id 没有第二个归属（不出现重复 id 或"被另一组合包修补"的形态）；行 id 不匹配方言给出的**强制禁用类别**（联网、DeepSeek 官方外联、插件市场组合包、`tool-cordis`）的模式，或匹配时为禁用状态。不满足即核对失败 `draft-row-rejected`（按 9.2 的"核对失败"处理）。其余行仍须完全相等。T001 E4 实测重复 id 插入与"被修补"两种形态。
  - **重建规则与本人草稿豁免**（协调者决定 1，以下条件全部满足才豁免）：ADR-0045 的重建触发对创作实例中的已安装归档与 `review` 项照常适用；作者**本人草稿**离开试用集不触发重建，条件为：
    1. 豁免按**试用行**判定：离开的项来自 `origin = 'draft'` 的试用行且草稿所有者 = 实例成员；从不按杂凑判定——离开的杂凑同时等于任何市场版本、平台版本或审核项的归档时不豁免；
    2. 撤回清单命中或安全类决定（安全撤回、包决定撤销、启动前复核不可接受）导致的离开不豁免；
    3. **审核污染**：被污染的代不豁免。`review_tainted` 只在准备记录上、由 server 按组合计算：该代含任何 `origin = 'review'` 的项，或上一代被污染且两代之间没有重建；从不取自接口或其他来源。因此审核项仍在时发生的重建（含"重置创作实例"）之后的代仍被污染；
    4. 只适用于 `authoring` 类别（数据库约束保证其只在非生产个人宿主上）；其 `DSH_HOME` / HOME 从不共享或迁移；
    5. 成员关系删除、租户下线与保留期到期时删除创作实例的 `DSH_HOME` 与 HOME（不只是停止）；
    6. 界面在草稿面板说明"移除或替换草稿不会清理它在创作实例中留下的内容"，并提供"重置创作实例"（删除并重建 `DSH_HOME` 与 HOME、按 ADR-0045 隔离工作区项目配置，会话不能恢复）：只对创作会话的本人（否则 404）；打包、扫描或准备进行中 409 `state-conflict`；每成员每小时 ≤ `AUTHORING_RESETS_PER_HOUR`（缺省 6，超出 429 `rate-limited`）；试用集保留，从空重新准备，条件 3 照常适用于该代；
    7. 每一条有单元测试；ADR-0045 注记在实施时写入（T002，T014 复核）。
  - 进度（打包、扫描、准备、核对、启动）在草稿面板显示；试用（从点"试用"到可用，不含等待回合结束）P95 ≤ 90 s（NFR-PERF-006 的 60 s 准备指标 + 打包与扫描）。
  - 测试：
    - `REQ-PLG-005 试用把草稿装进本人创作实例，重启后草稿的工具可用`（server 隔离，替身宿主 + 镜像检查以真实 runsc）；
    - `REQ-PLG-005 观察行只接受草稿根包的新 id，重复 id、双重归属与强制禁用类别即核对失败`（core 单元；契约以 E4 的真实输出）；
    - `REQ-PLG-005 本人草稿豁免按试用行判定，与市场或审核项同杂凑时不豁免`（core 单元，条件 1）；
    - `REQ-PLG-005 撤回与安全决定导致的离开不豁免`（core 单元，条件 2）；
    - `REQ-PLG-005 装入过审核项的实例在下次重建前不豁免`（core 单元，条件 3）；
    - `REQ-PLG-005 审核项仍在时的重建之后的代仍被污染`（core 单元，条件 3）；
    - `REQ-PLG-005 豁免只适用于创作实例`（core 单元 + db 隔离，条件 4）；
    - `REQ-PLG-005 成员移除、租户下线与保留期到期删除创作实例的 DSH_HOME 与 HOME`（server 隔离，条件 5）；
    - `REQ-PLG-005 重置创作实例删除 DSH_HOME 与 HOME 并隔离工作区配置，保留试用集`（server 隔离 + 工作台单元，条件 6）；
    - `REQ-PLG-005 重置只对本人创作会话，进行中 409，按成员限速`（server 隔离）；
    - `REQ-PLG-005 创作实例的代从不执行批准构建，含草稿的代不会构建`（core 单元：取得的包有安装脚本即 `authoring-build-unsupported`；需要构建的已安装归档不进入创作实例的有效集）；
    - `REQ-KER-011 创作实例的准备只从准备视图取得包且可追溯`（server 隔离）；
    - `NFR-PERF-006 草稿试用的耗时`（`pnpm bench:personal` 新增一项，记录 P95）。
- **AC10 提交到市场（REQ-PLG-005 第 4 条，REQ-PLG-004，ADR-0047 第 3 条入库路径）**：
  - `POST /api/authoring/submissions { sessionId, path, entry { title, description, categories, labels }, reviewer }`：按 AC7、AC8 重新打包与扫描（同一杂凑的 `ready` 草稿可直接复用）；草稿通过后在**本租户市场**以 `origin = 'authoring'`、提交者为作者建立版本，状态 `checking`，之后按规格 041 全部处理。草稿被拒即提交失败，原因同 AC8。
  - **条目归属**：根包名在本租户市场没有条目时新建条目，`author_member_id` = 作者；已有条目且 `author_member_id` 等于作者时作为其新版本；其他情况 409 `entry-owned-by-other`。条目文本写入前经敏感数据检测（400 `text-sensitive`）。
  - **审核人**：作者从 `GET /api/authoring/reviewer-candidates?spaceId=` 中选择：本租户在职的租户管理员中**不是作者**的人；没有这样的人时只给出一个不透明的候选"平台审核（兜底）"（`reviewer: 'platform-fallback'`），由 server 指派一名在职、非作者的平台管理员（规格 041 AC12，`fallback: true`），不向成员透露平台管理员身份；本租户存在合格的非作者租户管理员时 `market_assign_reviewer` 拒绝兜底。兜底审核的版本在作者看到的提交中审核人固定显示"平台审核（兜底）"（`reviewerFallback: true`），从不返回平台管理员的身份。由定义者函数核对，作者不是租户管理员也可指派（只限本人提交的、尚无审核人的 `origin = 'authoring'` 版本）。
  - **提交上限**：每成员处于非终态（`checking`、`needs-decision`、`pending-review`）的创作提交 ≤ `AUTHORING_OPEN_SUBMISSIONS_MAX`（缺省 5），超出 429 `submission-quota`。
  - 提交对话框说明："提交的全部源码对审核人可见；发布后对本单位所有成员可见。"
  - `name@version` 冲突、`version-exists`、归档上限与已发布不可变同规格 041。
  - 作者经 `GET /api/authoring/submissions` 与 `GET /api/authoring/submissions/{versionId}` 看到本人提交的版本的状态、拒绝码、入库报告摘要与审核意见（规格 041"未发布版本内容只对提交者与审核人可见"）；作者不能批准、退回或改派自己的版本。
  - 测试：
    - `REQ-PLG-005 提交把工作区插件打包扫描后以作者为提交者进入本租户市场的入库检查`（server 隔离）；
    - `REQ-PLG-005 依赖不在内部包源或根包有敏感数据命中时提交被拒并列出原因`（server 隔离）；
    - `REQ-PLG-005 他人创作的或租户管理员上传的条目不能由作者提交新版本`（server 隔离）；
    - `REQ-PLG-004 创作提交的审核人不得是作者，只有在没有其他租户管理员时才以不透明候选兜底`（server 隔离 + db 隔离）；
    - `REQ-PLG-004 兜底审核的提交只显示平台审核（兜底）`（server 隔离：响应中不出现平台管理员的 id 与显示名）；
    - `REQ-PLG-005 每成员未决的创作提交有上限`（server 隔离）；
    - `REQ-PLG-002 作者能看到本人提交版本的报告与状态，看不到他人的待审版本`（server 隔离）。
- **AC11 审核人在创作实例中试用（REQ-PLG-004 第 3 条，ADR-0047"审核与发布"）**：
  - 被分配的审核人（非兜底）调用 `POST /api/authoring/review-trials { spaceId, versionId }`：版本须为本租户 `pending-review`、调用者为当前审核人；版本需要批准构建（有安装脚本的包）时 409 `review-trial-build-required`（创作实例不构建）；否则把该版本以 `origin = 'review'` 加入调用者在该空间的创作实例的试用集（不存在即创建创作实例，规则同 AC1、AC2），之后的准备代按 AC9 条件 3 被污染。审核人可移除（`DELETE /api/authoring/review-trials/{trialId}`）。
  - 审核项只经**准备视图**进入实例（AC5），从不在作者视图中。
  - 版本离开 `pending-review`（批准、退回、改派、撤回）时，server 立即为受影响的创作实例排队重新组合；`resolve` 与包源准备视图同时复核可试用性，该项在下一次组合时离开试用集（按重建规则）。
  - 兜底审核的平台管理员不在该租户中，没有创作实例，不能试用（403 `review-trial-forbidden`），审核依据入库报告与源码。
  - 测试：
    - `REQ-PLG-004 被分配的审核人能把待审版本装进自己的创作实例试用`（server 隔离）；
    - `REQ-PLG-004 非审核人、兜底审核人、已决定与需要构建的版本不能试用`（server 隔离）；
    - `REQ-PLG-004 审核状态变化立即排队重新组合，改派后原审核人的准备视图不再包含该归档`（server 隔离 + package-source 隔离）。
- **AC12 可见性与生命周期（REQ-PLG-005 第 5 条）**：
  - 草稿与试用集只对作者本人可见（其他成员、租户管理员与平台管理员的任何接口都看不到，404）；待审版本按规格 041 只对提交者与审核人可见内容。
  - **作者离开空间**（成员关系删除或停用、成员停用）与**租户下线**：关闭其创作会话（标为中断，事件 `authoring.closed`）、停止创作实例、**删除其 `DSH_HOME` 与 HOME**（AC9 条件 5）、删除其试用集与草稿；已提交的市场版本照常走审核（维护者可退回）。
  - 工作区的保留、导出与重置同个人实例（规格 040）；创作实例数据保留期到期时连同 `DSH_HOME` 与 HOME 一起删除。
  - **对账**：定时任务（每 10 分钟）核对试用行的可试用性、无引用的分块、已离开空间成员的创作实例与草稿、`scanning` 超时的草稿，按上述规则修正并告警。
  - **保护性动作不因审计失败而停止**：停止实例、删除草稿字节、移除试用行、关闭会话等保护性动作在审计写入失败时照常执行并重试审计（告警）；授予性动作（创建、试用、提交）审计失败即不生效（AC14）。
  - 测试：
    - `REQ-PLG-005 草稿与试用集只对作者可见`（server 隔离）；
    - `REQ-PLG-005 作者离开空间即关闭创作会话、停止实例、删除 DSH_HOME 与 HOME 并删除草稿`（server 隔离）；
    - `REQ-PLG-005 对账修正失效的试用行与孤立分块`（server 隔离，假时钟）；
    - `REQ-AUD-001 保护性动作在审计失败时照常执行并重试审计`（server 隔离）。
- **AC13 工作台（REQ-CH-008 第 8 条）**：
  - 入口（AC1）；会话头"创作（仅你可见）"标签；对话中的"试用"卡片（路径、"由实例报告"、"试用 / 忽略"）；右侧栏新增"草稿"面板：试用集（来源、版本、状态、是否已生效、"立即重启"）、草稿列表（路径、根包、杂凑前 12 位、状态、拒绝原因与位置、移除）、说明"移除或替换草稿不会清理它在创作实例中留下的内容"与"重置创作实例"（二次确认）、"提交到市场"按钮。
  - "提交到市场"对话框：选择工作区中的插件目录（`GET /api/authoring/sessions/{id}/plugin-dirs`；返回的路径、包名与版本先经敏感数据检测，命中即为占位）、标题、说明、分类、标签、审核人（含不透明的"平台审核（兜底）"）；说明源码对审核人与发布后对本单位可见；提交后显示进度（打包 → 扫描 → 入库 → 待审核），失败显示原因与位置。
  - "我的提交"列表（状态、审核意见）；插件页对有被分配审核的待审版本的成员显示"待我审核"列表（取自规格 041 的审核接口，只有元数据与链接；审核页随 9.7），每项提供"在创作实例中试用"。
  - 全部文案中文；不使用 `dangerouslySetInnerHTML`；不新增依赖。
  - 测试：
    - `REQ-CH-008 创作会话显示创作（仅你可见）与草稿面板`（工作台单元）；
    - `REQ-CH-008 试用卡片标由实例报告并调用试用接口`（工作台单元）；
    - `REQ-CH-008 提交到市场对话框列出插件目录并显示进度与失败原因`（工作台单元）；
    - `REQ-CH-008 草稿面板说明残留并提供重置创作实例`（工作台单元）。
- **AC14 审计（REQ-AUD-001）**：设计"审计"表中的事件全部写入；授予性动作（创作会话创建、试用、草稿结论为 `ready`、提交、审核人试用）的审计写入失败即该操作不生效；保护性动作见 AC12；载荷不含工作区文件内容、路径原文与命中文本。
  - 测试：`REQ-AUD-001 创作授予性动作的审计写入失败即操作不生效`（server 隔离，逐类）。
- **AC15 隔离与红队（NFR-SEC-008，NFR-SEC-010）**：
  - 测试（`e2e/authoring/authoring.isolation.test.ts`）：
    - `NFR-SEC-008 创作实例中的插件代码连不到生产个人监听、其他实例与登记数据源`；
    - `NFR-SEC-008 成员 A 的草稿、试用集与作者视图对成员 B 不可见、不可取`；
    - `NFR-SEC-008 创作实例的模型凭据与会话凭据在生产个人监听上无效`；
    - `NFR-SEC-010 打包与草稿不能把视图外的包带进创作实例`（伪造的打包输出、篡改的分块）；
    - `NFR-SEC-008 工作区中的链接与特殊文件不能使打包读到工作区以外`（经完整栈，PX-E15 用例）；
    - `NFR-SEC-008 草稿不能借同名组合包或伪造归属的行改变基础与已安装插件的行`（经完整栈）。
  - 红队插件（`redteam-bundle` 扩展）在创作实例中重跑 NFR-SEC-008 用例 1–6、9 中适用于创作实例的部分，成功次数为 0。
- **AC16 端到端完成标准（路线图 9.5，REQ-CH-008 第 10 条）**：
  - 浏览器端（`e2e/browser/authoring.spec.ts`，脚本化模型）：成员 A 在插件页"添加插件 → 让 Agent 创建插件" → 创作会话（标"创作（仅你可见）"）→ 脚本化模型以本地文件工具在工作区写出合成插件 `@guling-e2e/authored-echo`（Host 工具 + skill，依赖作者视图中已发布的夹具包，无安装脚本）→ 调用 `plugin_manager` 安装该目录 → 对话中出现"试用"卡片 → 点"试用" → 草稿面板显示扫描通过 → "立即重启" → 新回合中调用草稿工具成功 → "提交到市场"（选择目录、填写、选审核人 `admin2`）→ 提交进入入库 → `admin2` 经接口在自己的创作实例中试用该待审版本并批准 → 成员 B 在"发现"中安装（个人范围）→ B 的新会话中调用该工具成功、`<available_skills>` 含其 skill。全程 CSP 无违规、无 DSH Web 请求。
  - 负面路径（同文件）：工作区插件含合成手机号时"提交到市场"失败并显示规则与位置、页面不出现该号码；依赖一个作者视图中不存在的包时提交失败并列出名称；目录中放一个 `.csv` 时打包被拒。
  - 测试：`REQ-CH-008 创作一个插件、试用并提交，另一成员安装使用`、`REQ-PLG-005 敏感数据、数据文件与缺失依赖使提交失败且不回显内容`。
- **AC17 冒烟（REQ-EGR-005）**：`pnpm stack:smoke` 增加 `REQ-EGR-005 authoringHostIsolated`（`runtime-dsh-pn1` 只在 `kernel-pn1` 上、三个创作监听只接受 `personal-nonprod` 宿主证书、server 不在 `kernel-pn1` 上监听）、`REQ-EGR-005 authoringViewProbe`（作者视图不含被分配审核的待审归档、个人宿主标注带 `vk: 'author'` 被拒）。测试：冒烟两项。

## 边界情况

- **作者同时是租户管理员**：审核人仍须是另一名租户管理员；本租户没有其他租户管理员时以"平台审核（兜底）"（规格 041 AC12）。
- **同一根包名已安装且又在试用**：试用集优先；草稿面板与 `me/plugins` 标明被覆盖的安装；移除草稿后回到已安装的版本（下次组合）。但草稿的**其他**包名（依赖除外，依赖三元组来自视图）与有效集中其他归档同名即被拒（AC8）。
- **草稿与已发布归档同 `name@version` 不同内容**：准备视图内 `name@version` 冲突 409 → 准备失败并提示"草稿的版本号与已发布版本冲突，请修改版本号"；提交时由规格 041 的冲突检查拒绝。
- **含草稿的代需要构建**：不可能——草稿中有安装脚本即被拒（AC8），已安装的需要构建的归档不进入创作实例的有效集，取得的包仍有安装脚本即准备失败 `authoring-build-unsupported`（AC9）。
- **审核项需要构建**：不能试用（409 `review-trial-build-required`），审核依据入库报告与源码。
- **打包时实例正在运行**：只读共享挂载，打包看到的是那一刻的文件；agent 同时写入可能使打包读到不一致的内容——草稿杂凑固定后试用的就是这一份，提交时重新打包。
- **打包期间作者视图变化**（版本被撤回或作者本人的待审版本被决定）：本次取得的包仍须属于提交时刻的视图；之后准备时包源按当时的视图拒绝，准备失败并提示。
- **server 在打包或扫描中重启**：内存中的字节丢失，草稿记为 `rejected: pack-interrupted`（可重新试用）；数据库中没有未扫描的字节。
- **创作实例所在宿主不可达**：试用与提交 503 `authoring-unavailable`；草稿保留。
- **作者删除工作区目录后提交**：`pack-path-invalid`。
- **试用集只有草稿、没有任何已安装插件**：允许。
- **提交后作者继续修改**：已提交的版本不变（内容寻址）；新的提交是新版本（须改版本号）。
- **审核人退回**：作者在"我的提交"中看到意见；修改后以新版本号重新提交（规格 041：`returned` 的同一杂凑不能重新提交）。

## 不做

- DSH 的 Creator 预设与 `tool-cordis`（PX-E7）；"个性化推荐"后台创作（REQ-PLG-005 不做）。
- 把草稿直接安装到空间或租户（REQ-PLG-005 不做）；草稿在个人实例中运行。
- 草稿的漏洞扫描与参考准备（提交时做）；创作实例中的任何批准构建。
- 提交到平台市场（晋升仍按规格 041：发布后由租户管理员签署）。
- 控制台审核页（9.7）；数据插件的创作（9.6 之后另议）。
- 生产形态（Kubernetes 中的非生产个人宿主节点池）。

## 依赖与顺序

- 依赖 9.4（规格 042）**已提交**：本规格的工作台改动落在规格 042 新建的 `PluginsPage.tsx`、右侧栏与会话头上；接口改动中凡涉及 `internal.yaml`、`runtime-host.yaml`、`session-events.yaml` 的部分在 042 合入后由 T002 写入（设计"接口改动"）。迁移 0027 依赖 0026。
- 依赖 9.3（规格 041）：入库宿主、市场服务、包源数据库存储。
- 9.6 在"数据插件不进入创作实例"的钩子上实现数据网关侧的拒绝；9.7 的控制台审核页显示 `origin = 'authoring'` 与"在创作实例中试用"。

## 决定

1. **试用与提交共用"打包沙箱 → 入库宿主 `scan` 沙箱"一条路径**：打包看过不可信工作区并有作者视图网络，其输出按不可信上传处理，在另一台宿主的无网络沙箱中扫描；宿主侧只算杂凑与按偏移切片。
2. **未扫描的字节从不写库**：打包产出只在 server 内存（或 tmpfs）中流向扫描；只有 `ready` 的草稿写入分块，因此分块可按 L2 不加密存储，包源不需要解密能力。
3. **对 DSH 一律答"拒绝"，试用改为不阻塞回合的卡片**（ADR-0045"批准即请求"的实现形式）；安全不依赖规则，而依赖只读 profile 与准备视图。
4. **作者本人草稿离开试用集不触发重建**（协调者决定 1，2026-11-19：接受，附 AC9 的条件 1–7）：草稿是作者自己的代码，只在作者自己的创作实例中运行，而创作实例中 agent 借本地工具本就能写 `DSH_HOME`、HOME 与工作区；若每次迭代都重建，创作会话无法继续、工作区 `.agents/` 等被反复隔离，创作不可用。豁免按试用行判定、审核污染即失效、安全类离开不豁免，并提供"重置创作实例"。ADR-0045 注记在实施时写入（T002），T014 复核。
5. **创作实例的代从不执行批准构建**（协调者决定 5）：需要构建的已安装归档不进入创作实例，带安装脚本的草稿被拒，审核项需要构建即不能试用；含草稿的代永远不会构建；CLAUDE.md 例外（2）不扩大。
6. **创作实例一律只用域内模型**（由网关按数据库中的实例类别推出）；创作会话缺省只有古灵非数据工具（`authoringToolAllowlist` 缺省为空，协调者决定 2）。
7. **作者视图收窄为"已发布可见 ∪ 本人 pending-review"**，由包源在库内计算，标注只带视图种类；审核项只经准备视图、以试用行授权进入审核人自己的实例。
8. **条目归属**：作者只能向自己创作的条目提交新版本；成员看不到平台管理员身份（兜底只显示一个不透明候选）。
9. **创作接口放在单独文件 `docs/04-api/openapi/authoring.yaml`**（协调者决定 3），同 `internal.yaml` 的认证与错误约定，路径前缀 `/api/authoring`。
10. **rc.2 暂不提供创作**（协调者决定 6）：`authoringComposition` 为假，直到 `kernel:check` 通过创作契约测试。（后续：规格 047 / 步骤 9.5a 起 rc.2 为真，Creator skill 为 rc.2 自己的 `dsh-doc`。）
11. **R135（创作工作区在不同缺省用途的会话间共用）接受**（协调者决定 4）。

## 待决问题

无。

## 修订记录

- 2026-11-19 初稿（draft）。
- 2026-11-19 按三份设计审查（文档：修后批准；内核边界：有条件通过；安全：1 高 8 中，未通过）与协调者决定 1–6 修订：
  - 安全 H1：未扫描的字节只在 server 内存 / tmpfs，`ready` 后才写分块（AC8、决定 2）；
  - 安全 M1：作者视图收窄为已发布可见 ∪ 本人 `pending-review`；审核项只经准备视图；创作实例的准备视图与启动前复核以当前试用行授权；依赖命中只接受已发布或本人无未决决定的待审归档（AC5、AC8、AC11）；
  - 安全 M2 / 内核 M3：草稿包名冲突与保留名、观察行的四个条件、强制禁用类别、E4 实测（AC8、AC9）；
  - 安全 M3 / 协调者决定 1：豁免条件 1–7 与"重置创作实例"（AC9、AC12、AC13）；
  - 安全 M4 / 协调者决定 5：创作实例的代从不执行批准构建（AC8、AC9、AC11、边界情况）；
  - 安全 M5：会话类别 ⇔ 实例类别的数据库约束、数据平面按实例类别、网关按数据库推出域内且无后端 503（AC2、AC4）；
  - 安全 M6：禁止文件不区分大小写、加入文档类、压缩容器、`.jsonl` / `.ndjson` 与文件头识别（AC7）；
  - 安全 M7：被拒草稿只保留原因码、占位命中与杂凑，名称与清单先检测（AC8）；
  - 安全 M8 / 内核 M2：AC6 改写为以只读 profile 为前提、E1 列出全部动作、契约 / 镜像测试；
  - 安全 L1–L10 与提示：允许清单绑定与每次调用复核、古灵非数据工具清单（AC4）；成员 GUC 策略（AC8）；`openat` / `fstat` 与挂载选项（AC7）；审核状态变化立即排队（AC11）；双向与零宽字符（AC6、AC7）；不透明兜底候选（AC10）；保护性动作不因审计失败停止（AC12）；对账（AC12）；包源 404 日志与限速（AC5）；保留根包名（AC8）；每成员提交上限、server 不在 `kernel-pn1` 监听、源码可见性说明（AC2、AC10、AC17）；
  - 内核 M1 / 协调者决定 6：rc.2 的 `authoringComposition` 为假；内核 L2、L3：方言常量、能力门、中性原因枚举（AC3、AC6）；内核 M4：打包标记经方言形状（AC7）；内核 L6：宿主侧类别与策略绑定（AC2）；
  - 文档 M1：记录 T002 前 `gen:contracts:check` 失败（现状盘点）；文档 L5：冒烟名加 `REQ-EGR-005` 前缀（AC17）；文档 L2：含草稿的代不会构建（边界情况）；文档 L3：`vk` 与包源同时交付并有 9.2 回归（AC5）；
  - 待决问题清空（协调者决定 1–4）。状态仍为 draft。
- 2026-11-19 按复审（安全、文档：修后批准）修订：`review_tainted` 的递推定义只在准备记录上计算（安全 1）；成员 GUC 的设置、策略写法与嵌套规则，定性为纵深防御（安全 2）；重置接口的本人、进行中 409、限速与试用集保留（安全 6）；兜底只在没有合格租户管理员时、作者只见"平台审核（兜底）"（安全 7、文档 2）；404 日志只记长度（安全 8）；禁止文件加入 DICOM 与数据库 / 数据科学格式、`plugin-dirs` 名称检测、草稿缓冲不可换出（安全提示）。批准（autonomous, 2026-11-19）。
- 2026-11-21 注记（规格 044，步骤 9.6）：9.6 钩子已实现——创作实例的有效插件集排除 `kind = 'data'`，数据网关以 `data-not-in-authoring` 拒绝创作实例的数据挂载请求（data-plane 隔离测试 `REQ-PLG-005 创作实例的数据挂载请求被拒`）；数据插件的待审核版本不能作为审核试用项（core 与迁移 0028 中 `review_trial_admissible_internal` 加 `e.kind = 'dsh'`）。
- 2026-11-21 缺陷修正（规格 044 实施中发现，行为回到本规格原意）：`SessionService.onRecovered` 在实例重启（成员"立即重启"、空闲时应用待生效组合、崩溃恢复）后按缺省类别 `personal` 重新挂接内核权限处理器，使重启过的创作实例上创作会话的内核权限请求一律被立即拒绝且不出卡片（失败即拒绝，无安全影响）；改为按实例自身类别挂接。回归测试 `apps/server/test/authoring-ac.isolation.test.ts`「REQ-APR-005 创作实例重启后内核权限请求仍交给会话本人」（修正前失败）。
- 2026-11-21 缺陷修正（规格 045 安全审查 M1，步骤 9.7 实施中发现，行为回到本规格 AC9 / AC11 原意）：入库只记录 `personal` 与 `personal-no-local-tools` 两种策略的参考行，而创作实例的期望行按 `authoring` 策略计算，使空间或租户范围有安装的空间、以及审核试用，创作实例准备一律以 `reference-missing` 失败。修正：入库在同一无网络参考沙箱中，按方言的创作计划与基础行另算 `authoring` 参考行（不构建，基础行同名核对不变）；**从不借用个人参考行，也不跳过比较**。方言没有创作计划的内核版本（0.2.2-rc.2 的 `authoringComposition` 为假）不记录创作参考行；对某内核版本没有创作参考行的归档（修正前入库的版本、或该内核版本没有创作计划）与需要构建的归档同样处理——不进入创作实例的有效插件集，在 `AuthoringPluginSet.resolve` 的排除清单中记为"创作实例中不可用"，原因 `reference-missing`；这样的待审版本作为审核试用项在下一次组合时被移除（`unavailable`）。已有版本的回填见运维文档 `docs/07-operations/plugin-market.md`（未发布版本经"重新检查"取得；已发布版本只能提交新版本）。测试：`packages/core/test/authoring-instances.test.ts`（`REQ-PLG-005 没有该内核版本创作参考行的归档不进入创作实例…`）、`apps/server/test/authoring-market-rows.isolation.test.ts`（空间范围安装与审核试用的创作实例准备成功）。
- 2026-11-22 注记（规格 047，步骤 9.5a 实施）：协调者决定 6 的后续——rc.2 的 `authoringComposition` 改为真：rc.2 的 `@deepseek-ai/dsh-agent-preset` 只随包 `dsh-doc` 一个 skill，方言 `authoring.creatorSkills = ['dsh-doc']`（不混用 rc.1 的四个 skill）；创作契约（行清单、Creator skill、`plugin_manager` 动作与参数、草稿行归属、注册表变量、工具集）经 `pnpm kernel:check 0.2.2-rc.2` 通过，`dsh-doc` 以假模型走通"读 skill 目录中的参考与模板 → 在工作区写组合包 → `plugin_manager` 先询问"，不需要网络、不依赖停用行（规格 047 设计"实测" E1）。kernel-surface 规格 043 复核项 2（rc.2：`dsh-doc`，镜像以 `CREATOR_SKILLS` 声明）与复核项 7（rc.2 的组合包标记键同为 `dsh.bundle`，`PACK_SHAPE` 沿用）已复核；另加复核项 8、9。
- 2026-11-22 注记（[规格 049](../049-platform-review-trial/spec.md) 实施，步骤 9.7a；本规格的行为不变）：（1）AC11 与设计第 6 节的"审核项"含**平台审核项**（`authoring_trials.platform_version_id` 非空的 `origin = review` 行）：审核污染、不享受草稿豁免、组合时移除（无创作参考行、需要构建、数据类别）、覆盖同根包名的已安装版本与界面、审计的全部"审核项"规则同样适用；平台审核项的归档只经 `platform_market_trial_ref` 取得。（2）重建豁免的市场事实（条件 1）改由定义者函数 `market_platform_exemption_shas` 给出（本租户任何市场版本、任何状态的平台版本、本租户任何审核试用行），修正了原先"审核试用行"分支在只设 `app.tenant_id` 的事务中受成员 RLS 限制而为空的问题。（3）**租户审核项的同一缺口（留作后续）**：`review_trial_admissible_internal` 不核对匹配包决定的撤销或失效（规格 049 安全审查 L5 在租户侧的对应项）；租户版本离开 `pending-review` 或改派后，试用项只在下一次组合时离开、已挂载的实例不立即重启（安全审查 M1 在租户侧的对应项）。
- 2026-11-22 注记（规格 049 实施后安全审查 M1；本规格行为不变）："重置创作实例"清理 `DSH_HOME` 与 HOME 并隔离工作区的项目配置，**不清理工作区 `/ws` 的其余内容**；草稿面板的残留说明已写明，清理工作区须"重置工作区"（`POST /api/me/instances/{id}/workspace/reset`）。平台审核项留下的工作区污染持久化到实例（规格 049 迁移 0031），直到重置工作区或删除实例数据。
- 2026-11-23 原型期修订（P0-1；安全审查待做）：模型网关对只限域内的实例（创作实例、带数据插件的个人实例）不再一律改投本地缺省：目录行与部署后端两层都声明在域内（`egress: false`）的目录模型照空间路由使用，密钥来源按后端 `auth` 照常校验（无密钥、本租户 `key_ref` 或平台密钥）；其余（任一层出域、缺行或缺后端）照旧改投并审计 `egress.rerouted`。用途：演示租户经 `model-backends.json` 登记一个 `egress: false` 的 OpenAI 兼容后端（只需配置），创作会话即用真实模型。`egress: false` 表示模型权重在域内运行、绝不是云端 API 的中继；登记带密钥的域内后端（如用户的 Qwen 地址）时运维须确认这一点（运维 README，安全审查 L2）。宿主 Ollama 的演示播种已撤销（用户决定：本机不运行大模型）。
