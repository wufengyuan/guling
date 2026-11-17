---
status: proposed
date: 2026-11-17
related: [REQ-KER-010, REQ-KER-011, REQ-KER-005, REQ-PLG-001, REQ-PLG-003, REQ-PLG-005, REQ-PLG-007, REQ-APR-005, REQ-CH-008, REQ-SBX-001, REQ-SES-010, NFR-SEC-008, NFR-SEC-010, ADR-0002, ADR-0004, ADR-0012, ADR-0013, ADR-0014, ADR-0017, ADR-0039, ADR-0041, ADR-0043, ADR-0044, ADR-0046, ADR-0047]
amends: [ADR-0012, ADR-0013, ADR-0014, ADR-0017, ADR-0039, ADR-0041, ADR-0043]
---

# ADR-0045 个人实例的能力与 profile 准备：重新开启本地文件、终端、skill、进程内子 agent 与工作流；插件只在无网络的准备沙箱中经 DSH 文档化的 `dsh plugin --profile acp add|remove` 安装，优先把 profile 放在 `DSH_HOME` 之外只读挂载，否则在含可执行内容的组合包被撤回、卸载或换版本时重建 `DSH_HOME`；古灵代码不读写 `DSH_HOME` 内文件，也不在宿主侧跟随工作区中的链接；内核权限请求按 DSH 缺省交给成员；创作实例的数据 ≤ L2 且不含标识

## 背景

ADR-0044 把成员会话移到个人实例：每（租户、成员、空间、用途）一个 DSH 进程，在 gVisor 沙箱中运行，没有网络，只经中继到达古灵网关；执行者与 L3 只在执行者池。接下来要决定：

1. **个人实例重新开启哪些 DSH 能力。**产品方向要求"与 DSH 一样"：本地文件、终端、skill（含脚本）、子 agent、工作流。ADR-0014 的基线把它们全部禁用，理由是共享实例中多个成员共用一个操作系统用户（R4）。个人实例中这条理由不再成立。
2. **插件怎样进入 profile，以及插件写进 `DSH_HOME` 的东西怎样不残留。**调研（`experiments/dsh-plugins/README.md` 第 2、6 节）给出三条路：P1 只用 `--patch` 以绝对路径插入；P2 `dsh plugin --profile acp add`；P3 会话中由模型调用 `plugin_manager`。Host 代码在运行时能经 `configEditor`、`credentials`、`pluginManager` 等服务写 `DSH_HOME`（P4），这些写入会跨重启保留并成为下一个进程的启动输入（与 R16 同类）。
3. **硬规则的精确修订**："不碰 DSH 内部"（不读写 `DSH_HOME`）、"空间实例安全"（不开启本地 bash / 文件 / run_code）、kernel-surface"明确不碰"（DSH 插件 API、DSH 进程内子 agent、本地执行与文件工具）。
4. **对话中创作插件**（DSH 的 Creator，`cordis` 预设）依赖终端、文件、`tool-cordis` 与 `plugin_manager`。

协调者已决定：本地工具缺省开启，权限提示按 DSH 的缺省；Creator 对所有成员开放，但创作时的数据访问受限；暂不提供任何联网能力。

## 决策驱动因素

- 兼容性：插件由 DSH 自己的加载器、版本检查与依赖解析处理，古灵不重新实现组合包语义。
- 内核隔离（宪章 2、ADR-0004）：新增的接触面要少、是文档化接口，并登记在 kernel-surface；版本差异只在方言中。
- 插件的影响随插件一起消失：撤回或卸载一个插件后，它写下的东西不能继续影响该成员的实例。
- 安装由古灵驱动：插件只来自市场与内部包源（ADR-0047）。
- 拿不准就拒绝。

## 考虑过的方案

### 插件怎样进入 profile

