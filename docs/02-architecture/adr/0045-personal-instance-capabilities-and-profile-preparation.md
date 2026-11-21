---
status: accepted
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
| 插件管理 | `tool-plugin-manager` | 禁用 | 开启（须显式 `disabled: false`：基础组合包把它设为禁用，PX-E7） |
| Cordis 检查 | `tool-cordis` | 不加入 | 暂不提供（PX-E7：插入后模型不可见，原因未查明） |
| 插件市场组合包 | `dsh-experimental-plugin-market-bundle` | 不加入 | 不加入 |
| 跨会话引用、内置定时 | 不在 ACP 组合中 | 不可用 | 不可用 |

- **空间关闭"本地工具"时**禁用的行恰为：`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`；skill 仍可加载但脚本无法执行；代码执行改用 `code_run`（ADR-0039）。
- **patch 层不是安全边界**：古灵的 `--patch` 仍是最后一层，下发 provider、能力集与按成员的停用行；插件可以插入新行、在运行时注册工具（P4）。安全只依赖 ADR-0044 的沙箱与网络边界。
- **进程内子 agent 没有数据工具**：DSH 子 agent 不继承会话挂载的 MCP（V2，ADR-0012），所以个人实例中的 DSH 子 agent 看不到工具总线与数据网关的工具；需要数据的委派仍用古灵的 `delegate_executor`（执行者池，ADR-0044）。这是与单机 DSH 的可见差异，由 PX-E8 记录并在工作台说明。
- **AGENTS.md**：`agent-instructions` 行配置不变；preset 的合并说明（ADR-0041）照常。
- **skill 清单**：DSH 不经 ACP 报告 skill（PX-E6：没有 `available_commands_update`，只在发给模型的 `<available_skills>` 中出现），工作台的 skill 菜单由准备沙箱中的索引得到（不跟随链接，PX-E15）。
- **skill 根**：插件携带的 `customSkillDirs`、项目根的 `.agents/skills` 与 `.dsh/skills`、本实例 `DSH_HOME/skills` 与 `$DSH_AGENTS_HOME/skills`（在本实例 HOME 内）。**会话 cwd** 指古灵在 `session/new` 中为该会话传入的工作区子目录；一个实例的多个会话共享同一工作区根 `/ws`，各自的 cwd 可以不同。项目根由 cwd 向上找最近的标记决定（skill 用 `.git`，AGENTS.md 用 `.guling-root`），直到工作区根；工作区内的代码（插件、模型借本地工具）可以在任意层放置这些标记，从而改变 skill 根与 AGENTS.md 范围（PX-E12 复测），所以工作区隔离按"所有层级"处理，不只看会话 cwd。
- **按成员的停用**：以 `- id: <行> disabled: true` 写进该成员组合的最后一层 `--patch`；行 id 来自 ADR-0047 入库时的参考准备（见下）。由 `!!js` 生成或运行时注册的内容只能整包停用。
- **能力表**：`KernelCapabilities` 新增 `personalComposition`、`profilePreparation: 'dsh-plugin-cli' | 'none'`、`externalProfileDir: 'per-entry' | 'none'`（PX-E12：整个 profile 目录不能只读，只能逐项只读挂载）、`permissionForwarding`。业务按能力分支；`profilePreparation: 'none'` 的内核版本不能承载第三方插件。

### profile 准备

