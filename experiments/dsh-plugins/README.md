# DSH 插件系统调研（为"多用户 DSH + 医疗数据"写需求与 ADR 用）

日期：2026-11-17；DSH 版本：`@deepseek-ai/dsh@0.2.2-rc.1`（仓库锁定版本）。只做调研，不改产品代码。

## 标注约定

- **【实验】**：本目录 `run.ts` 在一次性 `DSH_HOME` 上实测（结果见 `.tmp/dsh-plugins/results/run-*.json`，不进仓库）。
- **【文档】**：读自已安装包的 README / 类型声明 / 源码 / 随包 skill。路径写作 `<包>/文件:行`，包目录为 `node_modules/.pnpm/@deepseek-ai+<包>@0.2.2-rc.1_*/node_modules/@deepseek-ai/<包>/`。
- **【未知】**：没能确认。

公开文档：搜索到官方文档站（`deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish`、GitHub `docs/user/develop/basic/publish.md`），但本环境 WebFetch 被拦截，未读取。搜索摘要与包内文档一致（bundle = `package.json` 的 `dsh.bundle` + `cordis.patch.yml`；层顺序为 bundles → profile patch → home patch → `--patch`）。按 kernel-surface 的约定，一律以安装版本为准。

## 实验怎么跑

```
node experiments/dsh-plugins/run.ts            # 全部（P1–P5），约 2 分钟
node experiments/dsh-plugins/run.ts P3         # 单项
```

- 每次实验新建 `.tmp/dsh-plugins/<px>-*/`，其中 `dsh-home`、`home`、`agents-home`、XDG 目录、pnpm store、npm cache 全部在 `.tmp` 内；启动目录为空目录；模型是脚本化 sim 模型（`[[call:…]]` 指令），无 API key。不读写 `~/.dsh`。
- 测试插件 `fixtures/probe-bundle/`（合成数据）是一个 DSH 组合包，同时含三类内容：Host 插件代码（`index.js`，注册工具 `probe_host`）、skill 目录（`skills/probe-skill/SKILL.md`）、stdio MCP 服务器（`mcp-server.mjs`，工具 `whoami`）。两个工具都回报自己能看到的进程身份、环境与文件访问。

| 编号 | 做什么 | 结论 |
|---|---|---|
| P1 | 不安装，只用 `--patch` 以**绝对路径**插入三行，启动 `--profile acp` | 三类内容全部生效：`probe_host`、`mcp__probe__whoami`、`skill` 都可调用 |
| P2 | `dsh plugin --profile acp add <目录>` 装进一次性 `DSH_HOME`，再正常启动 | 装成 `link:` 依赖、追加到 `dsh.profile.bundles`；启动后三类内容全部生效 |
| P3 | ACP 会话里启用 `tool-plugin-manager`，模型调用 `plugin_manager install_bundle` | 每次调用都经 ACP `session/request_permission`（allow_once / reject_once）；拒绝即不执行；允许后安装成功但 `restart-required`（ACP 关闭 HMR），重启后生效 |
| P4 | P1 + 古灵安全基线 patch（实验副本 `src/security-patch.ts`）放在**最后一层** | 本地 bash/fs/skill 等行都被禁用，但插件的 `probe_host` 与 MCP 工具仍在，且插件代码照样能起 shell、读模型密钥环境变量、写任意文件 |
| P5 | 同一实例两个会话，cwd 分别带 `.agents/skills/` 与 `.dsh/skills/` | 每个会话只看到自己 cwd 项目根下的 skill；项目根 = 最近的 `.git` 祖先，没有 `.git` 时一路上溯到古灵仓库根 |

---

## 1. 包格式：DSH 插件是什么

**结论：DSH 的"插件"就是一个 npm 包（组合包，bundle），它声明一层 Cordis Loader 配置补丁；补丁里的每一"行"挂载一个 Cordis 插件（任意 Node 代码）或给已有插件写配置。没有独立的 manifest 文件、没有沙箱、没有声明式能力清单。**