1. **只用 `--patch` 插入插件的行（P1）**：古灵要重写组合包的补丁（相对路径与 `baseUrl`、`!!js` 中的 `createRequire(baseUrl)`、多文件顺序、`engines.dsh` 检查、依赖安装与解析），等于重写内核的插件加载。否决。
2. **古灵直接写 profile 文件并自己运行 pnpm**：依赖 `DSH_HOME` 的内部布局。否决。
3. **会话中由模型安装（P3）**：自由安装。个人实例中否决；只在创作实例中对作者工作区内的草稿使用。
4. **复制模板 profile 进每个 `DSH_HOME`**：古灵写 `DSH_HOME` 内部文件。否决。
5. **在无网络（只到内部包源）的准备沙箱中执行 `dsh plugin --profile acp add|remove`**（选定）：DSH 文档化的命令行，由 DSH 自己写入。

### 插件写入的残留

1. **接受残留**：被撤回的恶意插件写下的全局指令、profile 补丁、凭据记录会继续作用于该成员。否决。
2. **古灵检查并清理 `DSH_HOME` 中的文件**：要读写并理解 DSH 内部文件。否决。
3. **profile 放在 `DSH_HOME` 之外、只读挂载进实例**（首选，取决于 PX-E12）：插件在运行时无法改写已安装的组合与 profile 补丁；`DSH_HOME` 只剩会话状态与 DSH 的其他运行时文件。
4. **含可执行内容的组合包被撤回、卸载或换版本时，整体删除并重建 `DSH_HOME`**（PX-E12 不成立时采用；即使 PX-E12 成立也对 `DSH_HOME` 其余部分采用）：删除整个目录不需要理解其内容；代价是这些会话不能再恢复。

### 能力的开关方式

1. **每个空间自定义行级开关**：组合数量爆炸。否决。
2. **一个固定的个人组合 + 空间级"本地工具"总开关**（选定）。

## 决策

### 个人实例的能力集（方言字段 `personalLayer`，契约测试以 `--dump-config` 锁定）

| 类别 | 行 | 个人实例 | 创作实例 |
|---|---|---|---|
| 本地文件与终端 | `tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory` | 开启（缺省；空间"本地工具"开关可关） | 开启 |
| 工作流 | `tool-workflow`、`workflow-ptc`、`ptc-runtime` | 开启（同上） | 开启 |
| skill | `skill-filesystem`、`tool-skill` | 开启 | 开启 |
| 进程内子 agent | `tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`；0.2.2-rc.2 起的 `agent-team`、`tool-agent-team` | 开启 | 开启 |
| 目标 | `tool-goal` | 开启 | 开启 |
| 联网 | `tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http` | 禁用（暂不提供联网，协调者决定） | 禁用 |
| DeepSeek 官方外联 | `llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek` | 禁用 | 禁用 |
| 插件管理 | `tool-plugin-manager` | 禁用 | 开启 |
| Cordis 检查 | `tool-cordis` | 不加入 | 加入 |
| 插件市场组合包 | `dsh-experimental-plugin-market-bundle` | 不加入 | 不加入 |
| 跨会话引用、内置定时 | 不在 ACP 组合中 | 不可用 | 不可用 |

