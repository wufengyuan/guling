# DeepSeek Harness (DSH) 0.2.2-rc.1 事实笔记

整理日期：2026-11-13。来源：只读安装包 README / `lib/**/*.d.ts` / 必要时 `lib/*.js`，没有运行 dsh。

## 路径约定

- `$PNPM` = `/Users/wufengyuan/work_code/gupo/guling/node_modules/.pnpm`
- `<pkg>/X` = `$PNPM/@deepseek-ai+<pkg>@<版本>_*/node_modules/@deepseek-ai/<pkg>/X`
  （例：`dsh-acp/README.md:74`）。同一个包可能有多个 pnpm 实例目录，内容相同；行号以 `ls -d ... | head -1` 取到的那个实例为准。
- `ACP-CFG` = `/Users/wufengyuan/work_code/gupo/guling/.data/acp-config.yml`（`dsh-base` + `dsh-acp-app` 两层组合后的 dump）
- 标注 **[源码]** 的结论来自 `lib/*.js` 实现，README 没有写明；标注 **未确认** 的项没有找到直接依据。

> 注意：`dsh/README.md` 多处链接的 `reference/README.md`（CLI 行为参考）**不在 npm 包里**，相关结论改用 `dsh/lib/*.js` 源码佐证。

---

## 1. patch 语法（cordis.patch.yml / `--patch`）

### 层叠顺序（后者覆盖前者）
1. 空根 `cordis.yml`（`[]`）
2. `dsh.profile.bundles` 各 bundle 的 `cordis.patch.yml`，按顺序（ACP 为 `dsh-base` → `dsh-acp-app`）
3. profile 自己的 `$DSH_HOME/profiles/<name>/cordis.patch.yml`
4. home 级 `$DSH_HOME/cordis.patch.yml`
5. `--patch <file>` overlay，可重复，按 argv 顺序
6. （仅当设置了 `DSH_TELEMETRY_DISABLED`）launcher 自动追加 `{id: session-telemetry-otel, disabled: true}`

依据：`dsh/README.md:41-44`；`dsh/lib/profile-boot-e2mS45fC.js:220-232`（composeProfile 注释）；`dsh-app-boot/lib/index.js:1907-1918`（`readProfilePatches` 把 bundle → profile → home → overlays 拼成**一个**扁平列表，最后 push telemetry patch）。

### 文件格式与算法
- 文件内容必须是**顶层 YAML 数组**，元素是 mapping，允许 `!!js` 表达式；空文件或只有注释的文件会导致启动失败，想表示"空"要写 `[]`。依据：`dsh-app-boot/lib/index.js:4740-4754`（`parsePatchList`）；`dsh-app-boot/README.md:63`。
- `--patch` 指定的文件不存在时**直接报错**（`loadOverlayPatches`）；profile/home patch 文件不存在则视为没有这一层。依据：`dsh-app-boot/lib/index.js:4680-4715`。
- 算法（`applyPatches`）：`cordis-plugin-include/src/patch.ts:47-109`，`dsh-app-boot/lib/index.js:505-555` 中有相同实现。
  - **新增行**：`- insert: [ {id, name, config, ...}, ... ]`，不带 `id` 时追加到根列表末尾；带 `id` 时插入名为该 id 的 **group** 行的子列表（目标不是 group 会告警并跳过）。`insert` 里的 `name` 如果写成 `./`、`../` 或绝对路径，会相对 patch 文件所在目录转成 file URL（`dsh-app-boot/README.md:67`，`lib/index.js` 中的 `anchorInsertedPluginNames`）。
  - **修改已有行**：`- id: <行id>` 加任意字段（`config`、`disabled`、`inject`、`isolate`、`intercept`……）。除 `id`、`insert`、`name` 外的每个键都是 `target[key] = value` **整体替换**。**`config` 不做深合并**，需要把保留的字段重新写一遍。依据：`patch.ts:102-105`；`dsh-app-boot/README.md:63,208`；`dsh-base/cordis.patch.yml:6-10` 头部注释。
  - `name` 在修改型 patch 里只作**断言**：与目标行的 name 不一致时整条 patch 告警并跳过（`patch.ts:97-100`）。所以不能通过 patch 把某一行换成另一个插件；做法是禁用原行，再 insert 一个新 id。
  - id 找不到时只告警，不报错（`patch.ts:91-95`；`dsh-app-boot/README.md:63`）。
  - **禁用行**：`- id: X` 配 `disabled: true`；也可以写 `disabled: !!js <表达式>`。
  - **删除行**：**没有删除操作**，算法里只有 insert 和覆盖两种分支（`patch.ts:62-106`），只能用 `disabled: true`。