- 【文档】清单在 `package.json`：`dsh.bundle.patch`（一个或有序多个 YAML 文件）、可选 `dsh.bundle.platforms`、`dsh.bundle.listedByDefault`、`dsh.manifestVersion: 1`、`dsh.client`（浏览器模块）、`engines.dsh`（兼容的 DSH 版本范围）、`icon`、`locale/<lang>.json` 的 `meta.title/description/detail`（`dsh-package-manifest/lib/types/types.d.ts` 全文；`dsh-package-manifest/README.zh.md:41-60`）。
- 【文档】补丁方言：顶层 YAML 数组，`- insert: [...]` 插入新行，`- id: <行> config/disabled` 覆盖已有行；覆盖**整体替换**该行 `config`；允许 `!!js` 表达式（在 Host 进程内求值）（`dsh-agent-preset/skills/cordis-plugin-development/references/host-plugin.md` "Bundles and Host plugins"；`dsh-app-boot/README.zh.md:63,67`）。
- 【实验 P1/P2】`!!js` 在 bundle 补丁和 `--patch` 里都被执行（`process.env`、`process.getBuiltinModule('node:path')`、`createRequire(baseUrl)` 均可用）。**所以"只有配置的 bundle"也能执行任意代码。**

一个包能带什么（官方 Creator skill 的模板与参考给出了作者视角的完整清单，`dsh-agent-preset/skills/cordis-plugin-development/SKILL.md` 与 `references/*.md`）：

| 内容 | 在 DSH 里的形态 | 依据 |
|---|---|---|
| Host 插件代码 | `index.js` 导出 `apply(ctx, config)` / `inject` / `Config`，或默认导出 service 类；可注册工具（`ctx.tools.register`）、system prompt 段（`ctx.systemPrompt.section`）、工具守卫与拦截（`ctx.tools.guard/restrict`、`tools/pre-execute` 等 waterfall 事件）、会话投影、服务、凭据记录 | 【文档】`references/host-plugin.md`、`references/practices.md`；【实验 P1】 |
| MCP 服务器 | 纯配置行：插入 `@deepseek-ai/dsh-mcp-client`，`transport: stdio`（`command/args/env/cwd`）或 `streamable-http`（`url/headers`）；工具名 `mcp__<serverName>__<tool>` | 【文档】`references/mcp-bundle.md`、`templates/mcp/*`、`dsh-mcp-client/README.zh.md:59`；【实验 P1】 |
| Skill | 两条路：(a) 配置行挂一个 `dsh-skill-filesystem`，`customSkillDirs` 指向包内 `skills/`（官方 Creator 预设就这样做）；(b) Host 代码 `ctx.skills.register/registerProvider`（`dsh-skill-badge` 这样做） | 【文档】`dsh-web-app/presets/cordis.patch.yml:124-128`、`dsh-skill/README.zh.md:52`、`dsh-skill-badge/lib/index.js:50`；【实验 P1】走 (a) |
| 子 agent / agent 预设 | 配置行插入 `@deepseek-ai/dsh-agent-preset`（`config.plugins` 是整套插件行列表）；可新建预设或按行 id 覆盖内置预设 | 【文档】`dsh-agent-preset/README.zh.md`、`dsh-client-ui-agent-preset/README.zh.md`（已知限制） |
| 斜杠命令 | Host 代码注册到 `dsh-commands`；**ACP 不提供命令面** | 【文档】`dsh-commands/README.zh.md:12` |
| 钩子（hooks） | 没有独立概念，就是 Host 代码监听 Cordis 事件（`agent/pre-step`、`tools/pre-execute`、`tools/execute`、`llm/stream`…） | 【文档】`references/practices.md` "Stability" |
| 工作流 | 不是包内容：`tool-workflow` 运行模型现写的 JS 编排脚本（扇出子 agent） | 【文档】`dsh-tool-workflow/README.zh.md` 概述 |
| Web UI | `dsh.client` 声明浏览器模块，注册到 DSH Web 外壳的 slot（侧栏、页面、会话行、插件配置页…） | 【文档】`references/ui-plugin.md`、`dsh-client-ui-plugin-manager/README.zh.md:87`（配置页 slot） |
| 原生代码 | 普通 npm 依赖（含 `.node` 原生插件、带构建脚本的依赖）；构建脚本需 `allowBuilds` 批准 | 【文档】`dsh-plugin-manager/README.zh.md:72` |
| 提示词 | Host 代码的 system prompt 段 / persona 配置；MCP 服务器的 `instructions` 也进 system prompt | 【文档】`dsh-mcp-client/README.zh.md` "服务器指令" |
| 展示资源 | `locale/*.json`、图标（≤256 KiB）、`meta.detail` 指向的 Markdown 详细介绍 | 【文档】`references/host-plugin.md`、`dsh-plugin-detail/README.zh.md` |