- **空间关闭"本地工具"时**禁用的行恰为：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`；skill 仍可加载但脚本无法执行；代码执行改用 `code_run`（ADR-0039）。
- **patch 层不是安全边界**：古灵的 `--patch` 仍是最后一层，下发 provider、能力集与按成员的停用行；插件可以插入新行、在运行时注册工具（P4）。安全只依赖 ADR-0044 的沙箱与网络边界。
- **进程内子 agent 没有数据工具**：DSH 子 agent 不继承会话挂载的 MCP（V2，ADR-0012），所以个人实例中的 DSH 子 agent 看不到工具总线与数据网关的工具；需要数据的委派仍用古灵的 `delegate_executor`（执行者池，ADR-0044）。这是与单机 DSH 的可见差异，由 PX-E8 记录并在工作台说明。
- **AGENTS.md**：`agent-instructions` 行配置不变；preset 的合并说明（ADR-0041）照常。
- **skill 根**：插件携带的 `customSkillDirs`、工作区的 `.agents/skills` 与 `.dsh/skills`、本实例 `DSH_HOME/skills`。沙箱内工作区之上没有 `.git`，项目根即会话 cwd（P5）。
- **按成员的停用**：以 `- id: <行> disabled: true` 写进该成员组合的最后一层 `--patch`；行 id 来自 ADR-0047 入库时的参考准备（见下）。由 `!!js` 生成或运行时注册的内容只能整包停用。
- **能力表**：`KernelCapabilities` 新增 `personalComposition`、`profilePreparation: 'dsh-plugin-cli' | 'none'`、`externalProfileDir`（PX-E12 的结果）、`permissionForwarding`。业务按能力分支；`profilePreparation: 'none'` 的内核版本不能承载第三方插件。

### profile 准备

- **准备沙箱**：与个人实例相同的 gVisor 形态，挂载该实例的 profile 目录（PX-E12 成立时在 `DSH_HOME` 之外）或 `DSH_HOME`；网络只到该实例的内部包源视图（ADR-0047，按归档杂凑限定）。
- **流程**：
  1. 执行 `dsh plugin --profile acp add <包名>@<版本>` 或 `remove`，pnpm 只指向内部包源视图；依赖构建脚本不执行（不传 `approvedBuilds`），经平台管理员逐包批准的构建在安装完成后、**断开全部网络**的同一沙箱中执行（ADR-0047）；
  2. 在**无网络**的准备沙箱中运行 `dsh --dump-config`（`!!js` 会在此求值，所以只在准备沙箱中运行），比较**完整的行清单**（全部行 id、所属包、启用状态）与期望清单：期望 = 内核版本的基础行 + 每个插件在入库参考准备中记录的行（ADR-0047）+ 古灵的 `--patch` 层。不一致即该实例不启动，并按下文重建；
  3. 启动实例。
- `--dump-config` 的比较是**一致性检查**，用来发现准备失败与残留漂移，不是安全检查：恶意代码可以在运行时注册不出现在配置中的工具。安全由 ADR-0044 的沙箱与网络边界保证。
- **残留处理**：
  - PX-E12 成立（DSH 能从 `DSH_HOME` 之外读取 profile）：profile 目录只在准备沙箱中可写，实例中只读挂载；
  - **重建触发**：无论 PX-E12 是否成立，只要一个**可执行**组合包（按 ADR-0047 入库时的静态保守分类；空间开启"本地工具"时第三方 skill 也算可执行）以任何方式离开某实例的有效插件集——撤回、卸载、换版本、空间禁用、成员停用、空间关闭"允许成员个人安装"、与新内核版本不兼容——或第 2 步发现漂移，就**删除并重建该实例的 `DSH_HOME`**（PX-E12 成立时 profile 也重新准备），该实例的会话**不能再恢复**，界面事先提示"插件变更后历史会话只能查看、不能继续"（古灵自己的会话事件仍可查看）；
  - **工作区隔离**：同时在准备沙箱中把该实例工作区中 DSH 会从项目根读取的目录与文件（至少 `.agents/`、`.dsh/`，完整清单由 PX-E12 确定）改名为 `.guling-quarantine-<时间>/` 下的副本（不跟随链接、不删除），并通知成员"已隔离可能被插件改写的项目配置，请检查后自行恢复"；
  - 只含 Markdown skill 与展示资源、且空间关闭"本地工具"时的组合包变更不触发重建。

### "不碰 DSH 内部"与相关硬规则的精确修订

接受时写入 CLAUDE.md 的硬规则与 kernel-surface"明确不碰"（原文保留并加注）：

- **不碰 DSH 内部**：
  > 古灵代码不打开、读取、写入或解析 `DSH_HOME` 下的任何文件（包括会话文件、profile 的 `package.json`、`cordis.patch.yml`、锁文件、`.credentials.yaml`），不使用 DSH 自带 Web 界面与实例 token，不修改 DSH 源码。**例外（ADR-0045）**：对一个只属于单个个人实例或创作实例、由古灵创建的 profile 目录或 `DSH_HOME`，运行时宿主可以在准备沙箱中调用 DSH 文档化的命令行 `dsh plugin --profile acp add|remove <来源>`（来源只能是内部包源中按完整性值固定的包）与 `dsh --dump-config`，由 DSH 自己写入；删除整个目录（重建、实例销毁、保留期清理、擦除）不算读写其内容。
- **空间实例安全**：
  > **共享实例**（执行者池、评测、试跑池）不得开启本地 bash / 文件 / run_code 工具、进程内子 agent、跨会话引用、DSH 内置定时任务，也不得加载第三方插件。**个人实例与创作实例**按 ADR-0045 的能力集开启本地执行与文件工具、进程内子 agent（含 `agent-team` 行）与工作流，只在 ADR-0044 的沙箱与网络边界内运行。
- **kernel-surface"明确不碰"**：其中"DSH 进程内子 agent""本地执行与文件工具""DSH 插件 API""DSH_HOME 内文件的直接读写"四项改为"只在共享实例中不碰"，个人实例与创作实例按本 ADR；"DSH 自带 Web 界面与实例 token""SDK 驱动""会话文件格式"不变。

依赖规则：只有 `packages/kernel-dsh`（方言提供命令）与运行时宿主的准备入口可以出现 `dsh plugin` 调用。

### 宿主侧对工作区的访问

工作区由沙箱内的代码写入，可能含符号链接、硬链接、设备文件与恶意路径名。

- 古灵在宿主侧**不直接读取**工作区内容：打包草稿插件（"提交到市场"）与索引工作区 skill（若 PX-E6 需要）都在准备沙箱中执行，只把结果（归档字节或 JSON 清单）经 stdout 交出；
- 必须在宿主侧打开的个别文件，以 `openat2` 的 `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS` 加 `O_NOFOLLOW` 打开（经受信的小辅助程序，Node 没有 `openat2`）；
- 打包时拒绝符号链接、硬链接（链接数 > 1）、设备、管道与套接字文件；路径段逐段校验（非空、不是 `.` 或 `..`、不含 `/`、NUL 与控制字符、长度上限）；
- 删除工作区与 `DSH_HOME` 时不跟随链接（逐级 `unlinkat`，不解引用符号链接）。

### 内核权限请求（推翻 ADR-0013 对个人实例的"一律拒绝"）

ADR-0013 规定内核权限请求作为兜底"一律拒绝"。本 ADR 对个人实例与创作实例**推翻**这一条：

- 根 agent 的 ACP `session/request_permission` 先过古灵的自动规则，再按 DSH 的缺省策略交给成员（REQ-APR-005）：DSH 缺省要询问的才询问（PX-E5 确认缺省策略），卡片"允许一次 / 拒绝"，超时与会话结束按拒绝；
- **只有这类 DSH 原生权限请求会让回合阻塞等待成员应答**，而且只在个人实例与创作实例中；工具总线上 MCP 写工具的审批仍按 ADR-0013 异步处理（立即返回 `pending_approval`，处理结果作为新消息推回），不变；
- 自动规则：个人实例中 `plugin_manager` 一律拒绝；创作实例中只有"安装作者工作区内的本地目录"交给作者，npm、Git、tarball 与工作区外路径一律拒绝；无法解析的请求一律拒绝；全部写审计；
- 这些规则是**用户体验**，不是安全边界：被批准的命令也只在本实例的沙箱内执行；
- 子 agent 的审批由 DSH 固定为拒绝，不变；共享实例保持"一律拒绝"。

### 创作实例（对话中创作插件，REQ-PLG-005）

- 键为（租户、成员、空间、`authoring`）；所有成员可用（协调者决定）；运行在非生产个人宿主 `runtime-dsh-pn-*`（ADR-0044）。
- 组合 = 个人能力集 + `tool-plugin-manager` + `tool-cordis` + DSH 自带的 Creator（`cordis`）预设与随包 skill；网络另可到该作者的内部包源视图。
- **数据上限**：创作会话的 PDP 级别上限为 L2，不可用声明了标识字段或 `handleParams` 的工具，句柄显示（ADR-0028）不可用；写操作不执行、不建审批（审计 `tool.write-skipped-trial`）；空间可把创作会话限定为只用合成数据连接器（推荐）。
- **真正的控制**：草稿只装进作者自己的创作实例；创作实例的内部包源视图只含该作者可见的归档（已发布且对本租户可见的 + 作者自己的待审归档 + 作者作为审核人被分配的待审归档）。插件管理的权限规则只是体验。
- "提交到市场"：在准备沙箱中按上文规则打包作者工作区中的插件目录，依赖只从内部包源解析，进入 ADR-0047 的入库检查与审核。

### 实验闸门（本 ADR 接受之前必须完成）

- **PX-E4**：`dsh plugin --profile acp add` 在只能访问内部包源视图的沙箱中安装：耗时（首次与缓存命中）、不访问其他网络（含 pnpm 的版本更新检查，P2 中曾联网）、构建脚本不执行；`remove` 的效果；`--dump-config` 输出可得到完整行清单。
- **PX-E5**：ACP `session/request_permission` 的内容：终端命令与 `plugin_manager install_bundle` 的工具名与参数（含 `target`）是否可见、可解析；DSH 对终端与文件工具的缺省审批策略。
- **PX-E6**：skill 清单的获取：DSH 是否经 ACP 报告用户可调用的 skill；否则在准备沙箱中索引。
- **PX-E7**：Creator 预设在 ACP 下的选择方式及其工具在个人沙箱中可用。
- **PX-E8**：以 `--patch` 停用组合包插入的行是否生效；数据插件 MCP 行停用后以同名会话级 MCP 挂载数据网关，工具名不变；记录进程内子 agent 看不到会话级 MCP（数据网关与工具总线工具）。
- **PX-E12**：DSH 能否从 `DSH_HOME` 之外读取 profile（如 profile 路径参数或环境变量），使 profile 以只读方式挂载而实例仍能启动、会话仍能恢复；插件在运行时对 profile 的写入是否因只读而失败且不影响启动；**列出 DSH 从会话 cwd 与项目根读取的全部文件与目录**（`.agents/skills`、`.dsh/skills`、AGENTS.md 候选、`.env` 等），作为工作区隔离的清单。
- **PX-E15**：工作区中放入符号链接（指向 `DSH_HOME`、宿主路径、其他实例）、硬链接、FIFO、设备与恶意路径名后，执行打包、skill 索引、删除：宿主侧不跟随任何链接、不读到工作区以外的内容，打包拒绝并给出原因。

## 后果

- **正面**：
  - 插件由 DSH 自己的加载器处理，古灵不重写组合包语义；
  - 成员得到与 DSH 一致的本地文件、终端、skill、子 agent、工作流与 Creator；
  - 撤回或卸载含可执行内容的插件后，它在 `DSH_HOME` 中留下的东西随重建消失；
  - 对 `DSH_HOME` 的修订窄而可检查。
- **负面 / 代价**：
  - 新增 DSH 接触面：`dsh plugin` 命令行、`--dump-config` 的完整行清单、个人能力集中的行、权限请求内容、Creator 预设、可能的外部 profile 路径；升级成本上升；
  - PX-E12 不成立时，每次插件更新都让相关成员的历史会话不能继续；
  - 首次启动与组合变化时多一次准备；
  - 进程内子 agent 没有数据工具，与单机 DSH 不同；
  - 本地工具让会话内容（≤ L2）落到工作区文件中，保护依赖 ADR-0044 的沙箱、配额与生产静态加密前提。

## 对既有 ADR 与规则的修订（本 ADR 接受时写入）

- **CLAUDE.md**：硬规则"不碰 DSH 内部"与"空间实例安全"按上文改写；"空间实例安全"一条改名为"实例安全"。
- **kernel-surface**："明确不碰"按上文加注；新增接触面：`dsh plugin --profile acp add|remove`、`--dump-config` 的完整行清单比较、个人与创作能力集（含进程内子 agent 与 `agent-team` 行）、权限请求内容、Creator 预设、外部 profile 路径（若 PX-E12 成立）。
- **ADR-0012**：个人实例中重新开启的 DSH 进程内子 agent 不继承会话 MCP，没有数据工具；需要数据的委派仍由古灵托管（在执行者池，ADR-0044）。
- **ADR-0013**：个人实例与创作实例中，DSH 原生的内核权限请求不再一律拒绝，而是先过自动规则再按 DSH 缺省交给成员，回合阻塞等待应答（有超时）；这一阻塞等待只适用于这类 DSH 原生请求，工具总线上 MCP 写工具的审批仍为异步；共享实例保持一律拒绝。
- **ADR-0014**：基线只适用于共享实例；"安全 patch 永远是最后一层"保留，但在个人实例中不是安全边界。
- **ADR-0017**：可执行组合包以任何方式离开有效插件集，或准备时发现漂移，删除并重建 `DSH_HOME` 并隔离工作区中的项目配置目录，会话不能恢复。
- **ADR-0039**：`code_run` 只用于关闭了"本地工具"的空间与共享实例；个人实例中代码直接在实例沙箱内执行（REQ-SBX-001 修订注记）。
- **ADR-0041**：preset 的工具收窄只作用于工具总线与数据网关上的工具；个人实例进程内的插件工具与本地工具不受 preset 收窄。
- **ADR-0043**：DSH 插件的创作与试用在创作实例中进行；规格 038 的连接器插件试跑不变。

## 验证方式

- 实验闸门 PX-E4–PX-E8、PX-E12、PX-E15。
- 契约测试（每个支持的内核版本）：个人与创作组合的 `--dump-config` 断言；空间关闭"本地工具"时恰好禁用上表 9 行；准备后完整行清单与期望一致；兼容性样例集（REQ-PLG-001）。
- 依赖规则与单测：`dsh plugin` 只出现在允许的位置；古灵代码中没有对 `DSH_HOME` 与工作区路径的直接打开（静态检查 + 审查清单）；重建触发条件；权限请求自动规则。
- 隔离测试：撤回含 Host 代码的插件后，其写入 `DSH_HOME` 的全局指令与 profile 补丁不再生效；PX-E15 的链接与特殊文件用例。
- 端到端：创作一个插件 → 装进创作实例 → 试用 → 提交到市场（REQ-CH-008）。

## 修订记录

- 2026-11-17 初稿（proposed）。
- 2026-11-17 按安全审查与文档审查修订（协调者转达）：`DSH_HOME` 残留（PX-E12、重建规则、完整行清单比较、`--dump-config` 只在无网络的准备沙箱中并定性为一致性检查）；宿主侧工作区访问（PX-E15）；创作实例数据 ≤ L2、无标识，真正的控制是作者视图；准备阶段构建断网；硬规则改写覆盖进程内子 agent、本地执行与文件工具、`agent-team` 行；修订清单加入 CLAUDE.md、ADR-0012、ADR-0017、ADR-0039；明确推翻 ADR-0013 的一律拒绝；协调者决定写入（本地工具缺省开启、权限提示按 DSH 缺省、Creator 对所有成员开放、暂不联网），待决问题清空。
- 2026-11-17 按安全复审（N5、N6）与文档复审（N1）修订：重建触发扩展到可执行组合包以任何方式离开有效插件集；重建时隔离工作区的项目配置目录（PX-E12 列出完整清单）；写明阻塞等待只适用于 DSH 原生权限请求，MCP 写审批仍为异步。
