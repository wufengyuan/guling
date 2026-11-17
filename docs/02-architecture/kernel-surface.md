---
status: approved (autonomous, 2026-11-13)
dsh-version: 0.2.2-rc.1, 0.2.2-rc.2
verified-by: experiments/src/v1-token.ts, v2-models.ts, v2b-executor.ts, v4-baseline.ts, v5-concurrency.ts, v6-resume.ts, packages/kernel-contract/src/suite.ts（规格 013 模型凭据与模型端拒绝；规格 036 "REQ-KER-009 preset 加入运行中的实例且不影响已有会话"）, packages/kernel-dsh/test/instructions.contract.test.ts（规格 036：优先级引导语与从宽到窄的顺序、超预算丢弃最宽一级、启动组合与 preset 无关）, experiments/presets-6.2/（规格 036 T001 E1–E5）
---

# DSH 接触面清单

古灵对 DSH 的全部依赖点。每次 DSH 升级必须对照本表检查；新增依赖点必须先登记。表中"方言字段"指 `packages/kernel-dsh/src/dialects/<版本>.ts` 中承载该差异的位置。

## 依赖的接触面

| # | 接触面 | 古灵用途 | 0.2.2-rc.1 实测 | 方言字段 |
|---|---|---|---|---|
| 1 | 启动器 `dsh --profile acp --patch <f>…`；`--dump-config` | 启动实例；契约测试检查最终组合（含 R16：在原地重启保留的 `DSH_HOME` 上检查） | 可用；`--patch` 为最后一层 | `launch.args`、`launch.flags` |
| 2 | profile 组合：bundles `dsh-base` + `dsh-acp-app`，patch 条目 `- id: <行> [disabled] [config]` | 下发 provider、安全基线（preset 不产生 patch，规格 036） | patch **整体替换**行 config；后续层可重新开启 | `providerLayer`、`securityLayer`、`disabledRows`、`forbiddenPackages` |
| 3 | `llm-pi-ai` 行 `providers.<路由>`：`api: openai-completions`、`baseURL`、`apiKeyEnv`、`models[]`；DSH 以 `Authorization: Bearer <apiKeyEnv 的值>` 调用；profile 的模型 id 原样作为请求的 `model`（即模型网关的路由键：目录虚拟名或 `guling-default`，规格 013） | 所有模型指向古灵模型网关 | 可用 | `providerLayer`、`modelBinding` |
| 4 | `acp` 行 `provider`、`model` | 会话默认模型 | 可用（`agent-default-model` 在 ACP 下不生效） | `modelBinding` |
| 5 | ACP 客户端协议（`@agentclientprotocol/sdk` 1.4.0）：`initialize`、`session/new`（cwd、`mcpServers[{type:'http',name,url,headers}]`）、`session/prompt`、`session/cancel`、`session/close`、`session/list`、`session/resume` | 驱动会话；`session/list` 兼作健康探针（每 10 秒、超时 5 秒，规格 003 AC2） | 全部可用 | `driver.mcpServer`、`driver.stopReasons`、`capabilities.healthCheck` |
| 6 | `session/set_config_option`：配置项 `model`，值为 JSON 字符串 `["<provider>","<model>"]` | 按会话选择模型（orchestrator / executor）；打开根会话时按 preset 选择编排模型（`openSession({ model })`，规格 036） | 可用 | `driver.modelOption` |
| 7 | `session/update` 通知（`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、配置变更、上下文用量） | 时间线、审计（未识别的类型以 `kernel.unknown` 保留 update 本体，不含内核会话 id） | 可用 | `normalizeEvent` |
| 8 | `session/request_permission`（仅根 agent，选项 allow_once / reject_once） | 兜底：意外请求一律拒绝 | 空间实例未出现 | `driver.rejectOptionKinds` |
| 9 | MCP 工具命名 `mcp__<serverName>__<tool>` | PEP 审计中把工具名映射回古灵工具 | 可用 | `toolName` |
| 10 | `agent-instructions` 行：`maxBytes`、`projectRootMarkers`、`instructionFileCandidates`、`localInstructionFileCandidates`；首个 pre-step 读入一次 | 三级 AGENTS.md 偏好记忆；preset 会话的 server 合并说明文件（成员目录的同级目录 `<member>~p<h>`，平台文本收尾；规格 036） | 可用（标记 `.guling-root`）；各级合成一条消息、从宽到窄，引导语声明更具体的优先；超预算整份丢弃最宽一级；会话中与 `resume` 时重读并告知变化（规格 036 E1） | `securityLayer`（`agent-instructions` 行）；`capabilities.instructionBudgetBytes`（与 `maxBytes` 同一常量）；`instructionPrecedenceNotice`、`instructionDropOrder`（契约用例 `instructions.contract.test.ts` 锁定） |
| 11 | 环境变量：`DSH_HOME`、`DSH_AGENTS_HOME`、`DSH_TELEMETRY_DISABLED`、`NARB_DISABLE_NATIVE_CACHE`（原生插件就地加载，运行时 /tmp 保持 noexec）、`HOME`、模型密钥变量（步骤 3.4 起为实例绑定凭据，由 server 按实例铸造、经启动计划 `instanceSecrets` 注入，ADR-0020） | 实例隔离 | 可用 | `launch.env`、`launch.dirs`、`launch.secretEnv` |
| 12 | 进程退出与 stdin EOF 关闭语义 | 实例生命周期 | stdin EOF → 有界关闭 | `launch` |
| 13 | ACP `session/resume`（会话状态由 DSH 存于 `DSH_HOME`）；原地重启只保留 `dsh-home`，`HOME` 与 `DSH_AGENTS_HOME` 重建为空（实验 V6，ADR-0017） | 实例崩溃后原地恢复会话（规格 009） | 可用：保留 `dsh-home` 时恢复成功、历史延续、恢复时传入的 MCP 请求头生效；全新目录或未知会话 id 报错（rc.1 实测；rc.2 经 `kernel:check` 2026-11-14 契约测试通过） | `launch.stateDirs`、`driver.resumeSession`；契约测试"原地重启后恢复会话"与"20 个会话恢复率" |

## 安全基线禁用的行（ADR-0014）

`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`、`tool-workflow`、`workflow-ptc`、`ptc-runtime`、`tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http`、`tool-skill`、`skill-filesystem`、`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`、`tool-goal`、`llm-deepseek`、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek`、`tool-plugin-manager`。