- 【未知】没有 Claude Code / Codex 插件格式（`.claude-plugin`、`marketplace.json`）的兼容层（包内文档全文搜索无结果）。Skill 格式与 Agent Skills 约定相同（`SKILL.md` + frontmatter，`.agents/skills`）。
- 【实验 P1/P2】Host 代码里 `import '@deepseek-ai/dsh-tools'` 失败（`ERR_MODULE_NOT_FOUND`），即使已经 `dsh plugin add` 安装；行名 `'@deepseek-ai/dsh-mcp-client'` 能解析。也就是说 DSH 的运行时解析只覆盖"行名指向的包"，插件代码要 import DSH 包需在自己的依赖 / peer 中声明。【未知】声明 peer 后是否可行，未测。

## 2. 安装、启用、版本、更新、移除

- 【文档】profile 位于 `$DSH_HOME/profiles/<name>`，由组合包列表加自身 `cordis.patch.yml` 组成（`dsh-app-boot/README.zh.md:50`）。层顺序：bundles（按 `dsh.profile.bundles` 顺序）→ profile `cordis.patch.yml` → `$DSH_HOME/cordis.patch.yml` → `--patch`（`dsh-app-boot/README.zh.md:63`）。
- 【实验 P2】`dsh plugin --profile acp add <本地目录>` 的落盘结果：

  ```
  $DSH_HOME/profiles/acp/
    package.json        # dependencies: {"@guling-exp/probe-bundle": "link:<源目录>"}
                        # dsh.profile.bundles: [dsh-base, dsh-acp-app, @guling-exp/probe-bundle]
    cordis.patch.yml    # 用户层，初始为 []
    pnpm-workspace.yaml # nodeLinker: hoisted, autoInstallPeers: false（另存 allowBuilds 批准）
    pnpm-lock.yaml, node_modules/, .plugin-manager/logs/
  ```

  本地目录装成 `link:`：**源目录之后的修改直接进入已安装插件**。pnpm 还联网做了版本更新检查（输出 "Update available"）。
- 【文档】来源：npm 包名（可带版本）、Git URL（GitHub 先 `git ls-remote` 探测，自托管 Git 可回退 SSH）、tarball、本地绝对路径（`dsh-plugin-manager/README.zh.md:50,60-62`）。注册表按 `registry` → `fallbackRegistries`（默认 npmmirror）顺序询问，私有源只问自己（`:64`）。
- 【文档】启停：插件行开关只改 profile `cordis.patch.yml` 的 `disabled`；组合包开关改 `dsh.profile.bundles`（`:40`）。改动影响该 profile 的**全部会话**，跨重启保留。
- 【文档】版本：`engines.dsh`（否则 DSH peer 依赖）在安装前与启动时检查，不兼容拒绝；可用 `compatibility.json` 记精确版本豁免，需 `acceptRisk`（`dsh-plugin-manager/README.zh.md` "版本兼容性与豁免"；`dsh-app-boot/README.zh.md:52`）。注意 `dsh-package-manifest/README.zh.md:96` 仍写"兼容性仅作声明"，与前两者矛盾，以 app-boot / plugin-manager 为准【文档互相矛盾】。
- 【文档】更新：注册表来源的第三方包可 `listVersions` / `updateBundle`（先删再装，失败回装旧版）；Git / 本地 / tarball 只能卸载重装；官方组合包随 DSH 版本走（`:56-58`）。
- 【文档】移除：取消选择 → 卸载运行时贡献 → `pnpm remove` → 发布解析表（`:196`）。
- 【文档】依赖构建脚本：pnpm 拦下的脚本需显式批准（Web 页"允许这些脚本并重试"或工具参数 `approvedBuilds`），批准**持久**存于 profile，"允许以宿主用户的权限执行命令"（`:72`）。
- 【文档】HMR：web 模板实时重载；其他模板（含 acp）只在启动时应用（`dsh-app-boot/README.zh.md:50`；`dsh-acp-app/cordis.patch.yml` 末行 `hmr disabled`）。【实验 P3】ACP 下安装返回 `application: restart-required, restartReason: no-hmr`，同进程新会话里工具不存在，重启后存在。
- **市场**【文档】：`dsh-plugin-market` 读用户配置的 JSON 索引（格式 1：`title`、`metadata.categories/labels/sortKeys`、`plugins[].{name,title,description,icon,author,homepage,repository,metadata,versions[].{version,publishTimestamp,source:{npm|git(commit)},engines.dsh}}`，`dsh-plugin-market-index/lib/types/types.d.ts`）。默认无索引源；只读工具 `plugin_market` 返回可直接传给 `install_bundle` 的 `target/registry`；安装仍走 plugin-manager（`dsh-plugin-market/README.zh.md:27,84,101`）。随附 profile 默认不启用市场组合包（`dsh-experimental-plugin-market-bundle`）。
- **签名**【文档】：**没有**。"索引没有签名——实际安装什么由已安装的 manifest 决定"（`dsh-plugin-market/README.zh.md:127`）。完整性只有 pnpm 锁文件 / npm integrity 与 Git 固定提交。
- `plugin-package-inventory-deepseek`【文档】与安装无关：它只把活跃包清单 `{name, version}` 作为 `dsh_plugin_packages` 字段附在**发往 DeepSeek 官方 API 的请求**里（`dsh-plugin-package-inventory-deepseek/README.zh.md` 概述、"收集"）。古灵已禁用该行，且模型都走古灵网关，保持禁用即可。