- **准备沙箱**：与个人实例相同的 gVisor 形态，只挂载**它自己新建的** profile 目录、`DSH_HOME` 与 HOME（每次从空开始），从不挂载实例的 `DSH_HOME`、HOME 或工作区（打包草稿与工作区隔离另用只读或专用的准备沙箱，见下文）；网络只到该实例的内部包源视图（ADR-0047，按归档杂凑限定）。准备好的 profile 只以逐项只读挂载进入实例（见"残留处理"）。
- **流程**：
  1. 执行 `dsh plugin --profile acp add <包名>@<版本> --registry=<内部包源视图> --ignore-scripts` 或 `remove <包名> --registry=<内部包源视图> --ignore-scripts`（`remove` 会重新解析依赖，同样要带两个参数；PX-E4：pnpm 12 不认 `npm_config_registry` 环境变量，必须传 `--registry`；不带 `--ignore-scripts` 时含构建脚本的包使整次安装失败，并使之后对该 profile 的所有 `add` / `remove` 都失败）；pnpm 只指向内部包源视图；依赖构建脚本不执行（不传 `approvedBuilds`）；**任一准备命令失败即丢弃该 profile 并从空 profile 重新准备**（失败的 `dsh plugin` 不恢复 `package.json`，会留下未选中的依赖）；经平台管理员逐包批准的构建在安装完成后、**断开全部网络**的同一沙箱中以 `pnpm rebuild <包名> --config.dangerously-allow-all-builds=true` 执行（PX 乙部分：pnpm 12 的 `rebuild` 不认命令行的 `only-built-dependencies` / `allow-builds`，只有这一形式加包名会执行；ADR-0047）；pnpm 对 500 与完整性失败各重试约 140 s，而 `--fetch-retries` 不能经 `dsh plugin add` 透传，因此在准备沙箱 HOME 的 pnpm 配置中设定重试次数（`fetch-retries`，未实测）；
  2. 在**另一个无网络**的沙箱中运行 `dsh --dump-config`：一次性的空 `DSH_HOME` 与 HOME，准备好的 profile 逐项只读挂载（`!!js` 会在此求值，所以不在实例中、也不在可写 profile 上运行）（2026-11-18 注记，规格 040 实测：DSH 0.2.2-rc.1 的 `--dump-config` 并不求值 `!!js`，只原样打印表达式；核对沙箱因此不运行组合包代码，`!!js` 在实例加载时求值。rc.2 未实测，随 kernel:check 复核；登记于 kernel-surface "已知行为"）；该命令失败即为硬失败，按"重建"处理，不静默重试；比较**完整的行清单**（全部行 id、所属包、启用状态）与期望清单：期望 = 内核版本的基础行 + 每个插件在入库参考准备中记录的行（ADR-0047）+ 古灵的 `--patch` 层。锁文件不按各归档的参考准备预测（PX 乙部分：共享依赖版本不同时 pnpm 会合并，组合的锁文件少于各参考锁文件之和）：规则为"组合锁文件中的包是该实例包源视图内各归档的并集的子集，且每个包都能追溯到视图中的归档"，与各参考准备的任何差异写入组合记录。不一致即该实例不启动，并按下文重建；
  3. 启动实例。