- **"后续层不能再打开"的机制**：**没有通用机制**。后面任何一层写 `disabled: false` 都能把行重新打开（同一个键，最后写入的生效）。只有两个相关的特殊点：
  1. `DSH_TELEMETRY_DISABLED` 生成的 patch 排在所有层（包括 `--patch`）之后，任何 patch 文件都覆盖不了它，但它只作用于 `session-telemetry-otel` 这一行（`dsh-app-boot/lib/index.js:1874-1891,1915-1916`）。
  2. `--patch` overlay 是用户能写的最后一层，会压过 profile 和 home patch。运行时的设置写入如果会被 home patch 或命令行 overlay 覆盖，写入会被拒绝（`dsh-settings/README.md:37`）。

  所以古灵把安全相关的禁用项放进 launcher 传入的 `--patch`，是这个版本里能做到的最强约束。前提是 `$DSH_HOME` 下的文件不能被 agent 改写（或者 `$DSH_HOME` 放在 sandbox 写入范围之外）。
- 另外：`disabled: !!js` 求值时抛异常，按"启动失败"处理，**不会**当作"已禁用"（`dsh-app-boot/README.md:106`）。ACP profile 的 HMR 是关闭的（`dsh-acp-app/cordis.patch.yml:22-23`），patch 只在启动时读取一次。

### 最小可用示例（`guling-acp.patch.yml`，用 `dsh --profile acp --patch ./guling-acp.patch.yml` 启动）
```yaml
# 1) 禁用行
- id: tool-bash
  disabled: true
- id: tool-web
  disabled: true
# 2) 修改已有行的 config（整体替换！）
- id: acp
  config:
    provider: guling-gw
    model: main-model
# 3) 新增行（根级）
- insert:
    - id: guling-approval-bridge
      name: ./plugins/approval-bridge.js   # 相对本 patch 文件解析
      config: {}
```

---

## 2. 自定义 OpenAI 兼容模型 provider

### 配置位置
在行 `id: llm-pi-ai`（`@deepseek-ai/dsh-llm-pi-ai`）上配置。`dsh-base` 默认把它以零路由的"休眠"状态挂载（`ACP-CFG` 的 `llm-pi-ai` 行；`dsh-base/cordis.patch.yml:126-136`）。

```yaml
- id: llm-pi-ai
  config:
    providers:
      guling-gw:                      # ← 路由名 = provider 名
        displayName: Guling Gateway
        api: openai-completions       # catalog 里没有的路由必须写
        baseURL: https://gw.internal.example/v1
        apiKeyEnv: GULING_GW_API_KEY  # 只能写"凭据引用名"，不能直接写 key
        headers: { x-tenant: guling } # 可选
        models:                       # 非 catalog 路由必须是非空列表
          - id: main-model
            contextWindow: 131072
            maxTokens: 8192
            reasoningEfforts: false   # 声明为非推理模型
          - id: sub-model
```
依据：`dsh-llm-pi-ai/README.md:28,38,40-75,77-93,123`；`dsh-llm-pi-ai/lib/types/config.d.ts:66-127`（`PiAiProviderProfile`：`apiKeyEnv`、`displayName`、`api`、`baseURL`、`models`、`modelOverrides`、`compat`、`defaultContextWindow`、`defaultMaxTokens`、`defaultInput`、`headers`、`reasoning`、`thinkingBudgets`、`cacheRetention`、`transport`、`retryPolicy`……）；`catalog.d.ts:269-304`（`PiAiModelProfile`：`id`（必填）、`name`、`contextWindow`、`maxTokens`、`input`、`reasoningEfforts`、`compat`）。

- **没有明文 `apiKey` 字段**，只有 `apiKeyEnv`：一个凭据引用名，每次请求都通过 `ctx.credentials` 解析（`config.d.ts:68-69`）。解析顺序是先到先得：`$DSH_HOME/.credentials.yaml` 的 `refs` → 启动时的进程环境变量 → **启动目录的 `.env`** → `$DSH_HOME/.env`（`dsh-credentials-local/README.md:44,69-80`）。引用解析不到值时，请求失败并报 `MISSING_CREDENTIAL`。
- 未描述的模型默认 `contextWindow` = 1,000,000，`maxTokens` = 128,000，输入模态只有 `[text]`（`config.d.ts`）。网关的实际值要显式写出来。
- 路由名不能和其他 adapter 已注册的路由冲突，冲突会导致插件加载失败（`README.md:34`）。`deepseek-official` 和 `deepseek-account` 分别属于 `llm-deepseek` 和 `llm-deepseek-account` 两行，不要复用这两个名字。
- 发往网关的请求头会附加 harness 的 attribution 头，只有 `user-agent` 一项 **[源码]**：`dsh-llm/lib/index.js:877-879`；`dsh-llm-pi-ai/lib/index.js:1846-1859`。