## 3. Skill

- 【文档】三层：注册表 `dsh-skill`（合并多个提供方、按层/rank 裁决重名）、提供方 `dsh-skill-filesystem`（磁盘）、消费方 `dsh-tool-skill`（目录消息 + `skill` 加载工具 + 用户 `/name` 显式调用）。
- 【文档】格式：根目录下 `<name>/SKILL.md` 或平铺 `<name>.md`，只扫一层；frontmatter 必填 `name`（kebab-case）、`description`，可选 `whenToUse`、`metadata`、`disable-model-invocation`、`user-invocable`（`dsh-skill-filesystem/README.zh.md:36,147`）。
- 【文档】默认根与优先级：`<项目根>/.dsh/skills`(100) → `<项目根>/.agents/skills`(200) → `customSkillDirs`(300) → `<DSH_HOME>/skills`(400) → `<DSH_AGENTS_HOME>/skills`(500) → `bundledSkillDir`(600)；`includeDefaultRoots: false` 去掉项目根与用户根（`:50-56`）。
- 【文档】模型看到：首个请求前一条持久 user 消息 `<available_skills>`（名字 + ≤500 字描述）；调用 `skill` 后得到 `<skill_content>`，资源只给"基础目录"指引，**不附带文件**（`dsh-tool-skill/README.zh.md:56,265`）。所以 skill 里的 `scripts/`、`references/` 要靠 fs / bash 工具读取和执行——古灵当前禁用这两类工具，只剩 SKILL.md 正文有效。
- 【文档】用户 `/name` 在 Web、TUI、**ACP** 中一致可用（`dsh-client-ui-skill/README.zh.md:12`）。
- 与插件的关系：skill 是插件能携带的一种内容（见第 1 节），也可以直接放在工作区或用户目录，不经插件。
- 【实验 P5】同一实例中，会话的 skill 目录随会话 cwd 的项目根变化：u1 只见 `u1-skill`，u2 只见 `u2-flat`，互不可见。项目根判定只认 `.git`（不可配置，与 AGENTS.md 的 `projectRootMarkers` 不同）；cwd 无 `.git` 祖先时就用 cwd，若有更高的 `.git`（本实验是古灵仓库）就会上溯过去。
- 【实验 P4】古灵基线禁用了 `skill-filesystem`、`tool-skill` 两行；但插件自己插入的另一行 `skill-filesystem`（不同 id）不受影响——只是 `tool-skill` 被禁后模型拿不到 `skill` 工具。按行 id 禁用不能阻止新行。

## 4. 运行时：插件代码与 MCP 服务器在哪里跑