不能禁用（会导致启动失败）：`agent`、`session`、`session-persistence-jsonl`、`llm`、`tools`、`system-prompt`、`session-projection`、`acp-app-startup`、`tool-executor-native`、`agent-loop`、`acp`。

模型可见工具白名单（方言 `toolAllowlist`）：`mcp__guling__*`、`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、`todo_write`、`get_goal`、`create_goal`、`update_goal`。DSH 新版本新增的工具行若出现在模型可见工具中，契约测试失败，必须在方言中明确处理。

## 明确不碰

DSH 自带 Web 界面与实例 token、SDK 驱动、DSH 进程内子 agent、内置定时（`dsh-schedule`，ACP 组合中不存在）、跨会话引用（`dsh-session-reference`，ACP 组合中不存在）、本地执行与文件工具、DSH 插件 API（不再需要上下文插件，见 ADR-0010）、DSH_HOME 内文件的直接读写、会话文件格式。

## 已知行为（升级时复核）

| 行为 | 影响 | 来源 |
|---|---|---|
| DSH 会把 `<system-reminder>` 等上下文作为额外 user 消息追加在用户提示之后 | 模型网关、注入检测按"整回合"处理 | V1 |
| DSH 进程内子 agent 不继承会话挂载的 MCP | 执行者由古灵托管（ADR-0012） | V2 |
| macOS 上本地写工具可写出工作区且不请求审批 | 本地文件工具必须禁用 | V4 |
| 未配置标记时 AGENTS.md 向上读到含 `.git` 的目录 | 必须配置 `projectRootMarkers` | V4 |
| 启动目录 `.env`、`$DSH_HOME/.credentials.yaml` 会被读取 | 空启动目录；只用环境变量注入凭据 | 包文档 |
| npm 页面 README 与安装版本不一致 | 一律以安装版本与实测为准 | V1 |
| 0.2.2-rc.2 新增 `agent-team`、`tool-agent-team`（团队模式任务板，依赖子 agent） | 方言 `dsh-0.2.2-rc.2` 禁用 | 1.10 |
| DSH 原生插件加载器（传递依赖 `node-addon-native-custom-loader`，非 DSH 文档接口）先把 `.node` 复制到 `os.tmpdir()` 再 dlopen；`NARB_DISABLE_NATIVE_CACHE=1` 改为从包目录就地加载 | 运行时容器 `/tmp` 为 noexec 时实例启动即退出；方言设置该变量。升级时开关可能悄悄失效：kernel:check 与冒烟（`server + DSH` 检查）必须在 noexec `/tmp` 的运行时镜像中真实启动 DSH 复核 | 2.5 冒烟 |
| ACP `initialize` 的 `agentInfo` 为 `deepseek-harness-acp` / `0.0.1`（桥自身版本，不是 DSH 版本） | 握手只校验 agent 名称；DSH 版本由运行时镜像与 kernel:check（`dsh --version`）保证 | 1.9 |
| 原地重启保留 `dsh-home`：其中由 DSH 写入或被攻破的上一个进程写入的内容（如 `$DSH_HOME/AGENTS.md` 全局指令）成为下一个进程的启动输入；全局指令位置是进程策略，不能经行配置关闭 | 安全 patch 仍为最后一层；契约测试断言重启前后工具集与指令不变；kernel-dsh 测试对保留的 `DSH_HOME` 运行 `--dump-config` 断言禁用行仍禁用（R16） | 2.12 |
| 模型端返回 403（模型网关拒绝出域等）时，DSH 只请求一次、不重试，ACP `prompt` 以错误结束、无回复事件；被拒的用户消息留在会话历史中（没有助手回复），同一会话之后每轮都会再次被拒 | server 记为回合失败；用户新建会话或管理员改路由 / 关闭出域；通用契约（尝试 ≤ 5、不正常结束）与 kernel-dsh 测试"模型端 403"（恰好 1 次、以错误结束、无事件、同一会话再被拒）锁定 | 3.4 契约测试 |
| 模型凭据只经环境变量注入；`dsh-home` 跨原地重启保留，契约测试从模型端观察重启前后是同一实例凭据（不读写 DSH_HOME） | `$DSH_HOME/.credentials.yaml` 若被写入会优先于环境变量——kernel-dsh 测试"原地重启换用新凭据"断言模型端看到新凭据（凭据由实例 id 确定，同一凭据的断言发现不了这一点） | 3.4 契约测试 |
| AGENTS.md 链合成一条 user 角色消息，从宽到窄（租户 → 空间 → 最深一级），附引导语"More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions."；超出 `maxBytes` 时**整份丢弃最宽的一级**（先租户），只有最深一级单独超预算时才截断它；会话进行中与 `resume` 时都会重读并告知变化或删除；四级别名路径的引导语与路径标注开销 563 字节 | preset 不再作为第四级，而由 server 合并渲染进成员目录同级目录的一个文件（平台文本收尾、重申空间 / 租户规则）；建会话时链上合计 > `instructionBudgetBytes − PRESET_BUDGET_MARGIN_BYTES`（4,096）即 409；合并文件内容寻址、从不原地改写；说明层优先级仍不可靠（R83、R99） | 规格 036 T001 E1（`experiments/presets-6.2/`）；`packages/kernel-dsh/test/instructions.contract.test.ts` 锁定引导语、顺序与丢弃顺序（方言 `instructionPrecedenceNotice` / `instructionDropOrder`） |
| `perSessionModel` 仍在 `REQUIRED_CAPABILITIES` 中（规格 024 AC1 计划移出） | 规格 036 的 `preset-route-unsupported` 分支今天不可达，只由假内核单测覆盖；移出该能力后生效 | `packages/kernel-port/src/capabilities.ts`；`packages/core/test/presets/capabilities.test.ts` |
| 非生产运行时宿主 `runtime-dsh-np`（规格 038）使用与空间实例完全相同的启动基线（同一镜像、同一 `ALLOWED_*` 白名单、同一 profile 编译），启动计划只有模型网关地址不同 | 不新增 DSH 接触面；契约用例 `REQ-KER-005 非生产 profile 的启动组合与空间实例相同` 与冒烟 `runtimeClassesCheck` 锁定 | 规格 038 T007 |

## 待同步（注记）

- 2026-11-16（规格 036，步骤 6.2）：#2、#6、#10 三行与"已知行为"中的两行（E1 的指令链行为、`perSessionModel` 仍为必需能力）已于实施时写入；以下原注记保留供追溯：
  - #10：古灵用途增加"preset 会话的 server 合并说明文件（成员目录的同级目录，平台文本收尾；E1 否决了第四级布局）"；方言增加 `instructionPrecedenceNotice` 与 `instructionDropOrder` 的期望值，由 kernel-dsh 契约用例锁定；方言字段增加新能力 `instructionBudgetBytes` 的来源：与安全层 `agent-instructions.maxBytes` 为同一常量；
  - #6：古灵用途增加"打开根会话时按 preset 选择编排模型"（`openSession({ model })`，与执行者共用 `driver.modelOption`）；
  - #2：去掉"preset"（preset 不再产生 patch 层，kernel-dsh 删除预留的 preset 层）；
  - 已知行为表补记 E1 的结论（DSH 0.2.2-rc.1 实测）：各级合成一条消息、从宽到窄，引导语"More specific instructions take precedence over broader ones"；超预算时整份丢弃最宽一级（先租户）；会话进行中与 `resume` 时重读 AGENTS.md 并告知变化或删除；指令开销 563 字节（四级别名路径）。
- 2026-11-17（ADR-0044–0047，均为 proposed，接受时写入正表）：新方向"多用户 DSH + 完整插件兼容"将新增以下接触面，接受前由实验闸门 PX-E1–PX-E15 实测：
  - `dsh plugin --profile acp add|remove <来源>`（只对单实例的 profile 目录或 `DSH_HOME`、在准备沙箱中、来源只来自内部包源视图）与在无网络准备沙箱中以 `dsh --dump-config` 比较完整行清单（一致性检查，不是安全检查）（ADR-0045）；
  - 若 PX-E12 成立：DSH 从 `DSH_HOME` 之外读取 profile 的方式（只读挂载）；
  - 个人实例与创作实例的能力集：重新开启本地执行与文件工具（`tool-bash`、`tool-pwsh`、`tool-jobs`、`tool-fs`、`tool-fs-search`、`tool-working-directory`）、工作流（`tool-workflow`、`workflow-ptc`、`ptc-runtime`）、skill（`skill-filesystem`、`tool-skill`）、DSH 进程内子 agent（`tool-subagent`、`tool-subagent-fork`、`tool-subagent-control`，以及 rc.2 的 `agent-team`、`tool-agent-team`）与 `tool-goal`；创作实例另加 `tool-plugin-manager`、`tool-cordis` 与 Creator 预设；方言字段 `personalLayer`（ADR-0045）；
  - ACP `session/request_permission` 的内容（工具名与参数）由古灵解析并按 DSH 缺省转交成员（ADR-0045，在个人实例中推翻 #8 的"一律拒绝"）；`initialize` 的 `clientCapabilities` 保持为空；
  - 按行 id 停用组合包插入的行，并以同名的会话级 HTTP MCP 挂载数据网关（ADR-0046，扩展 #5）；进程内子 agent 不继承会话 MCP（V2）在个人实例中成为用户可见的差异；
  - skill 清单的获取方式（若经 ACP 报告，PX-E6）；
  - DSH 在 gVisor 长驻沙箱中运行、模型与 MCP 的 URL 指向沙箱回环（ADR-0044，扩展 #3、#11）。
  - "明确不碰"中的"DSH 进程内子 agent""本地执行与文件工具""DSH 插件 API""DSH_HOME 内文件的直接读写"四项将按 ADR-0045 改为"只在共享实例中不碰"；古灵代码仍不读写 `DSH_HOME` 内任何文件，唯一例外是运行时宿主在准备沙箱中调用上述文档化命令行，由 DSH 自己写入。
