---
status: approved (autonomous, 2026-11-13)
dsh-version: 0.2.2-rc.1, 0.2.2-rc.2
verified-by: experiments/src/v1-token.ts, v2-models.ts, v2b-executor.ts, v4-baseline.ts, v5-concurrency.ts
---

# DSH 接触面清单

古灵对 DSH 的全部依赖点。每次 DSH 升级必须对照本表检查；新增依赖点必须先登记。表中"方言字段"指 `packages/kernel-dsh/src/dialects/<版本>.ts` 中承载该差异的位置。

## 依赖的接触面

| # | 接触面 | 古灵用途 | 0.2.2-rc.1 实测 | 方言字段 |
|---|---|---|---|---|
| 1 | 启动器 `dsh --profile acp --patch <f>…`；`--dump-config` | 启动实例；契约测试检查最终组合 | 可用；`--patch` 为最后一层 | `launch.args`、`launch.flags` |
| 2 | profile 组合：bundles `dsh-base` + `dsh-acp-app`，patch 条目 `- id: <行> [disabled] [config]` | 下发 provider、安全基线、preset | patch **整体替换**行 config；后续层可重新开启 | `providerLayer`、`securityLayer`、`disabledRows`、`forbiddenPackages` |
| 3 | `llm-pi-ai` 行 `providers.<路由>`：`api: openai-completions`、`baseURL`、`apiKeyEnv`、`models[]` | 所有模型指向古灵模型网关 | 可用 | `providerLayer`、`modelBinding` |
| 4 | `acp` 行 `provider`、`model` | 会话默认模型 | 可用（`agent-default-model` 在 ACP 下不生效） | `modelBinding` |
| 5 | ACP 客户端协议（`@agentclientprotocol/sdk` 1.4.0）：`initialize`、`session/new`（cwd、`mcpServers[{type:'http',name,url,headers}]`）、`session/prompt`、`session/cancel`、`session/close`、`session/list`、`session/resume` | 驱动会话；`session/list` 兼作健康探针（每 10 秒、超时 5 秒，规格 003 AC2） | 全部可用 | `driver.mcpServer`、`driver.stopReasons`、`capabilities.healthCheck` |
| 6 | `session/set_config_option`：配置项 `model`，值为 JSON 字符串 `["<provider>","<model>"]` | 按会话选择模型（orchestrator / executor） | 可用 | `driver.modelOption` |
| 7 | `session/update` 通知（`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、配置变更、上下文用量） | 时间线、审计（未识别的类型以 `kernel.unknown` 保留 update 本体，不含内核会话 id） | 可用 | `normalizeEvent` |
| 8 | `session/request_permission`（仅根 agent，选项 allow_once / reject_once） | 兜底：意外请求一律拒绝 | 空间实例未出现 | `driver.rejectOptionKinds` |
| 9 | MCP 工具命名 `mcp__<serverName>__<tool>` | PEP 审计中把工具名映射回古灵工具 | 可用 | `toolName` |
| 10 | `agent-instructions` 行：`maxBytes`、`projectRootMarkers`、`instructionFileCandidates`、`localInstructionFileCandidates`；首个 pre-step 读入一次 | 三级 AGENTS.md 偏好记忆 | 可用（标记 `.guling-root`） | `securityLayer`（`agent-instructions` 行） |
| 11 | 环境变量：`DSH_HOME`、`DSH_AGENTS_HOME`、`DSH_TELEMETRY_DISABLED`、`NARB_DISABLE_NATIVE_CACHE`（原生插件就地加载，运行时 /tmp 保持 noexec）、`HOME`、模型密钥变量 | 实例隔离 | 可用 | `launch.env`、`launch.dirs` |
| 12 | 进程退出与 stdin EOF 关闭语义 | 实例生命周期 | stdin EOF → 有界关闭 | `launch` |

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