- 【实验 P1/P2/P4】**Host 插件代码运行在 DSH 主进程内**（工具回报的 pid 就是 DSH 进程，stdio MCP 的 ppid 等于它）。它能：读到模型密钥环境变量 `GULING_MODEL_KEY`；列出 `DSH_HOME`（含全部会话目录）；读 `/etc/passwd`；在实例外写文件；`/bin/sh -c 'id -u'` 起 shell；拿到 `pluginManager`、`credentials`、`configEditor`、`loader`、`subprocess`、`sandbox`、`approval`、`skills` 服务。
- 【文档】"已安装的 Host 代码在宿主进程内运行，不受工作区沙箱限制"（`dsh-plugin-manager/README.zh.md:31`）；版本检查"不是防范恶意包代码的沙箱"（`dsh-app-boot/README.zh.md:52`）；Creator 动态定义用的 `node:vm` "不是安全边界"（`dsh-cordis-host-runner/README.zh.md:62`）。DSH 的 `dsh-sandbox`（seatbelt / Linux runner）只管 bash/pwsh 等子进程，且明说共享内核与文件系统，需要隔离时用容器或 microVM（`dsh-sandbox/README.zh.md:12`）。
- 【实验 P1】【文档】stdio MCP 服务器是 DSH 的**直接子进程**，用 MCP SDK 的 `StdioClientTransport` 起（`dsh-mcp-client/lib/index.js:40`），不经 `dsh-sandbox`。环境：父进程环境去掉名字匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 和 `DSH_*` 的变量，再叠加行配置的 `env`（`dsh-subprocess/lib/index.js:32,50-56`；实测 envKeys 只剩 `HOME, PATH, PROBE_*`）。同 uid，能读 `/etc/passwd`。【推断，未测】同 uid 也能按路径读 `DSH_HOME`。
- 【文档】Streamable HTTP MCP：DSH 直接从实例内发 HTTP 到 `url`，`headers` 由配置给出（可用 `!!js process.env.X`）（`dsh-mcp-client/README.zh.md` 最小配置）。
- 【文档】Web UI 模块（`dsh.client`）在浏览器里、DSH Web 的同源页面中执行，由 Host 在 `/plugins/<id>/client.js` 提供（`dsh-web-app/cordis.patch.yml` "browser plugin roster" 注释）。

## 5. 在对话中创作插件

DSH 支持，入口是 **Creator（创造）模式**，即 agent 预设 `cordis`（`dsh-web-app/presets/cordis.patch.yml` 全文）。

- 【文档】Creator 预设的工具：`bash`/`pwsh`、`tool-fs`（read/write/edit）、`tool-fs-search`、`tool-jobs`、`tool-web`（含 fetch）、子 agent 与 `workflow`、`tool-cordis`（`cordis_inspect_list` / `cordis_inspect_query`：只读查询运行中 Host/Client 的 API、Config schema、包目录）、`skill` + 四个随包 skill（`agent-experience`、`cordis-plugin-development`、`editing-cordis-compositions`、`cordis-composition-reference`）、`plugin_manager`、`plugin_market`（`dsh-agent-preset/README.zh.md:50`；`dsh-tool-cordis/README.zh.md:28`）。
- 【文档】流程（`cordis-plugin-development/SKILL.md` "Deliver a working plugin first"）：用 fs 工具把模板（UI 装饰 / MCP 连接）复制到**工作区**目录 → 写 package.json、patch、Host/Client 文件、locale、图标 → `plugin_manager install_bundle target=<绝对目录>` 安装进当前 profile → 读 `application`，用 `cordis_inspect_query` 和已连接页面验证 → 在同一插件上修。明令禁止手写 profile 的 `package.json` / `cordis.patch.yml`、在 `$DSH_HOME` 下建包、在 profile 目录跑 pnpm。
- 【文档】"发布"：DSH 里没有"发布到市场"这一步。对话产物只是**安装到当前 profile**（即对该 profile 的所有会话生效）；要分享需作者自己发 npm / Git，再由他人的索引收录（`dsh-plugin-market-index` 是给"索引生成器"用的校验库，`dsh-plugin-market-index/README.zh.md` 概述）。
- 【文档】Web 入口：插件页"添加插件"箭头菜单"让 Agent 创建插件"、设置页预设卡片的创造入口、左栏/会话/右栏"更多"菜单"创建你的插件"（只往草稿里加一段请求，不自动发送）（`dsh-client-ui-plugin-manager/README.zh.md:59`；`dsh-client-ui-agent-preset/README.zh.md`；`dsh-client-ui-entry-customization/README.zh.md:33`）。
- 【文档】实验性"个性化推荐"组合包：回合结束时出"创建页面"卡片，用户点击后**后台 Creator 子任务**生成插件并安装；撤销 = 卸载但保留源码，恢复 = 重新安装保留副本；要求会话沙箱模式不是只读（`dsh-creation-recommendations/README.zh.md:52` 及"操作结果与恢复"）。
- 【实验 P3】ACP 下也能让模型装插件：启用 `tool-plugin-manager` 行后，`install_bundle` 每次都向 ACP 客户端发 `session/request_permission`（选项 `allow_once` / `reject_once`），拒绝时工具结果明确为拒绝；允许后成功安装。古灵 driver 对意外权限请求一律拒绝（kernel-surface #8），且基线禁用该行。