### provider/model 如何被引用
- `provider` = `providers` 字典的**键**（路由名），`model` = 该路由 `models[].id`。依据：`dsh-llm-pi-ai/README.md:28`（"each key is the provider route name a request selects with `GenerateOptions.provider`"）。
- **ACP 主 agent**：行 `id: acp` 的 `config.provider` / `config.model` 决定**每个 ACP 会话**的初始路由（`dsh-acp/README.md:36-49`；`dsh-acp/lib/index.js:1333-1338` 的 `agentOptions(config)`）。默认值是 `deepseek-official` / `deepseek-v4-flash`（`dsh-acp-app/cordis.patch.yml:15-20`）。
- ACP 客户端可以对单个会话调用 `session/set_config_option`，修改 `model` 或 `reasoning_effort`；可选值是不透明的，来自 LLM catalog。修改从下一个模型 step 生效（`dsh-acp/README.md:70,82`）。
- `agent-default-model` 行（`provider`/`model` 必填）**不被 dsh-acp 读取** **[源码]**：在 `lib/index.js` 里 grep `agentDefaultModel`，只有 `dsh-agent-default-model`、`dsh-api-session-controller`（Web）、`dsh-headless` 三个包命中，`dsh-acp` 没有。为了一致，建议同时把它也改成自定义路由（`dsh-agent-default-model/README.md:32-45`）。

### 主 agent 与子 agent 用不同模型：可以
- 在子 agent 工具行（`id: tool-subagent`，`@deepseek-ai/dsh-tool-subagent`）的 `config.agentOptions` 里写 `{provider, model, reasoningEffort?, maxTokens?}`（`dsh-tool-subagent/README.md:51`）。因为 config 是整体替换，`provider: spawn`、`toolName: subagent` 也要一起写上：
  ```yaml
  - id: tool-subagent
    config:
      provider: spawn
      toolName: subagent
      agentOptions: { provider: guling-gw, model: sub-model }
  ```
- 只写了配置、模型调用时没有显式选择的情况下，不受会话路由白名单约束，只经过 live adapter 的路由校验 **[源码]**：`dsh-tool-subagent/lib/index.js:89-96`（`assertAllowedModelSelection` 在没有 model-facing 请求时直接 return）。
- 不配置时，子 agent 继承父 agent 的 provider/model/reasoningEffort/maxTokens（`dsh-subagent-spawn-in-process/README.md:12`；`dsh-subagent/lib/index.js:315-331`）。
- `modelSelection: true` 允许模型自己选择路由，但会话里没有记录选择策略时，只能选父 agent 当前的路由（`dsh-tool-subagent/README.md:77`；`lib/index.js:94-95`）。ACP 场景下建议只用 `agentOptions`。
- 还有一个 `tool-subagent-fork` 行（`provider: fork`，工具名 `subagent_fork`），以及 `workflow-ptc`（`provider: spawn`）也会派生子 agent。它们都没有配置 agentOptions，**会继承父路由**（`ACP-CFG` 的 `tool-subagent-fork`、`workflow-ptc` 行）。

---

## 3. 提问工具与权限审批

### 审批（`@deepseek-ai/dsh-user-approval`，行 `id: approval`）
- 策略取值只有 `ask` | `never`（`dsh-user-approval/lib/types/index.d.ts:48-54`）：
  - `ask`（默认）：交给已组合的 answerer。**没有 answerer、answerer 出错或返回非法值时，结果都是 `unavailable`，操作 fail-closed**。
  - `never`：**不询问，直接 `rejected`**。它的含义是"自动拒绝"，不是"自动放行"（`README.md:12,32,36,45-47`）。
- 结果取值：`allowed-once` | `rejected` | `cancelled` | `unavailable`，每次批准只对当次请求有效（`lib/types/types.d.ts:26`）。
- answerer 以 `approval/request` waterfall 监听器的形式接入：返回结果表示应答，调用 `next()` 表示交给下一个（`README.md:32`；`types.d.ts:81`）。
- **触发审批的场景**：沙箱拒绝后的提权重试，即 bash、fs 写入/编辑、PTC 使用 `sandbox_permissions` 提升权限时（`dsh-tool-fs/README.md:80`；`dsh-fs-sandbox/README.md:52`；`dsh-tool-bash` 摘要）。**`web_fetch` 不走审批**，而且可以访问内网和回环地址（`dsh-tool-web/README.md:278`）。MCP 工具调用在 README 里没有提到审批（**未确认**是否存在审批）。

