---
status: approved (autonomous, 2026-11-13)
dsh-version: 0.2.2-rc.1, 0.2.2-rc.2
verified-by: experiments/src/v1-token.ts, v2-models.ts, v2b-executor.ts, v4-baseline.ts, v5-concurrency.ts, v6-resume.ts, packages/kernel-contract/src/suite.ts（规格 013 模型凭据与模型端拒绝；规格 036 "REQ-KER-009 preset 加入运行中的实例且不影响已有会话"）, packages/kernel-dsh/test/instructions.contract.test.ts（规格 036：优先级引导语与从宽到窄的顺序、超预算丢弃最宽一级、启动组合与 preset 无关）, experiments/presets-6.2/（规格 036 T001 E1–E5）, experiments/dsh-plugins/run.ts（插件调研 P1–P6）, experiments/px-gates/（PX-E1–E8、E12–E15：e1.ts、e1b.ts、e2.ts、e3.ts、e4.ts、e5to8.ts、e5b.ts、e5c.ts、e12.ts、e13.ts、e14.ts、e15.ts、compat.ts）, experiments/px-gates-b/（PX-E8 数据样例、E9–E11 与中继 mTLS：e9.ts、e10.ts、e11.ts、e11i.ts、mtls.ts）, packages/kernel-dsh/test/personal.contract.test.ts、dump-config.test.ts、permission.test.ts、runtime-images.test.ts（规格 040：个人组合、`--dump-config` 解析、权限关联、PREP_SHAPE / WSOPS_SHAPE）, packages/kernel-contract/src/suite.ts（规格 040：个人组合拒绝与原生权限请求）, packages/core/test/classify.test.ts（规格 040：组合包格式分类，#22）, e2e/personal/redteam-plugins.isolation.test.ts、compat.isolation.test.ts（规格 040 AC16、AC17）, packages/kernel-dsh/test/build.contract.test.ts（规格 041 #14：真实 DSH 与 pnpm 12.11.2 的按包构建许可）, apps/runtime-host/image/check.ts（规格 041：批准构建只重建所列的包、伪造包清单被拒、构建沙箱无网络；入库参考准备）
---

# DSH 接触面清单

古灵对 DSH 的全部依赖点。每次 DSH 升级必须对照本表检查；新增依赖点必须先登记。表中"方言字段"指 `packages/kernel-dsh/src/dialects/<版本>.ts` 中承载该差异的位置。

#14–#21 随 ADR-0044–0047 接受（2026-11-17，开发阶段）登记，"实测"一栏来自实验闸门 PX-E1–PX-E15（开发形态：Docker Desktop、gVisor、0.2.2-rc.1）；对应的方言字段与能力在步骤 9.1 / 9.2 实施时落地，Linux / 生产形态的复测见 ADR-0044"生产与 Linux 前提"。

## 依赖的接触面