## 6. 配置：哪些能从外部做，哪些要碰 DSH_HOME

| 能力 | 从外部（不碰 DSH_HOME）| 只能经 DSH_HOME / DSH Web UI | 依据 |
|---|---|---|---|
| 挂载插件行（Host 代码、MCP、skill 目录、预设） | 可以：古灵已用的 `--patch`（kernel-surface #1/#2），行名可写**绝对路径**，`customSkillDirs`、MCP `command/args` 也可写绝对路径 | `dsh plugin add` / `plugin_manager install_bundle` 写 `$DSH_HOME/profiles/<p>/`（package.json、node_modules、lock、pnpm-workspace.yaml、`.plugin-manager/`） | 【实验 P1】vs【实验 P2/P3】 |
| 插件代码 import DSH 包 | 绝对路径的松散文件拿不到 DSH 运行时解析 | profile 安装也没解决（见第 1 节） | 【实验 P1/P2】 |
| 每会话的 MCP 工具 | 可以：ACP `session/new` 的 `mcpServers`（HTTP，带请求头），古灵现用法 | — | kernel-surface #5 |
| 每会话的 skill | 可以：会话 cwd 下 `.agents/skills` / `.dsh/skills`（需 `skill-filesystem` 用默认根、`tool-skill` 开启、cwd 有 `.git`） | 用户级 `<DSH_HOME>/skills` | 【实验 P5】 |
| 实例级 skill | 可以：`--patch` 给 `skill-filesystem` 写 `customSkillDirs` + `includeDefaultRoots: false` | — | 【实验 P1】 |
| 启停、配置改动 | 可以：古灵生成 patch 后重启 / 原地重启实例（ACP 无 HMR） | 插件页开关、`configEditor`（写 profile `cordis.patch.yml`）、`compatibility.json` 豁免、`allowBuilds` 批准 | 【文档】`dsh-plugin-manager/README.zh.md:40,72`；`references/host-plugin.md` "Persist your own configuration" |
| 市场索引源 | 古灵自己读索引即可（格式公开、校验库无 I/O） | `plugin-market.indexes` 经 `settings.update` 写进 profile 条目 | 【文档】`dsh-plugin-market/README.zh.md` 配置表、`setIndexes` |
| 插件凭据 | 古灵注入环境变量或 MCP 请求头 | `ctx.credentials` 记录（`$DSH_HOME/.credentials.yaml`） | 【文档】`references/host-plugin.md`；kernel-surface 已知行为 |
| 浏览、详情、安装进度、版本更新 UI | — | 只在 DSH Web UI（古灵禁用） | 第 7 节 |

注意：古灵的 `--patch` 是最后一层，可以覆盖任何行；但**覆盖只针对已知行 id**，挡不住插件自己 `insert` 的新行，也挡不住 Host 代码在运行时自行注册工具（【实验 P4】）。

## 7. DSH 工作台里插件和 skill 长什么样（据包文档，未看实物）