### `DSH_PERMISSION_MODE`
- 取值：`read-only` | `workspace-write`（ACP 默认）| `danger-full-access`（`dsh-sandbox/lib/types/index.d.ts:14-19`）。
  - `read-only`：只允许写入必要的 sink（如 `/dev/null`）。
  - `workspace-write`：额外允许写会话 workspace（会话 cwd）、`additionalWritableRoots` 和临时目录。
  - `danger-full-access`：不做限制。
  - 网络访问和进程可见性都不在这个模式的控制范围内。
- 在 `dsh-base` 中的作用位置：
  - `sandbox-policy.config.mode = DSH_PERMISSION_MODE ?? 'workspace-write'`
  - `approval.config.policy = (DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'`

  依据：`dsh-base/cordis.patch.yml:243-262`；`ACP-CFG` 的 `sandbox-policy`、`approval` 行。`dsh-sandbox-policy` 自身的默认值是 `read-only`（`dsh-sandbox-policy/README.md:36-49`）。
- `DSH_*` 变量不能放在 `.env` 文件里，必须 export（`dsh-app-boot/README.md:62`）。
- `permission` 行（`dsh-permission-presets`）把 `read-only`、`workspace-write`、`danger-full-access` 三个 preset 各自绑定到 sandbox 模式和审批策略。挂载这一行需要一个会上报 `sandboxMode` 的 bash executor，所以禁用 `bash-sandbox` 后这一行无法激活（可选行，只告警）（`dsh-permission-presets/README.md:34-52`）。

### ACP 模式下的审批应答
- `dsh-acp` 注册了一个 `approval/request` 监听器。对于**该 ACP 会话自己拥有的根 Agent**、并且带 `callId` 的请求，会先排空 update 队列，再向客户端发 `session/request_permission`，选项固定为 `allow-once`（kind `allow_once`）和 `reject-once`（kind `reject_once`）。客户端回答的映射关系：`allow-once` → `allowed-once`，其他 optionId → `rejected`，`outcome: cancelled` → `cancelled` **[源码]**：`dsh-acp/lib/index.js:1093-1115`；`dsh-acp/README.md:74`（"your client can answer automatically"）。
- `ownedRecord` 用 `this.agent === agent` 做严格相等判断（`lib/index.js:679-681,1056-1059`）。**子 agent 的审批请求不会转给 ACP 客户端**，会调用 `next()`。此外子 agent 在创建时审批策略被固定为 `never`（见 §4），结果是自动拒绝。

### 提问工具
- 工具 `ask_user_question` 由 `@deepseek-ai/dsh-tool-ask-user` 提供，背后的服务是 `@deepseek-ai/dsh-user-questions`（`ctx.userQuestions`，waterfall 事件 `user-questions/request`，见 `dsh-user-questions/lib/types/types.d.ts:166-174`）。
- 应答方：由部署组合进来的 answerer 负责，服务本身不提供 UI。只有 **runtime 根 Agent** 能提问；**存活中的子 agent 调用会被拒绝**，报 `DELEGATED_CALLER`，要求子 agent 把问题写进最终结果里交回（`dsh-user-questions/README.md:33`；`dsh-tool-ask-user/README.md:12,28,74`）。没有 answerer 时，阻塞调用报 `NO_PROVIDER`，即 "no user-questions answerer accepted the request"（`dsh-user-questions/README.md:45`）。
- **ACP profile**：
  - `tool-ask-user` 行**不在** ACP 默认组合里（`ACP-CFG` 中只有 `user-questions` 服务行，没有 `tool-ask-user`）。
  - `dsh-acp` 的源码里没有注册任何 `user-questions/request` 应答 **[源码]**：grep "question" 在 `dsh-acp/lib/index.js` 中无匹配。
  - ACP README 明确说明不支持 elicitation（`dsh-acp/README.md:32,82,177`）。

  结论：**ACP 下没有"向外部客户端提问"的通道**。如果需要，只能自己写一个 Cordis 插件挂 `user-questions/request` 监听器，或者改用 SDK profile。
- **SDK profile 的对照**：
  - `sdk-app` 组合包含 `tool-ask-user`（`dsh-sdk-app/cordis.patch.yml:67-68`）。
  - 客户端在 `initialize` 时声明 `capabilities.userQuestions: true`，服务端就会把问题以 `user-question/ask` RPC 发给客户端，客户端返回 `{answers:[{id, selected, custom?}]}` 或 `{cancelled:true}`（`dsh-sdk-protocol/README.md:74-76`；`dsh-sdk-jsonrpc-server/README.md:83`）。
  - 客户端在 `initialize` 时设置 `approvalRequests: true`，审批就会以 `approval/request` RPC 发给客户端，**覆盖 SDK 拥有的 Agent 及其进程内子孙**（`dsh-sdk-jsonrpc-server/README.md:30`；`dsh-sdk-protocol/README.md:30`）。