| # | 接触面 | 古灵用途 | 0.2.2-rc.1 实测 | 方言字段 |
|---|---|---|---|---|
| 1 | 启动器 `dsh --profile acp --patch <f>…`；`--dump-config` | 启动实例；契约测试检查最终组合（含 R16：在原地重启保留的 `DSH_HOME` 上检查） | 可用；`--patch` 为最后一层 | `launch.args`、`launch.flags` |
| 2 | profile 组合：bundles `dsh-base` + `dsh-acp-app`，patch 条目 `- id: <行> [disabled] [config]` | 下发 provider、安全基线（preset 不产生 patch，规格 036） | patch **整体替换**行 config；后续层可重新开启 | `providerLayer`、`securityLayer`、`disabledRows`、`forbiddenPackages` |
| 3 | `llm-pi-ai` 行 `providers.<路由>`：`api: openai-completions`、`baseURL`、`apiKeyEnv`、`models[]`；DSH 以 `Authorization: Bearer <apiKeyEnv 的值>` 调用；profile 的模型 id 原样作为请求的 `model`（即模型网关的路由键：目录虚拟名或 `guling-default`，规格 013） | 所有模型指向古灵模型网关 | 可用 | `providerLayer`、`modelBinding` |
| 4 | `acp` 行 `provider`、`model` | 会话默认模型 | 可用（`agent-default-model` 在 ACP 下不生效） | `modelBinding` |
| 5 | ACP 客户端协议（`@agentclientprotocol/sdk` 1.4.0）：`initialize`、`session/new`（cwd、`mcpServers[{type:'http',name,url,headers}]`）、`session/prompt`、`session/cancel`、`session/close`、`session/list`、`session/resume` | 驱动会话；`session/list` 兼作健康探针（每 10 秒、超时 5 秒，规格 003 AC2）；`initialize` 的 `clientCapabilities` 保持为空（不提供文件与终端的客户端能力，ADR-0044，契约测试锁定） | 全部可用 | `driver.mcpServer`、`driver.stopReasons`、`capabilities.healthCheck` |
| 6 | `session/set_config_option`：配置项 `model`，值为 JSON 字符串 `["<provider>","<model>"]` | 按会话选择模型（orchestrator / executor）；打开根会话时按 preset 选择编排模型（`openSession({ model })`，规格 036） | 可用 | `driver.modelOption` |
| 7 | `session/update` 通知（`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、配置变更、上下文用量） | 时间线、审计（未识别的类型以 `kernel.unknown` 保留 update 本体，不含内核会话 id） | 可用 | `normalizeEvent` |
| 8 | `session/request_permission`（仅根 agent，选项 allow_once / reject_once） | 共享实例（执行者池、评测、试跑池）：兜底，意外请求一律拒绝；个人实例与创作实例见 #18 | 空间实例未出现 | `driver.rejectOptionKinds` |
| 9 | MCP 工具命名 `mcp__<serverName>__<tool>` | PEP 审计中把工具名映射回古灵工具 | 可用 | `toolName` |
| 10 | `agent-instructions` 行：`maxBytes`、`projectRootMarkers`、`instructionFileCandidates`、`localInstructionFileCandidates`；首个 pre-step 读入一次 | 三级 AGENTS.md 偏好记忆；preset 会话的 server 合并说明文件（成员目录的同级目录 `<member>~p<h>`，平台文本收尾；规格 036） | 可用（标记 `.guling-root`）；各级合成一条消息、从宽到窄，引导语声明更具体的优先；超预算整份丢弃最宽一级；会话中与 `resume` 时重读并告知变化（规格 036 E1） | `securityLayer`（`agent-instructions` 行）；`capabilities.instructionBudgetBytes`（与 `maxBytes` 同一常量）；`instructionPrecedenceNotice`、`instructionDropOrder`（契约用例 `instructions.contract.test.ts` 锁定） |
| 11 | 环境变量：`DSH_HOME`、`DSH_AGENTS_HOME`、`DSH_TELEMETRY_DISABLED`、`NARB_DISABLE_NATIVE_CACHE`（原生插件就地加载，运行时 /tmp 保持 noexec）、`HOME`、模型密钥变量（步骤 3.4 起为实例绑定凭据，由 server 按实例铸造、经启动计划 `instanceSecrets` 注入，ADR-0020） | 实例隔离 | 可用 | `launch.env`、`launch.dirs`、`launch.secretEnv` |
| 12 | 进程退出与 stdin EOF 关闭语义 | 实例生命周期 | stdin EOF → 有界关闭 | `launch` |
| 13 | ACP `session/resume`（会话状态由 DSH 存于 `DSH_HOME`）；共享实例原地重启只保留 `dsh-home`，`HOME` 与 `DSH_AGENTS_HOME` 重建为空（实验 V6，ADR-0017）；个人组合原地重启保留三者（规格 040） | 实例崩溃后原地恢复会话（规格 009）；个人组合（规格 040）的 `stateDirs` 为 `dsh-home`、`home`、`agents-home`（与 DSH 一致，跨重启保留，只由 ADR-0045 的重建清除） | 可用：保留 `dsh-home` 时恢复成功、历史延续、恢复时传入的 MCP 请求头生效；全新目录或未知会话 id 报错（rc.1 实测；rc.2 经 `kernel:check` 2026-11-14 契约测试通过） | `launch.stateDirs`、`driver.resumeSession`；契约测试"原地重启后恢复会话"与"20 个会话恢复率" |
| 14 | `dsh plugin --profile acp add <包名>@<版本> \| remove <包名>`，固定带 `--registry=<内部包源视图>` 与 `--ignore-scripts`（PATH 上须有 pnpm） | 只在准备沙箱中、对只属于单个个人 / 创作实例且由古灵新建的 profile 目录与 `DSH_HOME` 安装或卸载插件，由 DSH 自己写入（ADR-0045）；来源只是内部包源中按完整性值固定的包（ADR-0047）；任一命令失败即丢弃该 profile 从空重新准备。规格 040：只用 `add`，每代从空 profile 开始，从不 `remove`；插件集为空时基础 profile 由方言的 bootstrap 命令 `dsh --profile acp --dump-config` 在准备沙箱中产生（规格 040 T001 E9：该命令写出完整的基础 profile；为每个条目放空占位则启动失败）。规格 041（2026-11-18，用户决定）：另在入库宿主的一次性无网络入库沙箱中，对该次入库任务新建、只在该任务中挂载的 profile 执行同一 `add`（`--registry` 为沙箱内回环视图库 `http://127.0.0.1:18082/`，只提供该候选归档）与 `--dump-config` 做参考准备；批准构建在无网络、无上游、无凭据、只挂载该代准备目录的沙箱中以方言 `buildArgs` 执行：`pnpm rebuild <包名…> --config.allowBuilds=<{"名@版本": true}>`（规格 041 T001 E2：pnpm 12.11.2 只构建所列的 名@版本，未许可的有脚本包使命令失败；HOME 配置中的 `allowBuilds` 不生效，只认命令行；DSH 的 profile 为 `nodeLinker: hoisted`，`hoist: false` 不起作用而不启用；以"只重建所列的包"的镜像检查锁定），不是 DSH 命令；引擎不兼容时 `add` 的输出含 `is incompatible with dsh <版本>`（T001 E4，方言识别） | 可用（PX-E4，pnpm 12.11.2）：首次 1.2 s、缓存命中 0.85 s、`remove` 0.7 s；pnpm 12 忽略 `npm_config_registry`，必须传 `--registry`；不带 `--ignore-scripts` 时含构建脚本的包使整次安装失败并使之后对该 profile 的全部 `add` / `remove` 失败；失败不恢复 `package.json`；`--fetch-retries` 不能透传：改在准备沙箱 HOME 的 `~/.config/pnpm/config.yaml` 中以 camelCase 键设定（规格 040 T001 E2 实测：只有该文件或 `pnpm_config_*` 环境变量生效，失败约 0.7 s 结束，缺省约 140 s） | 能力 `profilePreparation: 'dsh-plugin-cli' \| 'none'`；命令行由方言 `profilePreparation`（`addArgs`、`bootstrapArgs`、`verifyArgs`）提供，启动器只按固定形状核对（`PREP_SHAPE`）；文档门禁检查 `dsh plugin` / `--dump-config` 命令片段只出现在 `packages/kernel-dsh/src/dialects`（与 `pnpm kernel:check`）。规格 041：方言另有 `buildEntry` / `buildArgs`（批准构建）与 `engineIncompatible`（引擎拒绝输出的正则），镜像 `PREP_SHAPE.build` 与方言由 `packages/kernel-dsh/test/runtime-images.test.ts` 交叉核对；文档门禁的 dsh-internals 检查扩充到构建许可片段（`--config.allowBuilds`、`allow-builds`、`allowBuilds`、`onlyBuiltDependencies`、`--allow-build=`、`dangerously-allow-all-builds` 及其环境变量形式），扫描范围为 `apps`、`packages`、`tools` 的源码（不含测试与 `dialects/`） |
| 15 | `dsh --dump-config` 的完整行清单：每段带 `# == <组合包>` 归属，可得到（行 id、所属包、启用状态） | 准备后的一致性检查（不是安全检查）：在一次性空 `DSH_HOME` / HOME、profile 逐项只读挂载、无网络的沙箱中运行，与期望清单（内核基础行 + 各归档入库参考准备的行 + 古灵 `--patch` 层）比较，不一致或命令失败即重建（ADR-0045）；入库参考准备记录行清单与 MCP 服务器定义（ADR-0047） | 可用（PX-E4 复测、PX-E11 参考准备）；安装 / 卸载前后差异恰为该包的行；（规格 040 实测更正：DSH 0.2.2 的 `--dump-config` 不求值 `!!js`，只原样打印表达式，核对沙箱中不运行组合包代码；`!!js` 在实例加载时求值） | 方言 `profilePreparation.verifyArgs`、`parseRowList`（`dump-config.ts`）、`baseRows`（`base-rows-*.ts`，由 `pnpm kernel:base-rows` 生成）；`pnpm kernel:check` 用同一命令与解析器 |
| 16 | profile 在 `DSH_HOME` 之外准备，逐项只读挂载到 `$DSH_HOME/profiles/acp/`：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`node_modules`；另以只读的空 patch（`[]`）占住 `$DSH_HOME/cordis.patch.yml` | 插件运行时不能改写已安装的组合与补丁（ADR-0045 残留处理）；挂载点占位（空文件 / 空目录）由启动器创建并以 `lstat` 核对类型，不读内容；准备后缺失的条目以只读空占位挂载；每次启动前整体重建 `profiles/acp`（规格 040，CLAUDE.md 例外） | 部分成立（PX-E12）：DSH 只从 `$DSH_HOME/profiles/<名>` 读取 profile 且每次启动重写 `cordis.yml`，整个目录只读即启动失败；逐项只读挂载可启动、会话可恢复，插件写这些条目得 EROFS；`cordis.yml` 与 `compatibility.json` 保持可写——规格 040 起每次启动前整体重建 `profiles/acp`，二者在每次启动时被删除；home patch 中的 `!!js` 会在下次启动执行 | 能力 `externalProfileDir: 'per-entry' \| 'none'`；`launch.dirs` |
| 17 | 个人与创作能力集（ADR-0045 能力表）：重新开启 `tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`skill-filesystem`、`tool-skill`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`（rc.2 另有 `agent-team`、`tool-agent-team`）、`tool-goal`；联网行、DeepSeek 官方外联行、`tool-cordis`、`dsh-experimental-plugin-market-bundle` 不加入；`tool-plugin-manager` 个人实例禁用、创作实例显式 `disabled: false`；创作实例以 `customSkillDirs` 挂上 Creator 随包 skill（`agent-experience`、`cordis-plugin-development`、`editing-cordis-compositions`、`cordis-composition-reference`）；空间关闭"本地工具"时恰好禁用前 9 行 | 个人实例"与 DSH 一样"的本地文件、终端、skill、子 agent、工作流；对话中创作插件（REQ-PLG-005）。**没有 Creator 预设** | PX-E1 / E5：终端工具在缺省 `workspace-write` 下需要沙箱根中的 bubblewrap（gVisor 内可用）；PX-E7 不成立：ACP 不提供预设选择（`session/new` 只有 `model` 配置项、没有 modes），`cordis` 预设不可选，`tool-cordis` 插入后模型不可见，基础组合包把 `tool-plugin-manager` 设为禁用 | 方言 `personalLayer`；能力 `personalComposition`；契约测试以 `--dump-config` 锁定个人与创作组合 |
| 18 | ACP `session/request_permission` 的内容（个人与创作实例）：请求本身只带 `toolCallId` 与选项；工具名与参数（命令、`file_path`、`plugin_manager` 的 `target`）在此前同一 `toolCallId` 的 `tool_call` 更新的 `rawInput` 中；DSH 缺省 `workspace-write` + `ask` | 先过古灵自动规则（恰好一个同 id `tool_call`、冻结参数，否则拒绝），再按 DSH 缺省交给成员，回合阻塞等待（REQ-APR-005，ADR-0045）；卡片标"由实例报告"；子 agent 的请求由 DSH 固定为拒绝。规格 040：`tool_call_update` 的 `rawInput` 整体替换先前值，在 `request_permission` 到达时冻结并只显示冻结值；允许只选 `allow_once`；被淘汰的 id 留墓碑 | PX-E5：工作区内写与任意位置读不询问；工作区外写先被拒并提示可升级，模型带 `sandbox_permissions` 重试才询问（`allow_once` / `reject_once`）；`plugin_manager install_bundle` 同样以升级询问；拒绝即不执行 | 能力 `permissionForwarding`；方言 `permission.allowOptionKinds`（只选 `allow_once`）、`permission.pluginManagerTools`（自动拒绝）、`permission.toolName`（取自关联 `tool_call` 的 `title`）；`driver.rejectOptionKinds` |
| 19 | skill 的来源与清单：skill 根为插件 `customSkillDirs`、项目根（最近的 `.git`）的 `.agents/skills` 与 `.dsh/skills`、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`；DSH 另读 `$DSH_HOME/AGENTS.md`、`$DSH_AGENTS_HOME/AGENTS.md` 与启动目录 `.env` | 工作台 `/` 菜单：插件 skill 取自归档记录，工作区 skill 与 `$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills` 的个人 skill 由工作区沙箱只读索引 `SKILL.md` 前言（不跟随链接，PX-E15；CLAUDE.md 例外，规格 040）；`DSH_HOME` / HOME 重建与工作区所有层级隔离的清单（ADR-0045） | PX-E6 不成立：DSH 不经 ACP 报告 skill（没有 `available_commands_update`），只出现在发给模型的 `<available_skills>` 中；PX-E12 以 strace 列出读取清单（`.tmp/px-gates/e12-cwd-reads.txt`） | 方言 `profilePreparation.skillRoots`（规格 040 已实施：工作区沙箱 `index-skills` 只读挂载 `data/dsh-home` 与 `data/agents-home` 根目录，以 `lstat` 进入 `skills/`）；接口 `GET /api/sessions/{id}/skills` |
| 20 | 按行 id 停用组合包插入的行（`- id: <行> disabled: true`，在古灵最后一层 `--patch`），以同名的会话级 HTTP MCP 替代被停用的 MCP 行（扩展 #2、#5） | 按成员停用插件的行；数据插件的数据 MCP 服务器经数据网关挂载，模型可见工具名不变（ADR-0046） | PX-E8：停用后其工具消失；同名会话级 MCP 的工具名仍为 `mcp__<名>__*`；进程内子 agent 的模型请求不含会话 MCP 工具（V2） | `disabledRows`、`driver.mcpServer` |
| 21 | DSH 在 gVisor 长驻沙箱中运行（`runsc --network=none --host-uds=open`，沙箱 stdio 承载 ACP）：模型与 MCP 的 URL 指向沙箱回环转发器（扩展 #3、#11）；启动目录为工作区、`DSH_HOME` 与 HOME 之外的只读空目录 | 个人实例、创作实例与准备沙箱（ADR-0044） | PX-E1：可用；重启到首个会话 P95 4.41–4.52 s、空闲常驻 168–180 MiB（开发形态）；沙箱根须带 bubblewrap 与 pnpm | `launch.*`、`providerLayer` |
| 22 | DSH 组合包格式：`package.json` 的 `dsh.bundle.patch`、patch 中的 `insert` 行、`!!js` 标签与其本包路径惯用法（`createRequire(baseUrl).resolve('<包>/package.json')`）、MCP 行的 `transport`；入口字段 `main` / `exports` 等 | 归档的静态可执行分类（ADR-0047，`packages/core/src/dsh-plugins/classify.ts`；9.2 夹具构建、9.3 入库）：任何看不懂的形态一律算可执行 | 夹具 12 个按此分类，参考准备的行清单与分类一致（规格 040 T007） | 不在方言中（分类在入库端，不随内核版本分支）；**升级复核**：`pnpm kernel:check` 时人工核对组合包格式（patch 语法、标签、`dsh` 字段）是否变化，变化即更新分类器与其单元测试 `packages/core/test/classify.test.ts`。规格 041：入库脚本 `apps/runtime-host/sandbox/intake.ts` 复用同一分类器并据此给出内容类别（host-code、mcp、skill 等，取自包内容而不是参考行；内核审查 M2 的「由参考行推导」未采用：行的含义要靠 DSH 的行 id 约定，属方言知识，入库端不分支），同样纳入升级复核 |

## 安全基线禁用的行（ADR-0014）

只适用于共享实例（执行者池、评测、试跑池）；个人实例与创作实例的组合见 #17（ADR-0044 / ADR-0045）。

`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http`、`tool-skill`、`skill-filesystem`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`tool-goal`、`llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek`、`tool-plugin-manager`。

不能禁用（会导致启动失败）：`agent`、`session`、`session-persistence-jsonl`、`llm`、`tools`、`system-prompt`、`session-projection`、`acp-app-startup`、`tool-executor-native`、`agent-loop`、`acp`。

模型可见工具白名单（方言 `toolAllowlist`）：`mcp__guling__*`、`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、`todo_write`、`get_goal`、`create_goal`、`update_goal`。DSH 新版本新增的工具行若出现在模型可见工具中，契约测试失败，必须在方言中明确处理。