- **侧栏"插件"页**（`dsh-client-ui-plugin-manager`）：页头"刷新""添加插件"（箭头菜单：安装第三方插件 / 让 Agent 创建插件）；"已安装 / 发现"标签；分组"内置插件配置"（子智能体、网页搜索、Agent 循环、终端的配置页）、"实验性插件"（"更多"子页）、"已安装插件"。组合包卡片 → 详情页：详细介绍 Markdown（locale `meta.detail` 或 README）、组合包开关、行列表（每行开关、阶段状态点、可选"配置"页）、来源信息（spec、版本）、版本区块（检查/更新、预发布、弃用、注册表回退详情）、卸载（确认）。安装对话框：包名 / Git / tarball / 本地路径，安装源选择（npm、npmmirror、自定义），流式 pnpm 日志、取消、"允许这些脚本并重试"、GitHub 不通时"改用国内镜像"。只有能调用 `pluginManager/listBundles` 的连接（owner 始终可以）才看得到该入口（`:121`）。
- **"发现"标签**（`dsh-client-ui-plugin-market`，需开启实验组合包）：索引源管理对话框（提示"索引由第三方提供"）、索引切换、搜索（250 ms 防抖）、分类 / 标签 / 排序、卡片（安装 / 已安装 / 有新版本 / 随 DSH 提供 / 不兼容禁用）、条目页（详细介绍、来源、提交、兼容提示）、确认对话框（含信任提示）后进入安装对话框。
- **设置 → 内置插件 → 插件列表**（只读）：先列 agent 预设分组，再列全局 Loader 清单；卡片含标题、描述、行 id、启停/条件/预设提供/失败标签、fiber 阶段点、禁用条件、启动诊断；预设切换器只切换显示（`dsh-client-ui-settings-plugin-inventory/README.zh.md:12`）。
- **设置 → Agent 预设**：内置与自定义卡片、设默认、"查看配置"只读 YAML、创造入口；Web 不能直接编辑预设（`dsh-client-ui-agent-preset`）。
- **Skill**：输入框 `/` 菜单列出用户可调用的 skill（仅用户可调用的带标记）；对话中 skill 调用显示为可展开的 `Instructions` 卡片；点击 `/name` 在右侧栏打开 `SKILL.md`（`dsh-client-ui-skill/README.zh.md`）。没有独立的"skill 管理页"【文档：未发现】。
- **会话内卡片**：插件推荐卡（启用内置官方插件）、创建页面卡（后台 Creator），均来自实验性"个性化推荐"组合包。
- 用户怎么运行插件：插件贡献的工具由模型调用；skill 由模型加载或用户 `/name`；UI 插件出现在侧栏 / 会话标签 / 右栏 slot；命令 `/command`（ACP 不支持）。

需要用户提供截图才能确认的（我不能读 `/Applications/DeepSeek Harness.app` 或 `~/.dsh`）：插件页"已安装"主列表与组合包详情页；"添加插件"对话框与安装进度；"发现"标签与索引源对话框、条目页；设置"内置插件 → 插件列表"；Agent 预设设置页与"查看配置"；Creator 模式一次完整的"让 Agent 创建插件"对话；`/` skill 菜单与 `Instructions` 卡片；Desktop 与 Web 是否有差异。

## 8. 多用户部署的安全含义

古灵的空间实例是多用户共享的 DSH 进程（ADR-0003），profile 级改动对实例内**所有会话**生效。

| DSH 插件能力 | 在共享实例内的风险 | 建议放在哪里 |
|---|---|---|
| Host 插件代码（工具、钩子、守卫、prompt 段、服务、命令、预设） | 与 DSH 同进程同权限：读全部会话（DSH_HOME）、读实例模型凭据、调 pluginManager / configEditor 改组合、注册工具绕过古灵白名单、起 shell、联网——等于内核被攻破（【实验 P4】） | **不能**在空间实例内运行第三方 Host 代码。只放行古灵审核过、随 DSH 版本锁定的官方包；第三方逻辑改写成 MCP 工具在沙箱跑 |
| `!!js` 补丁表达式 | 配置即代码，在 Host 内执行 | 古灵自行解析 bundle 补丁，**拒绝任何 `!!js`**；只接受白名单行名 + 可校验的纯数据 config |
| stdio MCP 服务器 | DSH 子进程、同 uid、可读写文件和联网；环境仅按变量名过滤 | 放进古灵 gVisor 运行器（或新沙箱），DSH 只经古灵 MCP 网关看到它 |
| HTTP MCP 服务器 | DSH 直连：绕过 PEP、令牌、审计与出域网关；请求头凭据在 patch / 环境里 | 不让 DSH 直连；由古灵挂成每会话 `mcpServers`（古灵网关 → 插件 MCP），身份与令牌照 ADR-0010 走 |
| Skill（纯 Markdown） | 是提示词：可做注入；跨用户共享目录会串 | 可在实例内用（内容不执行）：经审核后放古灵管理的只读目录；按租户 / 空间 / 用户用 cwd 项目根或 `customSkillDirs` 隔开；`scripts/` 不可用 |
| Skill 里的脚本 / 资源 | 需要 bash / fs 才能执行 | 不在实例内执行；如要支持，作为沙箱运行（试跑 / 代码沙箱，ADR-0039）里的工具 |
| Web UI 模块（`dsh.client`） | 在 DSH Web 同源执行任意 JS；古灵不用 DSH Web | 古灵工作台不是 DSH 外壳，slot API 不兼容，无法原样加载；需要古灵自己的 UI 扩展点，或不支持 |
| 原生代码 / 构建脚本 | 安装时即以宿主权限执行 | 只在沙箱的构建步骤里执行，绝不在实例或运行时主机上 |
| plugin_manager / plugin_market / Creator 工具（bash、fs、web、tool-cordis） | 任一会话可改全实例；Creator 依赖本地执行与文件工具 | 保持禁用；安装、市场、创作都由古灵在实例外实现 |
| 市场索引 | 无签名；npm/Git 来源依赖外网 | 古灵自己的平台市场与租户市场，内容寻址 + 审核签名（沿用规格 038 的清单杂凑） |
| 用户 / 项目 skill 根 | 项目根靠 `.git` 上溯；`DSH_HOME/skills` 跨原地重启保留 | 工作区根放 `.git` 标记或改用 `includeDefaultRoots: false`；`DSH_HOME/skills` 与 R16 同理需监控 |