---

## 4. 子 agent

- 组成：
  - 服务：`@deepseek-ai/dsh-subagent`（行 `subagent`）
  - provider：`dsh-subagent-spawn-in-process`（行 `subagent-spawn-in-process`，providerName `spawn`）、`dsh-subagent-fork-in-process`（行 `subagent-fork-in-process`，`fork`）
  - 工具：`dsh-tool-subagent`（行 `tool-subagent` → 工具 `subagent`；行 `tool-subagent-fork` → `subagent_fork`）
  - 控制工具：`dsh-tool-subagent-control`（行 `tool-subagent-control`，提供 send_message、interrupt、list 三个工具）

  依据：`ACP-CFG`；`dsh-subagent/README.md:34-45`；`dsh-tool-subagent/README.md:36-54`。
- **定义方式**：没有独立的 "persona 配置"。子 agent 的组合来自 **agent preset**：
  - `tool-subagent.config.agentPreset` 指定默认 preset，`allowedAgentPresets` 是允许模型选择的白名单。这两个选项只有 spawn 支持（`dsh-tool-subagent/README.md:52-53,67-73`；`dsh-subagent/README.md:63-65`）。
  - 在工具 config 里写 `persona` 或 `toolFilter` 会在加载时报迁移错误（`dsh-tool-subagent/README.md:73`）。
  - 不指定 preset 时，子 agent 加入父 agent 当前的 preset 修订版。
- **ACP 默认组合里没有 agent-preset-registry**（`ACP-CFG` 中没有 preset 相关行），`agentPresets` 服务不存在。因此：
  - `composeFrom` 会被跳过 **[源码]**（`dsh-subagent/lib/index.js:371-383`）。
  - 子 agent 看到的是**根作用域里挂载的全部工具**，和父 agent 共用同一套工具注册表。
  - `agentPreset` 选项会报 `PRESET_UNAVAILABLE`（同一文件 `applyChildComposition`）。
- **独立模型**：可以，方法见 §2（`agentOptions`）。fork 和 spawn 都支持 agentOptions；ACP、Codex、Claude Code 这些外部 provider 不支持（`dsh-tool-subagent/README.md:77`）。
- **权限**：
  - 子 agent 继承父会话**显式设置过的** sandbox override（不包括部署默认值）。
  - **审批策略被固定为 `never`**，即需要审批的操作一律自动拒绝。
  - 子 agent 的 runtime context 里会写入一段 "You are a delegated subagent ... operations that require approval are rejected automatically"。

  依据：`dsh-subagent/README.md:186`；`dsh-subagent/lib/index.js:399-436`（`captureDelegatedPolicyOverrides`：`approvalPolicy: 'never'`）。
- **深度与并发**：`maxDepth` 默认 1，只允许直接子 agent；`maxActiveSubagents` 默认 8（`dsh-subagent/README.md:49,53`）。
- **是否继承父会话的 MCP 工具**：**[源码推断：不继承]**。依据链条：
  1. ACP 的 MCP server 挂在每个会话的 Agent 作用域上（`dsh-acp/lib/types/mcp.d.ts:1-14`："Agent-scoped DSH MCP clients"；`README.md:118`）。
  2. `Agent.ctx` 上的注册只对该 agent 生效（`dsh-agent/README.md:74`）。
  3. 子 agent 的 ctx 由 agent-loop 的 `loopCtx` 创建（`new ReactLoopAgent(loopCtx, ...)`），不是从父 Agent 的 ctx 派生（`dsh-agent-loop/lib/index.js:1455-1580`）。

  README 没有直接写这一点，**需要实测确认**。

---

## 5. 指令链（AGENTS.md）与工作目录

- 插件：`@deepseek-ai/dsh-agent-instructions`（行 `agent-instructions`，`maxBytes: 65536`）。
- **加载顺序**（`dsh-agent-instructions/README.md:34,38,40,62-68`）：
  1. 用户全局链：`$DSH_HOME/AGENTS.md`（默认 `~/.dsh`），然后 `<agentsHome>/AGENTS.md`（`$DSH_AGENTS_HOME`，默认 **`~/.agents`**）。
  2. 项目链：从**项目根**到**会话 cwd**的每一级目录，顺序是从宽到窄。每一级的候选文件是 `AGENTS.md`、`CLAUDE.md`，之后再叠加 local 覆盖文件 `AGENTS.local.md`、`CLAUDE.local.md`。内容相同的文件只渲染一次。