## 明确不碰

DSH 自带 Web 界面与实例 token、SDK 驱动、DSH 进程内子 agent、内置定时（`dsh-schedule`，ACP 组合中不存在）、跨会话引用（`dsh-session-reference`，ACP 组合中不存在）、本地执行与文件工具、DSH 插件 API（不再需要上下文插件，见 ADR-0010）、DSH_HOME 内文件的直接读写、会话文件格式。

加注（ADR-0045，2026-11-17 接受）：

- "DSH 进程内子 agent""本地执行与文件工具""DSH 插件 API""DSH_HOME 内文件的直接读写"四项改为**只在共享实例中不碰**；个人实例与创作实例按 ADR-0045 与上表 #14–#21。
- 古灵代码在任何实例中都不打开、读取、写入或解析 `DSH_HOME` 下的文件；唯一例外是运行时宿主在准备沙箱中对单实例、由古灵创建的 profile 目录或 `DSH_HOME` 调用 #14、#15 的文档化命令行，由 DSH 自己写入；删除整个目录（重建、实例销毁、保留期清理、擦除）不算读写其内容。
- "DSH 插件 API"在个人实例中的含义是由 DSH 自己的加载器加载第三方插件；古灵自身仍不编写、不加载上下文插件，也不调用插件 API。
- "DSH 自带 Web 界面与实例 token""SDK 驱动""会话文件格式"不变；内置定时与跨会话引用在 ACP 组合中仍不存在。