## 结论与建议

**DSH 的插件 = 往 DSH 进程里装任意 Node 代码的 npm 包。**按"格式兼容、运行不在 DSH 内"拆开，大致三类：

1. **可以原样支持（内容进实例，但由古灵从外部装配，不碰 DSH_HOME）**
   - 纯 Markdown 的 skill（`SKILL.md`）：古灵审核后放只读目录，用 `--patch` 的 `customSkillDirs` 或会话 cwd 项目根挂载；需要重新开启 `skill-filesystem` / `tool-skill`（改 ADR-0014 基线）并处理项目根上溯。
   - 包的展示元数据（locale、图标、详细介绍）与市场索引格式 1：古灵直接读，作为平台 / 租户市场的数据格式。
2. **需要放进古灵的 gVisor 运行器（或其扩展）**
   - bundle 里的 MCP 服务器（stdio 与 HTTP）：古灵从 bundle 补丁中**识别** `dsh-mcp-client` 行，把 stdio 服务器放进运行器、把 HTTP 服务器挂在古灵网关后面，再以每会话 `mcpServers` 交给 DSH。这正是"数据插件"的落点，PEP / 审计 / 出域都留在古灵侧。
   - 现有运行器只允许导入 `@guling/mcp-kit/plugin` 与 `zod`、无网络（规格 038）。第三方 MCP 服务器（任意语言、`npx`、要访问受治理的数据源）需要放宽：按插件的容器镜像、仅到登记数据源的出口白名单、由古灵注入数据凭据、看不到模型密钥。
3. **需要新东西**
   - 第三方 Host 插件代码、`!!js`、Web UI 模块、预设覆盖：不能在共享实例里跑。要么不支持（只支持"MCP + skill + 元数据"这个子集），要么给它们新的隔离单元（比如每个插件一个独立 DSH 进程 / 每用户实例），但即便那样仍拿得到实例凭据，需单独评估。
   - 插件市场（平台 + 租户两级）、安装 = 租户内启用、审核、签名 / 内容寻址：古灵自建，DSH 只看到编译后的 patch 与会话 MCP。
   - 对话中创作：DSH 的 Creator 依赖 bash / fs / web / plugin_manager，全部是被禁的能力。古灵需要自己的创作流程：模型在沙箱工作区写文件 → 规格 038 的草稿与试跑 → 审核 → 发布到租户或平台市场。DSH 的 `cordis-plugin-development` skill 讲的是 Cordis Host / Client 开发，不能直接复用，MCP 模板部分可参考。
   - "工作台与 DSH 一样"：DSH 的插件页、发现页、预设与 skill UI 都绑定在 DSH Web 外壳和其 Remote API 上，古灵不能使用 DSH Web 界面（硬规则）。只能在古灵工作台里**仿照**其信息结构重做。

## 未知 / 未做

- 插件代码在声明 peer 依赖后能否 import `@deepseek-ai/*`（P1/P2 都失败）。
- ACP profile 打开 HMR 后是否能不重启生效（未测；对古灵意义不大，古灵本就以重启生效）。
- 第三方插件是否能通过 `configEditor` / `loader` 在运行时重新启用古灵禁用的行（P4 已证明插件可直接注册工具、起 shell，更细的攻击路径未逐一测）。
- 官方在线文档全文（WebFetch 被拦截）。
- DSH Desktop 与 Web 的 UI 差异、实际视觉（需截图）。