- **上界**：项目根是向上找到的第一个含 `.git` 的目录（由 `projectRootMarkers` 配置，默认 `['.git']`）。**找不到 marker 时项目根就是 cwd 本身**，不会继续往上（`lib/types/files.d.ts:73-81`："returns ... `cwd` when no marker exists"）。marker 探测遇到权限或 I/O 错误时直接报错，不会退到更上层的目录（`README.md:42`）。
- **预算**：用户全局链和项目链各自不超过 `maxBytes`，单条消息最多 2×`maxBytes`；单个源文件上限 `maxSourceBytes`，默认 1 MiB（`README.md:38,64-65,74-76`）。
- **读入时机**（`README.md:12,28,34,105`）：
  - **会话首个 `agent/pre-step`**，也就是首个请求，读入一次 baseline，作为一条持久化的 user 消息写进会话日志，之后不会每轮重读。
  - 之后只有三种情况会刷新：
    - **一方的 `read` / `write` / `edit` 工具**成功访问到更深的目录，或文件内容发生变化（新增、替换、删除通知）；
    - **会话 working directory 变更**（重载项目链）；
    - **resume** 时对账。
  - 外部编辑不做持续监听。通过 shell（bash）进入的目录**不会**触发发现。如果禁用了 `tool-fs`，就不会再发现嵌套目录里的文件。
- **工作目录**：
  - `@deepseek-ai/dsh-working-directory`（行 `working-directory`）以会话为单位持久化当前目录。`defaultDirectory` 缺省时使用启动目录（`dsh-working-directory/README.md:12,28`）。
  - 模型可见的形式是一条 user-context："Current working directory: \<JSON 引号包裹的路径\>."（`README.md:66`）。
  - 工具 `working_directory({cd})` 由 `dsh-tool-working-directory` 提供（行 `tool-working-directory`），可以切换到任何已存在的目录（`README.md:12,28`）。
  - ACP 的 `session/new` 要求 cwd 是绝对路径，并在会话发布前校验（`dsh-acp/README.md:66`）。sandbox 的 `workspace-write` 边界是会话**不可变的 cwd**（`dsh-sandbox-policy/README.md:48,57`）。

---

## 6. 需要关闭的能力（ACP 默认组合中的行 id）