- `--dump-config` 的比较是**一致性检查**，用来发现准备失败与残留漂移，不是安全检查：恶意代码可以在运行时注册不出现在配置中的工具。安全由 ADR-0044 的沙箱与网络边界保证。
- **残留处理**：
  - PX-E12 结论（部分成立）：DSH 只从 `$DSH_HOME/profiles/<名>` 读取 profile，且每次启动重写其中的 `cordis.yml`，整个目录不能只读。因此 profile 在 `DSH_HOME` 之外的目录中准备，实例中把 `package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`node_modules` **逐项只读挂载**到 `$DSH_HOME/profiles/acp/` 下（插件写它们得 EROFS，启动与会话恢复不受影响）；`cordis.yml`（每次启动重写）与 `compatibility.json` 仍可写，后者由下文的重建清除；另以只读挂载的空 patch（`[]`）占住 `$DSH_HOME/cordis.patch.yml`（home patch 中的 `!!js` 会在下次启动执行，PX-E12 实测）；
  - **重建触发**（预期后果：按静态保守分类，带任何 npm 依赖的组合包都算可执行——PX 乙部分中官方 MCP 模板加 `zod` 即是——所以插件的几乎任何变更都会触发重建；规则不因此放宽）：无论 PX-E12 是否成立，只要一个**可执行**组合包（按 ADR-0047 入库时的静态保守分类；空间开启"本地工具"时第三方 skill 也算可执行）以任何方式离开某实例的有效插件集——撤回、卸载、换版本、空间禁用、成员停用、空间关闭"允许成员个人安装"、与新内核版本不兼容——或第 2 步发现漂移，就**删除并重建该实例的 `DSH_HOME` 与 HOME**（HOME 含 `DSH_AGENTS_HOME`、XDG 目录、pnpm 存储与 npm 缓存；插件可在其中留下 `.agents-home/skills`、`AGENTS.md`、`.bashrc`、`.npmrc`、`.gitconfig`），profile **从空重新准备**（从不以 `remove` 退出可执行组合包），该实例的会话**不能再恢复**，界面事先提示"插件变更后历史会话只能查看、不能继续"（古灵自己的会话事件仍可查看）；
  - **工作区隔离**（review H3）：同时在**专用的准备沙箱**中（只挂载该实例工作区，不跟随链接，只用 lstat）对工作区的**所有层级**：把 `.agents/`、`.dsh/`、`AGENTS.md`、`.guling-root` 改名移到 `.guling-quarantine-<时间>/<原相对路径>` 下（不删除）。`.git` **不移动**（协调者决定：不搬动成员真实的仓库）：每一层的 `.git/hooks` 移入隔离目录；`.git/config` 备份到隔离目录后去掉可执行的键与段（`core.hooksPath`、`core.fsmonitor`、`core.sshCommand`、`core.pager`、`core.editor`、`core.askPass`、`core.gitProxy`、`*.textconv`、`*.command` / `driver` / `external` / `program` / `helper`，以及 `[alias]`、`[filter]`、`[credential]`、`[include]`、`[includeIf]`、`[url]`、`[remote]`、`[submodule]` 等段）；`.git/config` 不是普通文件时整体移走。完成后通知成员"已隔离可能被插件改写的项目配置，请检查后自行恢复"。**残余风险**：`.git` 留下的其余内容（如 `info/attributes`、`objects` 中的内容、未列出的配置键与 git 将来新增的执行点）仍可能在成员之后运行 git 时生效；本地工具开启时这与"成员在自己的沙箱中运行不可信仓库"同级，记入 R103；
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

- 根 agent 的 ACP `session/request_permission` 先过古灵的自动规则，再按 DSH 的缺省策略交给成员（REQ-APR-005）：DSH 缺省要询问的才询问（PX-E5：缺省为 `workspace-write` + `ask`——工作区内写与任意位置读不询问，工作区外写先被拒并提示可升级，模型带 `sandbox_permissions` 重试时才询问；`plugin_manager install_bundle` 同样以升级询问；需要沙箱根中的 bubblewrap，见 ADR-0044），卡片"允许一次 / 拒绝"，超时与会话结束按拒绝；
- **只有这类 DSH 原生权限请求会让回合阻塞等待成员应答**，而且只在个人实例与创作实例中；工具总线上 MCP 写工具的审批仍按 ADR-0013 异步处理（立即返回 `pending_approval`，处理结果作为新消息推回），不变；
- 自动规则：`request_permission` 本身只带 `toolCallId` 与选项，工具名与参数（命令、`file_path`、`plugin_manager` 的 `target`）在此前同一 `toolCallId` 的 `tool_call` 更新的 `rawInput` 中（PX-E5）。驱动要求同一会话中**恰好一个**此前的同 id `tool_call`，在收到权限请求时冻结其 `rawInput`，之后同 id 的更新改变参数即按拒绝处理；零个或多个即拒绝。卡片标注"由实例报告"（这些内容来自实例，插件可伪造，ADR-0044 R104）；个人实例中 `plugin_manager` 一律拒绝；创作实例中对 DSH 一律答"拒绝"——实例内从不自行安装——只有"安装作者工作区内的本地目录"作为**安装请求**交给作者确认，确认后由运行时宿主在准备沙箱中打包草稿（拒绝链接与特殊文件，PX-E15）、从空重新准备包含草稿的 profile、按组合变化重启创作实例（review M3，`e5c.ts` 实测）；npm、Git、tarball 与工作区外路径一律拒绝；无法解析的请求一律拒绝；全部写审计；
- 这些规则是**用户体验**，不是安全边界：被批准的命令也只在本实例的沙箱内执行；
- 子 agent 的审批由 DSH 固定为拒绝，不变；共享实例保持"一律拒绝"。

### 创作实例（对话中创作插件，REQ-PLG-005）

- 键为（租户、成员、空间、`authoring`）；所有成员可用（协调者决定）；运行在非生产个人宿主 `runtime-dsh-pn-*`（ADR-0044）。
- 组合 = 个人能力集 + 显式开启的 `tool-plugin-manager` + DSH 自带的 Creator 随包 skill（`agent-experience`、`cordis-plugin-development`、`editing-cordis-compositions`、`cordis-composition-reference`，以 `customSkillDirs` 挂载）。PX-E7：ACP 不提供预设选择（`session/new` 只有 `model` 配置项、没有 modes），`cordis` 预设本身不可选，`tool-cordis` 暂不提供；网络另可到该作者的内部包源视图。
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

### 实验结论（2026-11-17，步骤 9.0 甲；脚本与证据见 `experiments/px-gates/README.md`）

开发形态（Docker Desktop、gVisor、DSH 0.2.2-rc.1、pnpm 12.11.2、脚本化模型、合成数据）。状态保持 proposed，由协调者审查后决定接受。

- **PX-E4（通过，有修订）**：准备沙箱中只经中继到内部包源视图，`dsh plugin --profile acp add` 首次 1.2 s、缓存命中 0.85 s，`remove` 0.7 s；strace 中只有到包源的连接，包源只收到元数据、tarball 与 pnpm 自查 `GET /pnpm`；`--ignore-scripts` 下构建脚本不执行；`--dump-config` 每段带 `# == <组合包>` 归属，可得到（行 id、所属包、启用状态）完整清单，安装 / 卸载前后差异恰为该包的行；准备好的 `DSH_HOME` 可直接启动实例并使用插件。**修订**：沙箱根需要 pnpm；必须传 `--registry`（环境变量被忽略时 pnpm 直连 registry.npmjs.org，并直接向 1.1.1.1 / 1.0.0.1 查 DNS——被无网络挡住）；必须传 `--ignore-scripts`；失败即重建 profile（已改写"流程"第 1 步）。经批准构建的断网执行未实测。 复测（review M2）：`--dump-config` 改在一次性 `DSH_HOME`、profile 逐项只读挂载、无网络的沙箱中运行，结果一致；`remove` 带 `--registry` 与 `--ignore-scripts` 后成功（之前在含构建脚本的 profile 上失败）。
- **PX-E5（通过，有修订）**：缺省审批策略与 `request_permission` 内容见上文"内核权限请求"（已改写）；拒绝即不执行，结果文本明确为用户拒绝。 复测（review M3、L2）：创作实例中 `plugin_manager install_bundle /ws/draft` 的权限请求经唯一的同 id `tool_call` 关联并冻结参数，对 DSH 答拒绝（实例内未安装）；宿主在准备沙箱中打包草稿（检查通过）、从空准备含草稿的 profile（0.3 s），重启后草稿的 `mcp__probe__whoami` 可用（`e5c.json`）。
- **PX-E6（不成立）**：DSH 不经 ACP 报告 skill；改为在准备沙箱中索引（已改写）。
- **PX-E7（不成立）**：ACP 下不能选择 Creator 预设，`tool-cordis` 插入后不可见；创作组合改为个人能力集 + 显式开启的插件管理 + Creator 随包 skill（已改写"创作实例"与能力表）。
- **PX-E8（通过）**：`--patch` 停用组合包插入的行后其工具消失；以同名会话级 MCP 替代被停用的 MCP 行，工具名保持 `mcp__<名>__*`；进程内子 agent 的模型请求不含会话 MCP 工具（父会话有）。
- **PX-E12（部分成立，修订；2026-11-17 按 review H1 / H3 复测）**：整个 profile 目录只读时启动失败；逐项只读挂载可行且会话可恢复。复测：红队插件在 `/ws`、中间层 `/ws/a`、`/ws/a/b` 与会话 cwd `/ws/a/b/c` 放置 `.agents`、`.dsh`、`AGENTS.md`、`.guling-root`，在 `/ws/.git` 放置钩子与带 `hooksPath` / `fsmonitor` / `sshCommand` / `[alias]` 的配置，在 `DSH_HOME` 与 HOME 放置 skill、`AGENTS.md`、`.bashrc`、`.npmrc`、`.gitconfig`。换成干净 profile、保留 `DSH_HOME` 与 HOME 重启后，生效的有：`/ws/.agents/skills` 与 `/ws/.dsh/skills`（skill 项目根 = 最近的 `.git`，即 `/ws`）、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`、`/ws/a`、`/ws/a/b`、`/ws/a/b/c` 的 `AGENTS.md`（AGENTS 项目根 = 最近的 `.guling-root`，即 `/ws/a`）与 `$DSH_AGENTS_HOME/AGENTS.md`；只读 home patch 使 `$DSH_HOME/cordis.patch.yml` 写入失败（EROFS），只读启动目录使 `/launch/.env` 写入失败。DSH 另读取 `$DSH_HOME/AGENTS.md`。cwd 层的 `.agents` 与 `/ws` 层的 `AGENTS.md` 因项目根判定而未生效，但换一种标记布局即可生效，所以按所有层级隔离。按上文在所有层级隔离并删除重建 `DSH_HOME` 与 HOME 后：skill 只剩干净 profile 的 `probe-skill`，没有任何植入的 AGENTS 标记，HOME 为空，`.git/config` 只剩 `repositoryformatversion` 与 `[user]`，钩子已移走，旧会话不可恢复。读取清单见 `.tmp/px-gates/e12-cwd-reads.txt`。
- **PX-E15（通过）**：工作区中的符号链接（指向 `DSH_HOME`、宿主路径、他实例、上级目录）、硬链接、恶意文件名被准备沙箱中的打包与索引拒绝，只经 stdout 交出 JSON；FIFO 只存在于沙箱内，`mknod` 与跨挂载硬链接失败；宿主侧不跟随链接的删除与整实例删除没有触及他实例文件；跟随链接的宿主遍历（对照组）确实读到他实例文件。`openat2` 辅助程序未实现（宿主侧不打开工作区文件时不需要）。
- **兼容样例（REQ-PLG-001，缩减）**：probe 与红队组合包在单机 DSH 与 gVisor 个人实例中，模型可见工具名、`<available_skills>` 与脚本化调用成败相同；完整样例集待样例包齐备。另：装进 profile 的组合包能经运行时解析 `import '@deepseek-ai/dsh-tools'`（与调研 P1 / P2 的结论不同；probe 组合包的 `probe_host` 因此改用真实 `defineTool` 并因参数定义不合规而注册失败，属样例自身问题）。

- **PX 乙部分对本 ADR 的补充（2026-11-17，`experiments/px-gates-b/README.md`）**：批准构建的形式为断网沙箱中的 `pnpm rebuild <包名> --config.dangerously-allow-all-builds=true`；pnpm 重试约 140 s，`--fetch-retries` 改在准备沙箱的 pnpm 配置中设定（未实测）；组合锁文件改按"视图内归档并集的子集、每包可追溯"核对，差异入组合记录；静态分类下几乎所有带依赖的插件都可执行，重建规则几乎总会触发（预期后果，不放宽）。以上已写入"profile 准备"。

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
- **ADR-0017**：可执行组合包以任何方式离开有效插件集，或准备时发现漂移，删除并重建 `DSH_HOME` **与 HOME**，并在所有层级隔离工作区中的项目配置（含 `.git/hooks` 与 `.git/config` 中可执行的键），会话不能恢复。
- **ADR-0039**：`code_run` 只用于关闭了"本地工具"的空间与共享实例；个人实例中代码直接在实例沙箱内执行（REQ-SBX-001 修订注记）。
- **ADR-0041**：preset 的工具收窄只作用于工具总线与数据网关上的工具；个人实例进程内的插件工具与本地工具不受 preset 收窄。
- **ADR-0043**：DSH 插件的创作与试用在创作实例中进行；规格 038 的连接器插件试跑不变。

## 验证方式

- 实验闸门 PX-E4–PX-E8、PX-E12、PX-E15。
- 契约测试（每个支持的内核版本）：个人与创作组合的 `--dump-config` 断言；空间关闭"本地工具"时恰好禁用上表 9 行；准备后完整行清单与期望一致；兼容性样例集（REQ-PLG-001）。
- 依赖规则与单测：`dsh plugin` 只出现在允许的位置；古灵代码中没有对 `DSH_HOME` 与工作区路径的直接打开（静态检查 + 审查清单）；重建触发条件；权限请求自动规则。
- 隔离测试：撤回含 Host 代码的插件后，其写入 `DSH_HOME` 的全局指令与 profile 补丁不再生效；PX-E15 的链接与特殊文件用例。
- 端到端：创作一个插件 → 装进创作实例 → 试用 → 提交到市场（REQ-CH-008）。

## 开发阶段接受的前提与待办

- **Linux / 生产形态**：准备沙箱与个人实例同形态，前提同 ADR-0044"生产与 Linux 前提"（用户命名空间、Yama 或 Kubernetes 每实例 Pod、持久磁盘配额）。
- **未覆盖、功能上线前须以规格测试覆盖**：经批准构建的断网执行与被忽略构建清单核对（形式见 PX 乙部分与 ADR-0047）；准备沙箱 HOME 中 pnpm `fetch-retries` 配置使准备失败尽快结束（未实测）；完整的兼容性样例集（REQ-PLG-001，PX 只跑了缩减样例）；`openat2` 辅助程序（宿主侧须打开工作区文件时才需要）；工作台 skill 菜单的准备沙箱索引（PX-E6）；契约测试锁定个人与创作组合的 `--dump-config`、"本地工具"关闭时恰好禁用 9 行。

## 修订记录

- 2026-11-17 初稿（proposed）。
- 2026-11-17 按安全审查与文档审查修订（协调者转达）：`DSH_HOME` 残留（PX-E12、重建规则、完整行清单比较、`--dump-config` 只在无网络的准备沙箱中并定性为一致性检查）；宿主侧工作区访问（PX-E15）；创作实例数据 ≤ L2、无标识，真正的控制是作者视图；准备阶段构建断网；硬规则改写覆盖进程内子 agent、本地执行与文件工具、`agent-team` 行；修订清单加入 CLAUDE.md、ADR-0012、ADR-0017、ADR-0039；明确推翻 ADR-0013 的一律拒绝；协调者决定写入（本地工具缺省开启、权限提示按 DSH 缺省、Creator 对所有成员开放、暂不联网），待决问题清空。
- 2026-11-17 按安全复审（N5、N6）与文档复审（N1）修订：重建触发扩展到可执行组合包以任何方式离开有效插件集；重建时隔离工作区的项目配置目录（PX-E12 列出完整清单）；写明阻塞等待只适用于 DSH 原生权限请求，MCP 写审批仍为异步。
- 2026-11-17 按实验闸门 PX-E4–E8、PX-E12、PX-E15（步骤 9.0 甲）修订：准备命令固定 `--registry` 与 `--ignore-scripts`，失败即重建；profile 逐项只读挂载、只读空 home patch，重建 `DSH_HOME` 保留；工作区隔离清单补全；权限请求按 `toolCallId` 关联；skill 清单在准备沙箱中索引；创作组合不含 Creator 预设与 `tool-cordis`。状态仍为 proposed。
- 2026-11-17 按安全审查（H1、H2、H3、M2、M3、L2 及协调者对 `.git` 的决定）修订：重建同时删除 HOME；skill 根加 `$DSH_AGENTS_HOME/skills`，定义会话 cwd；工作区在所有层级隔离，`.git` 只隔离钩子与可执行配置；准备沙箱只挂载自己新建的目录，`--dump-config` 在只读 profile 与一次性 `DSH_HOME` 上运行、失败即重建，可执行组合包离开时从空重新准备，`remove` 也带 `--registry`；创作实例的安装改为"批准即请求"；权限卡片的关联与冻结规则。PX-E12 复测。状态仍为 proposed。
- 2026-11-17 并入 PX 乙部分结论：批准构建的命令形式；pnpm 重试配置；组合锁文件按并集子集与可追溯性核对；静态分类使重建几乎总会触发（预期后果，规则不变）。状态仍为 proposed。
- 2026-11-17 接受（autonomous, 2026-11-17；开发阶段）：PX-E4、E5、E8、E15 通过，PX-E12 部分成立（逐项只读挂载），PX-E6、E7 不成立并已按结论修订；未覆盖项见"开发阶段接受的前提与待办"。CLAUDE.md 硬规则"不碰 DSH 内部"与"实例安全"（原"空间实例安全"）、kernel-surface 正表与"明确不碰"已按本 ADR 改写；修订已写入 ADR-0012、0013、0014、0017、0039、0041、0043。
- 2026-11-18 修订注记（规格 040 审查与用户决定；决策不变，只补实施细则与例外）：
  - **硬规则例外扩充**（CLAUDE.md 同步）：启动器可为本 ADR 列出的只读挂载条目（及 home patch）创建空的挂载点占位并以 `lstat` 核对类型，从不打开或读取内容；工作区沙箱可只读挂载启动器所有的 `DSH_HOME` 与 `DSH_AGENTS_HOME` 根目录，其中的古灵脚本只读取 `skills/*/SKILL.md` 的前言（名称、描述），以 `lstat` 进入、不跟随链接，只经 stdout 交出 JSON（复审 N1）；按成员停用一个自上次重建起可执行的归档的行，对重建规则等同该归档离开（9.7 注记）；每次启动前整体删除并重建 `$DSH_HOME/profiles/acp` 属于"删除整个目录"。
  - **与 DSH 一致（用户决定）**：个人实例的 HOME、`DSH_AGENTS_HOME` 与 `DSH_HOME` 中的用户 skill 跨重启保留（个人组合的 `stateDirs` 含三者），只由本 ADR 的重建规则清除；工作台 skill 菜单含个人 skill，清单来自上条的沙箱只读索引。
  - **可执行判定自上次重建起粘滞**：一个归档自上次重建以来任一次被判为可执行（含"本地工具开启时携带 skill"），在离开有效插件集时按可执行处理，只限域内判定也用这一粘滞值（开启 → 关闭"本地工具" → 卸载仍触发重建）。
  - **"本地工具"开关的范围**：只禁用 DSH 内置的命令与文件工具（9 行）；含代码的插件（Host 代码、stdio MCP、`!!js`）仍在沙箱内执行代码。代码执行服务（5.5）hold 期间，关闭"本地工具"的空间中个人实例没有内置的代码执行能力。
  - **锁文件规则的实现**：古灵不读 profile 的锁文件与 `.modules.yaml`，改以"该次准备经中继实际取得的包文件 ⊆ 视图归档并集且完整性一致"实现，并以包文件内容（`scripts` 的安装类钩子、`binding.gyp`）判定安装脚本。等价性的前提：每代全新的 HOME、pnpm 存储与 profile；依赖闭包中每个依赖说明都是注册表形式（无 `file:`、`link:`、`workspace:`、git、tarball 地址与 `npm:` 别名，夹具构建与 9.3 入库强制）；`bundleDependencies` 的内容随根包包文件扫描与分类；包文件基名等于包名；包源拒绝提供依赖说明不是普通版本或范围的元数据（ADR-0047、NFR-SEC-010 同步注记）。
  - **preset 说明只读**：个人实例中 preset 说明由启动器写入只读说明目录，会话工作目录为其下预建并读写挂载的 `work/`；空间与用途的 preset 集合计入组合，新 preset 在实例空闲重启后可用。
  - **准备沙箱中的决定只依据宿主侧事实**（中继记录的取得的包、启动器核对的条目类型、沙箱退出状态）；`--dump-config` 的比较仍为一致性检查，被伪造的"通过"可以接受。
- 2026-11-18 修订注记（规格 041，用户决定与审查修订；决策不变，CLAUDE.md 同步）：
  - **批准构建的执行**："流程"第 1 条中经批准的构建由运行时宿主在**新的、没有任何网络与上游套接字、不注入凭据、只挂载该代准备目录**的沙箱中执行；执行前核对：取得的包按完整三元组归属，有安装脚本的 ⊆ 已批准集合（宿主侧事实，代替读取 `.modules.yaml`）；**该代取得的每个包**都在公共注册表记录中且完整性一致（ADR-0047 同日注记；协调者决定取更严的方案）；构建代的 pnpm 配置另关闭提升（`hoist: false`，规格 041 T001 E2 证实不影响 DSH 加载时）。命令形式由规格 041 T001 E2 决定：pnpm 12.11.2 支持按包的构建许可即用它，否则用 `pnpm rebuild <包名> --config.dangerously-allow-all-builds=true`，且只在"只重建所列的包"的镜像检查通过时允许。构建后启动器以常量重写它拥有的文件。这是硬规则例外的明确扩充：该命令不是 DSH 命令。
  - **入库参考准备**：ADR-0047 的参考准备在入库宿主的一次性无网络沙箱中、对该次入库任务新建并只在该任务中挂载的 profile 调用 `dsh plugin add --ignore-scripts` 与 `dsh --dump-config`，任务结束即删除；列入硬规则例外。
  - **启动前复核**：每次启动（含崩溃恢复）前复核当前代中的每个归档对实例的租户仍可见且未被安全撤回，否则按"可执行组合包离开"重建（规格 041 AC16）。

> **实施注记（2026-11-19，规格 041 T001 E2 / 内核审查 H1）**：批准构建的命令形式为 pnpm 12.11.2 的 `pnpm rebuild <包名…> --config.allowBuilds=<{"名@版本": true}>`（只构建所列的 名@版本，HOME 配置中的 `allowBuilds` 不生效；不使用 `dangerously-allow-all-builds`），由镜像检查"rebuild 只重建所列的包"锁定；DSH 的 profile 为 `nodeLinker: hoisted`，`hoist: false` 不起作用，因此**不启用**提升设置（R125 改以闭包公共可核对、无网络无凭据与构建后重写缓解）。

> **实施注记（2026-11-19，规格 042，协调者决定；决策不变）**：按成员停用插件的行（"决策"中"按成员的停用"、2026-11-18 注记中的"9.7 注记"）提前到步骤 9.4 实施：只限成员本人范围，行 id 必须属于该插件当前生效版本在空间内核版本与本人能力策略下的参考行、不是基础组合包的行；停用的行计入组合哈希并写进最后一层 `--patch`；停用一个自上次重建起可执行的归档的行按"离开有效插件集"重建（重建原因仍记为 `executable-left`），重新开启行不重建。工作台右侧栏显示 skill 正文时，插件 skill 取自入库记录、工作区 skill 在工作区沙箱中只读读取（`read-skill`，不挂载 `DSH_HOME` 与 `DSH_AGENTS_HOME`）；个人 skill 的正文不读取，本 ADR 与 CLAUDE.md 的例外不扩大。

> **实施注记（2026-11-19，规格 043 / 步骤 9.5，协调者决定 1、5；决策不变，只补创作实例的实施细则，CLAUDE.md 例外不扩大）**：
> - **试用为不阻塞回合的卡片**：创作实例中 `plugin_manager` 的**任何**权限请求（规格 043 T001 E1：rc.1 的 8 个动作——列出、设置、安装、移除与版本豁免——全部先询问）对 DSH 一律答"拒绝"，实例内从不执行插件管理；其中可解析为"安装工作区内的本地目录"的（绝对路径、规范化后在 `/ws` 内、路径段合规；相对路径按 DSH 进程启动目录解析，因此一律在工作区外）另以会话事件显示"试用"卡片，不阻塞回合；作者确认后才打包。原因为封闭的中性枚举（`not-local-dir`、`outside-workspace`、`path-invalid`、`unparseable`），审计不含输入内容。上文"内核权限请求"一节中"在准备沙箱中打包草稿"改为**打包沙箱**（下条）。
> - **打包沙箱（不是准备沙箱）**：一次性 gVisor 沙箱以 `ro,nosuid,nodev,noexec` 共享挂载该创作实例的工作区（实例可同时运行），唯一网络是该实例的 `pkg` 中继（作者视图 = 已发布且对本租户可见的归档 ∪ 作者本人 `pending-review` 版本的归档，由包源按数据库计算），不挂载 `DSH_HOME`、HOME、`agents-home`、preset 目录与模型 / 数据上游，不注入凭据；以 `openat` + `O_NOFOLLOW` 逐段进入，拒绝链接、硬链接与特殊文件，拒绝凭据、数据、文档与压缩容器文件；只经 stdout 交出归档字节。宿主侧从不读取工作区文件、从不解包。归档在扫描前只在 server 内存中，经入库宿主的无网络 `scan` 沙箱扫描，通过后才写库（草稿）。被分配审核的待审归档**不**在作者视图中（上文"真正的控制"一条据此收窄），只经审核人自己的创作实例的准备视图、以试用行授权进入。
> - **本人草稿重建豁免**（协调者决定 1）：重建触发对创作实例中的已安装归档与审核项照常适用；作者**本人草稿**离开试用集不触发重建，七个条件全部满足才豁免：（1）按试用行判定（来自 `origin = draft` 的试用行且草稿所有者 = 实例成员），离开的杂凑同时等于任何市场版本、平台版本或审核项的归档时不豁免；（2）撤回清单命中与安全类决定导致的离开不豁免；（3）审核污染——准备记录上由组合计算的 `review_tainted`（该代含审核项，或上一代被污染且两代之间没有重建）为真时不豁免；（4）只适用于 `authoring` 类别（数据库约束其只在非生产个人宿主上），其 `DSH_HOME` / HOME 从不共享或迁移；（5）成员离开空间、租户下线与保留期到期时删除创作实例的 `DSH_HOME` 与 HOME；（6）界面说明残留并提供"重置创作实例"（删除重建 `DSH_HOME` 与 HOME、隔离工作区项目配置，试用集保留）；（7）每一条有单元测试。前提：创作实例中 agent 借本地工具本就能写 `DSH_HOME`、HOME 与工作区（kernel-surface "已知行为"）。
> - **草稿观察行**：草稿没有入库参考行；核对时实际行清单中不在期望中的行，只在同时满足以下四条时作为观察行接受：行 id 不在期望集中；归属恰为草稿的根包；同一 id 只出现一次（T001 E4：插入同 id 行时 `--dump-config` 出现两行同 id，解析即拒绝）；不匹配方言给出的强制禁用类别（联网、DeepSeek 官方外联、插件市场组合包、`tool-cordis`），或匹配时为禁用。不满足即核对失败 `draft-row-rejected`（按核对失败重建）。其余行仍须完全相等。
> - **创作代从不执行批准构建**（协调者决定 5）：需要批准构建的已安装归档不进入创作实例的有效集，带安装脚本的草稿被拒，审核项需要构建即不能试用，取得的包有安装脚本即准备失败 `authoring-build-unsupported`，宿主对创作实例的 `build` 一律拒绝；"流程"第 1 条与 2026-11-18 注记中的批准构建（CLAUDE.md 例外（2））不用于创作实例。
> - **Creator 随包 skill**：以覆盖已有 `skill-filesystem` 行的 `customSkillDirs` 挂载（T001 E3：以 `insert` 新增一行时 `--dump-config` 把它放在以补丁文件路径为标题的段，行清单不可解析），目录与 skill 名只在方言中；创作组合相对个人组合只多开启 `tool-plugin-manager` 一行。

> **实施注记（2026-11-22，规格 050 / 步骤 9.5b，协调者决定 3、8；决策不变，CLAUDE.md 例外不扩大）**：`--dump-config` 比较另判定每行**加载的包与形状**：插件行只能加载方言允许清单中的内核包（逐字匹配的模块说明符）或本组合实际取得且静态可加载、不在内核安装树中的包；基础行只在（id、包、行级键集合、配置规范化杂凑）都等于 `pnpm kernel:base-rows` 生成值时豁免（古灵最后一层整体写入配置的行只比前三项）；计算的 `name`、路径 / URL / `node:` / Node 内置模块名、未知行级键与嵌套的分组 / 包含项一律受限；端口没有该能力即核对拒绝任何非空插件集（失败即拒绝）。**定性**：对**不含代码的组合包**这是一项控制（前提是核对沙箱不运行组合包代码，已由契约与入库金丝雀锁定）；对含代码的组合包仍只是一致性约束，安全仍由 ADR-0044 承担。非草稿受限行以 `kernel-package-row` 直接 `refused`、**不重建**（结果由归档内容决定；偏离"流程"中核对失败即重建一次）；只有草稿行受限时为 `draft-row-rejected`，沿用重建一次。安装树包名取自运行时目录的 `runtime/dsh-<版本>/pnpm-lock.yaml`（不在 `DSH_HOME` 下），实测只经 `dsh plugin --profile acp add`、`--dump-config` 的输出与 ACP 会话。