## 已知行为（升级时复核）

| 行为 | 影响 | 来源 |
|---|---|---|
| DSH 会把 `<system-reminder>` 等上下文作为额外 user 消息追加在用户提示之后 | 模型网关、注入检测按"整回合"处理 | V1 |
| DSH 进程内子 agent 不继承会话挂载的 MCP | 执行者由古灵托管（ADR-0012） | V2 |
| macOS 上本地写工具可写出工作区且不请求审批 | 共享实例中本地文件工具必须禁用；个人实例中在 gVisor 沙箱内以 DSH 缺省 `workspace-write`（bubblewrap 后端）开启（#17） | V4；PX-E1 / E5 |
| 未配置标记时 AGENTS.md 向上读到含 `.git` 的目录 | 必须配置 `projectRootMarkers` | V4 |
| 启动目录 `.env`、`$DSH_HOME/.credentials.yaml` 会被读取 | 空启动目录；只用环境变量注入凭据 | 包文档 |
| npm 页面 README 与安装版本不一致 | 一律以安装版本与实测为准 | V1 |
| 0.2.2-rc.2 新增 `agent-team`、`tool-agent-team`（团队模式任务板，依赖子 agent） | 方言 `dsh-0.2.2-rc.2` 在共享实例中禁用；个人与创作实例开启（#17） | 1.10 |
| DSH 原生插件加载器（传递依赖 `node-addon-native-custom-loader`，非 DSH 文档接口）先把 `.node` 复制到 `os.tmpdir()` 再 dlopen；`NARB_DISABLE_NATIVE_CACHE=1` 改为从包目录就地加载 | 运行时容器 `/tmp` 为 noexec 时实例启动即退出；方言设置该变量。升级时开关可能悄悄失效：kernel:check 与冒烟（`server + DSH` 检查）必须在 noexec `/tmp` 的运行时镜像中真实启动 DSH 复核 | 2.5 冒烟 |
| ACP `initialize` 的 `agentInfo` 为 `deepseek-harness-acp` / `0.0.1`（桥自身版本，不是 DSH 版本） | 握手只校验 agent 名称；DSH 版本由运行时镜像与 kernel:check（`dsh --version`）保证 | 1.9 |
| 原地重启保留 `dsh-home`（个人组合另保留 `home`、`agents-home`，规格 040）：其中由 DSH 写入或被攻破的上一个进程写入的内容（如 `$DSH_HOME/AGENTS.md` 全局指令）成为下一个进程的启动输入；全局指令位置是进程策略，不能经行配置关闭 | 安全 patch 仍为最后一层；契约测试断言重启前后工具集与指令不变；kernel-dsh 测试对保留的 `DSH_HOME` 运行 `--dump-config` 断言禁用行仍禁用（R16） | 2.12 |
| 模型端返回 403（模型网关拒绝出域等）时，DSH 只请求一次、不重试，ACP `prompt` 以错误结束、无回复事件；被拒的用户消息留在会话历史中（没有助手回复），同一会话之后每轮都会再次被拒 | server 记为回合失败；用户新建会话或管理员改路由 / 关闭出域；通用契约（尝试 ≤ 5、不正常结束）与 kernel-dsh 测试"模型端 403"（恰好 1 次、以错误结束、无事件、同一会话再被拒）锁定 | 3.4 契约测试 |
| 模型凭据只经环境变量注入；`dsh-home` 跨原地重启保留，契约测试从模型端观察重启前后是同一实例凭据（不读写 DSH_HOME） | `$DSH_HOME/.credentials.yaml` 若被写入会优先于环境变量——kernel-dsh 测试"原地重启换用新凭据"断言模型端看到新凭据（凭据由实例 id 确定，同一凭据的断言发现不了这一点） | 3.4 契约测试 |
| AGENTS.md 链合成一条 user 角色消息，从宽到窄（租户 → 空间 → 最深一级），附引导语"More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions."；超出 `maxBytes` 时**整份丢弃最宽的一级**（先租户），只有最深一级单独超预算时才截断它；会话进行中与 `resume` 时都会重读并告知变化或删除；四级别名路径的引导语与路径标注开销 563 字节 | preset 不再作为第四级，而由 server 合并渲染进成员目录同级目录的一个文件（平台文本收尾、重申空间 / 租户规则）；建会话时链上合计 > `instructionBudgetBytes − PRESET_BUDGET_MARGIN_BYTES`（4,096）即 409；合并文件内容寻址、从不原地改写；说明层优先级仍不可靠（R83、R99） | 规格 036 T001 E1（`experiments/presets-6.2/`）；`packages/kernel-dsh/test/instructions.contract.test.ts` 锁定引导语、顺序与丢弃顺序（方言 `instructionPrecedenceNotice` / `instructionDropOrder`） |
| `perSessionModel` 仍在 `REQUIRED_CAPABILITIES` 中（规格 024 AC1 计划移出） | 规格 036 的 `preset-route-unsupported` 分支今天不可达，只由假内核单测覆盖；移出该能力后生效 | `packages/kernel-port/src/capabilities.ts`；`packages/core/test/presets/capabilities.test.ts` |
| 非生产运行时宿主 `runtime-dsh-np`（规格 038）使用与空间实例完全相同的启动基线（同一镜像、同一 `ALLOWED_*` 白名单、同一 profile 编译），启动计划只有模型网关地址不同 | 不新增 DSH 接触面；契约用例 `REQ-KER-005 非生产 profile 的启动组合与空间实例相同` 与冒烟 `runtimeClassesCheck` 锁定 | 规格 038 T007 |
| pnpm 12.11.2 的 `--config.allowBuilds=<{"名@版本": true}>` 只构建所列的 名@版本，列出名而未许可的有脚本包使命令失败，HOME 配置中的 `allowBuilds` 不生效（规格 041 T001 E2） | 批准构建的方言 `buildArgs` 依赖此行为；**升级 DSH 或其附带的 pnpm 时**都要复核：镜像检查「rebuild 只重建所列的包」与契约 `build.contract.test.ts` | 规格 041 T001 E2 |
| `engines.dsh` 不兼容时 `dsh plugin add` 以退出 1 失败，输出含 `is incompatible with dsh <版本>` | 方言 `engineIncompatible` 的正则；server 只对 `add` 输出末尾（≤ 4 KiB）做模式匹配，不记录、不保存；变化时入库把不兼容误记为 `reference-failed`（可重新检查，失败即拒绝） | 规格 041 T001 E4 |
| DSH profile 的 `pnpm-workspace.yaml` 为 `nodeLinker: hoisted`（平铺布局），`hoist: false` 不起作用 | 批准构建不启用提升设置（R125）；升级时复核布局 | 规格 041 T001 E2 |
| 入库参考准备经沙箱内回环视图库（`127.0.0.1:18082`）安装，`add` 与 `--dump-config` 不执行组合包代码 | 镜像检查的入库金丝雀锁定；升级时复核 | 规格 041 T001 E4 |
| 镜像检查 `apps/runtime-host/image/check.ts` 的准备与构建用例以字面量设定 `DSH_TELEMETRY_DISABLED`、`NARB_DISABLE_NATIVE_CACHE`、`npm_config_update_notifier`（测试工具中方言环境变量的已知副本；生产路径取自方言 `prepEnv`） | 升级时与方言的 `launch` 环境变量和 `prepEnv` 一并复核；不一致时镜像检查与生产行为可能分叉 | 规格 041 内核边界复审 |
| stdio MCP 行中相对的 `command` / `args` / `cwd` 按 DSH 进程的工作目录解析，与包位置、会话 cwd 无关；可移植的 stdio 行须用 `!!js` 的 `createRequire(baseUrl)` | 数据插件的数据 MCP 服务器按数据声明中的启动定义启动，从不求值组合包中的行（ADR-0046） | PX-E9 |
| 装进 profile 的组合包能在运行时解析 `import '@deepseek-ai/dsh-tools'` | 兼容性样例集按此编写；与早期调研 P1 / P2 的结论不同 | PX 兼容样例（`experiments/px-gates/compat.ts`） |
| 失败的 `dsh plugin add` 不恢复 profile 的 `package.json`，留下未选中的依赖；pnpm 对 500 与完整性失败各重试约 140 s | 任一准备命令失败即丢弃 profile 从空重新准备；重试次数在准备沙箱 HOME 的 pnpm 配置中设定 | PX-E4、PX-E11 |
| 个人实例（规格 039，步骤 9.1）：DSH 由沙箱内的转发器 `/opt/guling/forwarder.ts` 以 `GULING_EXEC` 启动（启动器根据类型化参数生成，入口与参数对照与空间实例相同的 `ALLOWED_*`）；`${INSTANCE_ROOT}` 映射为 `/inst`，方言的 `launch` 段与 ADR-0014 基线 patch 不变，patch 文件写入 `/inst/profile`（只读）；模型网关与工具总线经回环转发器 `127.0.0.1:18080` / `18081` 到中继 | 不新增 DSH 接触面；契约用例 `REQ-KER-005 ACP initialize 的 clientCapabilities 为空` 与 `REQ-SES-010 DSH 在回合门控下正常建会话、恢复与关闭`、镜像检查 `pnpm runtime-personal:image:check` 锁定 | 规格 039 T007、T013 |
| 个人宿主的启动器只建、只挂载方言 `launch` 段中的目录名 `home`、`dsh-home`、`agents-home` 与启动目录 `launch`（`PersonalLaunch.dirs` / `stateDirs` / `launchDir`，固定允许清单）；重启时只保留 `stateDirs`（共享实例为 `dsh-home`；个人组合为 `dsh-home`、`home` 与 `agents-home`，方言 `personalStateDirs`） | 升级时复核：方言的 `dirs`、`stateDirs`、`launchDir` 若改名或新增，须同步启动器允许清单（`apps/runtime-host/src/launcher-protocol.ts`）与沙箱根中预建的挂载点，否则个人实例启动被拒（`launch-invalid`）；`pnpm runtime-personal:image:check` 与红队套件会暴露 | 规格 039 内核边界审查 2 |
| DSH 0.2.2 的 MCP 客户端在 `initialize` 之前先发 `server/discover`；个人监听的回合门控不在允许清单中放行它（409），DSH 随即回退到 `initialize`，会话、工具调用、恢复与关闭不受影响 | 升级时复核：若某版本不再回退，须在门控允许清单中显式加入该方法并经安全审查 | 规格 039 T013 |
| `--dump-config` 不求值 `!!js`（配置值与 `disabled:` 条件都原样打印表达式，不执行；rc.1 本机实测，rc.2 未实测、随 kernel:check 复核） | 核对沙箱中不运行组合包代码；红队以金丝雀断言（组合包的 `!!js` 在实例以外即失败） | 规格 040 第四轮实测 |
| `--dump-config` 输出格式：每段以 `# == <组合包>[, patched by …]` 开头，行为 YAML 列表项，`!!js` 以自定义标签出现 | 方言解析器 `parseDumpConfig`（别名上限、1 MiB 上限、无法识别即 `invalid-profile`）；样本 `packages/kernel-dsh/test/fixtures/dump-personal-rc*.txt` | 规格 040 T004 |
| 基础行清单随 DSH 与方言变化 | `pnpm kernel:base-rows <版本>` 重新生成 `base-rows-*.ts`；契约测试断言相等 | 规格 040 |
| 权限请求的工具名取自关联 `tool_call` 的 `title`（DSH 内置工具的 `title` 即工具名） | 方言 `permission.toolName`；卡片显示该名 | 规格 040 T001 E8 |
| 空插件集的基础 profile 由 `--profile acp --dump-config` 在可写空 `DSH_HOME` 上写出（bootstrap） | 方言 `profilePreparation.bootstrapArgs`；为每个条目放空占位则启动失败 | 规格 040 T001 E9 |