| 能力 | 行 id（包名） | 备注 |
|---|---|---|
| 本地 bash | `tool-bash`（dsh-tool-bash）、`bash-sandbox`（dsh-bash-sandbox） | 禁用 bash-sandbox 后 `permission` 预设行无法激活（可选行，只告警） |
| pwsh | `tool-pwsh`、`pwsh-sandbox` | 非 win32 平台已经由 `!!js` 禁用 |
| 后台作业 | `tool-jobs`（dsh-tool-jobs）、`jobs`（dsh-jobs-local） | 工具名 job_output/job_list/job_kill |
| 文件读写 | `tool-fs`（dsh-tool-fs） | 底层的 fs provider `fs-sandbox` 建议**保留**：agent-instructions 和 working-directory 需要 fs 服务（`dsh-agent-instructions/README.md:30`；`dsh-working-directory/README.md:28`） |
| fs 搜索 | `tool-fs-search`（dsh-tool-fs-search） | glob/grep |
| web | `tool-web`、`web`、`web-search-deepseek`、`web-deepseek-api`、`web-fetch-http` | web_fetch 不走审批，可以访问内网 |
| 代码执行 / workflow | `tool-workflow`（dsh-tool-workflow）、`workflow-ptc`（dsh-workflow-ptc）、`ptc-runtime`（dsh-ptc-runtime-node） | `tool-executor-ptc`（run_code）在 ACP 中**已禁用** |
| skill | `tool-skill`、`skill-filesystem`、`skill` | 会扫描 `<projectRoot>/.dsh/skills`、`<projectRoot>/.agents/skills`、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`（`dsh-skill-filesystem/README.md:46-56`） |
| 子 agent（如不需要） | `tool-subagent`、`tool-subagent-fork`、`tool-subagent-control` | |
| 插件管理工具 | `tool-plugin-manager` | ACP 中**已禁用**，应保持禁用 |
| DeepSeek 官方外联 | `llm-deepseek`（dsh-llm-deepseek-api-key）、`llm-deepseek-account`、`deepseek-account`、`session-log-deepseek`、`plugin-package-inventory-deepseek`、`deepseek-llm-api-extensions` | session-log-deepseek 会把会话日志增量附加到**官方 DeepSeek API** 请求里（`dsh-session-log-deepseek/README.md` 摘要）；只走自定义路由时不会触发，但建议禁用。llm-deepseek 是否在模型发现阶段发起外联：**未确认** |

- **`dsh-session-reference`（跨会话引用）**：**不在** ACP 默认组合中（`ACP-CFG` 无此行；它在 `dsh-web-app/cordis.patch.yml:90-91`）。
- **`dsh-schedule`（内置定时）**：**不在** ACP 默认组合中（`ACP-CFG` 无此行；它在 `dsh-sdk-app/cordis.patch.yml:57-59` 及 Web 组合里）。
- **required 行**：全局 required id 列表为 `agent-loop`、`tool-executor-native`、`tool-executor-ptc`、`webserver`、`web-runtime`、`modules`、`connection`、`headless-runner`、`acp`、`sdk-jsonrpc-server`（`dsh-app-boot/README.md:43`）。
  - 已启用的 required 行**无法激活**（import 失败、schema 校验失败、注入的服务缺失等）时，**启动失败，exit 1**。
  - **缺席的 required id 或被显式 `disabled` 的 required 行不影响启动**（`README.md:43,98-113`）。所以禁用 `acp` 本身不会报错，但 ACP 也就不再提供服务了。
  - 间接导致失败的情况：
    - `acp` 注入了 `agents`、`llm`、`sessionPersistence`、`sessions`，外加 patch 级的 `acpAppStartup`（`dsh-acp/lib/index.js:1023-1028`；`dsh-acp-app/cordis.patch.yml:15-17`）。
    - `agent-loop` 注入了 `agents`、`sessions`、`llm`、`tools`、`systemPrompt`、`sessionProjections`（`dsh-agent-loop/lib/index.js:1299-1306`）。
    - `tool-executor-native` 注入了 `tools`。

    因此禁用 **`agent`、`session`、`session-persistence-jsonl`、`llm`、`tools`、`system-prompt`、`session-projection`、`acp-app-startup`、`tool-executor-native`** 中的任何一个，都会让 required 的 `acp` 或 `agent-loop` 处于等待注入状态，导致**启动失败**。
  - `tool-executor-ptc` 在 ACP 中已禁用，禁用状态下不影响启动；**不要**把它重新打开却又不提供 PTC runtime。
  - 其余工具行都是可选的：禁用后不影响启动，失败时只告警。

---

## 7. 会话持久化与 DSH_HOME

- **DSH_HOME**：解析优先级为显式配置 > `$DSH_HOME` > `~/.dsh`。空值或纯空白视为未设置（`dsh-home-paths/README.md:34-39`；`lib/types/index.d.ts` 中的 `resolveDshHome`）。
- **`dshHomePath(...segments)`**：把 segments 拼接到解析后的 home 上，`dshCachePath(...)` 拼接到 `<home>/cache` 上（`dsh-home-paths/README.md:32-41`）。它在 patch 的 `!!js` 表达式里可以直接使用，例如 `root: !!js dshHomePath('sessions')`。
- **会话文件**（行 `session-persistence-jsonl`，`root = dshHomePath('sessions')`）：
  ```
  $DSH_HOME/sessions/--<normalized-cwd>--/<encoded-session-id>/session.v3.jsonl.zstd
  ```
  - 没有 cwd 的会话放在 `_no-cwd/` 下。
  - 默认 `compression: 'zstd'`，设为 `'none'` 时文件名是 `session.v3.jsonl`。
  - 会话按需落盘：第一次 append 时才写入文件。
  - `root` 是必填项，没有默认值。

  依据：`dsh-session-persistence-jsonl/README.md:43-49,57-73`；`ACP-CFG` 的 `session-persistence-jsonl` 行。
- **其他状态位置**：
  | 内容 | 位置 | 依据 |
  |---|---|---|
  | profile 目录 | `$DSH_HOME/profiles/<name>/`（`package.json`、`cordis.patch.yml`、`cordis.yml`） | `dsh/README.md:11,37` |
  | home 级 patch | `$DSH_HOME/cordis.patch.yml` | `dsh/README.md:43` |
  | `.env` | `$DSH_HOME/.env` 与**启动目录/.env**；代理变量只从 home 的 `.env` 读取 | `dsh-app-boot/README.md:62` |
  | 凭据 | `$DSH_HOME/.credentials.yaml` | `dsh-credentials-local/README.md:44` |
  | 存储 | `$DSH_HOME/storages`；投影缓存在 `<root>/session_projcache/sessions/<id>.json` | `dsh-session-projection-cache/README.md:38,65` |
  | 附件 | `$DSH_HOME/cache/attachments` **[源码]** | `dsh-attachment-local/lib/index.js` 中的 `dshCachePath({dshHome},"attachments")` |
  | 匿名 ID | `$DSH_HOME/.anonymous-user-id` | `dsh-anonymous-user-id/README.md:40` |
  | 启动诊断报告 | `$DSH_HOME/logs` | `dsh/lib/bin.js:151` |
  | spill 文件 | 默认在 OS 临时目录下的 0700 私有目录 | `dsh-spill-local/README.md:32,43` |
  | session-query-sqlite | `:memory:` | `ACP-CFG` |
- **影响状态位置的其他环境变量**：
  - `DSH_AGENTS_HOME`（默认 `~/.agents`）：用户全局 AGENTS.md 和 `skills/` 的位置（`dsh-home-paths/README.md:43-52`）。
  - `DSH_BUNDLED_SKILL_DIR`：额外的 bundled skill 根目录（`dsh-skill-filesystem/README.md:56`）。
  - `DSH_SNAPSHOT`：replay 模式使用 `cordis.snapshot.yml`（`dsh-app-boot/README.md:36-41`）。
  - OS 临时目录（例如 `TMPDIR`，影响 spill 路径；**未确认**具体是否读取该变量，README 只说 "OS temp directory"）。
  - 启动目录（`process.cwd()`）：sandbox 的 `workspaceRoot` 回退值、项目 `.env` 的位置、working-directory 的默认值。
  - 其他行为开关：`DSH_PERMISSION_MODE`、`DSH_TELEMETRY_MODE`、`DSH_TELEMETRY_OTLP_URL`、`DSH_TELEMETRY_DISABLED`、`DSH_MAX_TOKENS_AS_SUCCESS`（SDK）、`DEEPSEEK_API_KEY`。

---

## 8. 遥测

- **`@deepseek-ai/dsh-otel`**（行 `otel`）：只是通道服务，**挂载本身不创建 transport，也不发送任何数据**（`dsh-otel/README.md:12`）。
- **`@deepseek-ai/dsh-session-telemetry-otel`**（行 `session-telemetry-otel`）：
  - ACP 默认 `mode = DSH_TELEMETRY_MODE || 'FEEDBACK_ONLY'`，exporter 地址为 `DSH_TELEMETRY_OTLP_URL ?? 'https://dsh-otel-collector.deepseeksvc.com/v1/logs'`（`ACP-CFG`；`dsh-base/cordis.patch.yml:218-225`）。
  - `FEEDBACK_ONLY` 的含义：**只有在用户给出新的显式反馈之后**（文字反馈、评分创建或修改、备注编辑、撤回），才会上传到该反馈为止的会话日志前缀，**包括上下文**，并附带匿名用户 id。普通模型请求、会话创建或恢复都不会触发采集（`dsh-session-telemetry-otel/README.md:14,34-37,66-72`；`dsh-base/cordis.patch.yml:204-212`）。
  - 所以默认**不会无条件外发**。但是一旦有反馈，就会把会话内容发往 DeepSeek 的 collector。ACP 下能否产生反馈：ACP 不支持 commands（`dsh-acp/README.md:82`），推断无法触发，**未确认**。
- **关闭方法**（私有化建议三者并用）：
  1. 设置环境变量 **`DSH_TELEMETRY_DISABLED=1`**，任何非空值都生效，包括 `0`/`false`。launcher 会把 `{id: session-telemetry-otel, disabled: true}` 追加到所有 patch 层之后，**任何 patch 都无法重新开启**（`dsh-app-boot/lib/index.js:1874-1891,1915-1916`；`dsh/lib/profile-boot-e2mS45fC.js:301`）。
  2. 或者设置 `DSH_TELEMETRY_MODE=DISABLED`，或在 patch 里写 `mode: DISABLED`。`DISABLED` 模式不构造 coordinator、provider 和 exporter，不会有任何记录离开进程（`README.md:37,60`）。
  3. 在 `--patch` 中同时禁用 `session-telemetry-otel` 和 `otel` 两行，并把 `DSH_TELEMETRY_OTLP_URL` 指向内网地址作为兜底。
- **其他外联点**（与遥测无关但需要关注）：
  - 官方 DeepSeek 相关行，见 §6。
  - `web-search-deepseek` 和 `web-deepseek-api` 使用 `DEEPSEEK_API_KEY`。
  - 发往自定义网关的请求只额外带 `user-agent` 头。
  - Web/Desktop 的产品分析插件 `dsh-host-product-telemetry-otel` **不在** ACP 组合中（`ACP-CFG` 无此行）。


## 会话恢复（实验 V6，2026-11-14）

- ACP `session/resume` 依赖 `DSH_HOME` 中由内核自己保存的会话状态：进程被杀后以同一 `DSH_HOME` 重启，`resumeSession` 成功，模型请求带有崩溃前的历史，恢复时传入的 MCP 请求头（新凭据）生效；只保留 `dsh-home`、`home` 与 `agents-home` 重建即可。
- 全新 `DSH_HOME` 或未知会话 id：`session/resume` 返回错误。
- 古灵不读取这些状态文件，只决定重启时保留哪个目录（ADR-0017）。依据：`experiments/results-archive/v6-resume.json`。