## 待同步（注记）

- 2026-11-16（规格 036，步骤 6.2）：#2、#6、#10 三行与"已知行为"中的两行（E1 的指令链行为、`perSessionModel` 仍为必需能力）已于实施时写入；以下原注记保留供追溯：
  - #10：古灵用途增加"preset 会话的 server 合并说明文件（成员目录的同级目录，平台文本收尾；E1 否决了第四级布局）"；方言增加 `instructionPrecedenceNotice` 与 `instructionDropOrder` 的期望值，由 kernel-dsh 契约用例锁定；方言字段增加新能力 `instructionBudgetBytes` 的来源：与安全层 `agent-instructions.maxBytes` 为同一常量；
  - #6：古灵用途增加"打开根会话时按 preset 选择编排模型"（`openSession({ model })`，与执行者共用 `driver.modelOption`）；
  - #2：去掉"preset"（preset 不再产生 patch 层，kernel-dsh 删除预留的 preset 层）；
  - 已知行为表补记 E1 的结论（DSH 0.2.2-rc.1 实测）：各级合成一条消息、从宽到窄，引导语"More specific instructions take precedence over broader ones"；超预算时整份丢弃最宽一级（先租户）；会话进行中与 `resume` 时重读 AGENTS.md 并告知变化或删除；指令开销 563 字节（四级别名路径）。
- 2026-11-17（ADR-0044–0047 接受，开发阶段）：原"待同步"注记列出的新接触面已按实验闸门结论写入正表 #14–#21、#5、#8 与"明确不碰"的加注。与原草稿清单的差别：没有 Creator 预设与 `tool-cordis`（PX-E7 不成立）；外部 profile 为逐项只读挂载（PX-E12 部分成立，能力 `externalProfileDir: 'per-entry'`）；skill 清单不经 ACP 报告，改为准备沙箱中索引（PX-E6 不成立）。
