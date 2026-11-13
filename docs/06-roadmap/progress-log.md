# 进展日志

新条目写在最上面。每条：日期、步骤、做了什么、决策、偏离计划之处、阻塞。

## 2026-11-13 · 规格 003 运行时池、会话与事件流批准

- 审查三轮。主要修改：健康检查（挂起检测）、会话中断 / 关闭 / 到期吊销凭据、server 重启对账、指令文本存储与接口、路由键与按空间切换内核版本（灰度入口）、运行时容器可读全部工作目录的残余风险。
- **决策**：实例崩溃后原地恢复会话从本规格拆出为步骤 2.12（需要 runtime-host 原地重启与 ACP 恢复），本规格先保证"中断并告知"。

## 2026-11-13 · 规格 002 实现完成，安全审查修复

- 实现：迁移 0001、RLS、查找函数、迁移器、数据字典与接口门禁；crypto、core（权限、身份、会话、凭据、租户管理）；internal.yaml 与类型生成；server（OpenAPI 驱动路由、日志脱敏、bootstrap）；compose 登录全链路。单测 128、隔离 18、冒烟 9。
- 安全审查 2 高 4 中 4 低，全部处理：
  - 高：X-Forwarded-For 可伪造绕过登录限流（edge 改为覆盖为真实来源、server 只信任 edge 网段、compose 固定子网）；锁定计数非原子（改为单条 SQL）。
  - 中：凭据实例校验必填 + 7 天最长有效期（迁移 0002）；bootstrap 默认不覆盖已有管理员（`--reset` 才重置）；租户管理员不能修改平台管理员或移除最后一个租户管理员；审计写在提交之后（记入 2.8 完成标准）。
  - 低：失败路径数据库往返一致；轮换校验旧凭据归属；edge 安全头与 1 MB 请求体；密钥改为文件挂载（`docker inspect` 中 0 处）；生产拒绝关闭 Cookie Secure；scrypt 并发上限；限流表 LRU 淘汰。登录查找可读全部哈希记入威胁模型（arc42 R10）。
- 实测：伪造 X-Forwarded-For 连续登录，第 10 次起 429。


- 审查三轮。第一轮 7 条必须修改，其中两个设计缺陷：强制 RLS 下无租户上下文无法查找会话（改为 security definer 查找函数）；仅凭登录名查租户可枚举账号（改为租户代码 + 统一错误 + 假哈希 + IP 限流）。其余：平台管理员只能由 bootstrap 设置（列权限保证）、凭据绑定成员与空间、日志脱敏、Cookie 属性、停用接口。
- **暂缓**：REQ-TEN-002 的"角色变更写审计"在 2.8 前只写结构化日志，2.8 的完成标准已包含改写审计。

## 2026-11-13 · 阶段 1 完成 ◆ v0.1.0-kernel

- **1.7–1.9**：kernel-port、kernel-contract（10 项契约 + 假内核）、kernel-dsh（方言、编译、ACP 驱动）、runtime-launcher、runtime-host、运行时镜像。契约：假内核 10、真实 DSH 12、经 runtime-host 10，共 32 项。冒烟 8 项（含运行时非 root、无外网）。
- **审查**：内核边界审查与安全审查均首轮不通过，问题全部修复：启动器改为宿主侧启动策略（入口脚本与参数白名单，堵住 `node -e` / `--require` / `NODE_OPTIONS` 任意代码执行）、每实例 attach 令牌、资源上限与背压、O_EXCL 写文件、版本相关常量全部移入方言、测试也受依赖规则约束。同 uid 残余风险记入 ADR-0014，根治在 4.6（每实例一个 Pod）。
- **1.10 升级演练**：`kernel:check 0.2.2-rc.2` 发现新增 `agent-team`、`tool-agent-team` 两行 → L1，新增 16 行派生方言与运行时目录；`packages/core`、`apps/*` 零改动（NFR-UPG-001）。演练中还发现运行时锁文件绕过了供应链发布时长策略，已修正。
- **新增**：`pnpm kernel:watch` + CI `kernel-watch` 工作流（每日发现新版本并自动检查）、Renovate（DSH 由 kernel-watch 管理）、DSH 升级手册。
- **偏离**：原计划 1.10 预期 L0，实际为 L1——这正是升级检查要发现的情况。REQ-KER-009（草稿 preset 热加载）未在 V4 验证，推迟到 6.2。

## 2026-11-13 · 规格 001 内核适配层批准

- docs-consistency-reviewer 三轮：第一轮 9 条必须修改（令牌续签未决、AC5 覆盖不全、工具白名单可被调用方放宽、runtime-host 可执行任意命令与环境、驱动权限处理器语义、依赖规则缺口、镜像无验收、不做范围不清、验证方式不具体）；第二轮剩术语表与 NFR-SEC-002 措辞；第三轮修正后批准。
- **设计决策**：进入内核的身份由"短期签名令牌"改为"不透明会话凭据"（ADR-0010、arc42 8.2、术语表、NFR-SEC-002）——挂载头在建会话时固定，无法续签；凭据按调用查当前上下文，可即时吊销。
- **流程偏离（如实记录）**：`packages/kernel-port`、`packages/runtime-launcher` 在规格批准前已起草（审查期间并行）。批准后按最终规格复核：kernel-port 的 profile 不含工具白名单、驱动无权限处理器，与批准版本一致；runtime-launcher 按审查意见补了环境变量白名单。今后严格先批准后编码。

## 2026-11-13 · 阶段 1 实验完成（1.0–1.6）

- **驱动协议改定为 ACP**（ADR-0011）：安装版本支持按会话 MCP 请求头、按会话选模型、取消、关闭、恢复。npm 页面 README 过时，以安装版本实测为准。
- **令牌传递不需要上下文插件**（ADR-0010）：ACP `session/new` 按会话挂载工具总线并带身份头；V1 两并发会话各以自身身份到达 PEP，模型请求中无令牌。
- **偏离原方案**：DSH 进程内子 agent 不继承会话 MCP → executor 改由古灵托管的关联会话承担（ADR-0012，V2b 通过）；人在回路改为工具总线异步处理（ADR-0013）；空间实例启动基线（ADR-0014，V4 通过）。
- **安全发现**：DSH 默认读宿主 `~/.agents/skills`；未配置标记时 AGENTS.md 向上读到 `.git` 所在目录（实验中读到了本仓库 CLAUDE.md）；macOS 上本地写工具未经审批写出工作区；会读启动目录 `.env`。全部由 ADR-0014 基线处理。
- **V5**：40 并发全部成功，p95 960 ms，RSS ≈ 400 MB → 默认每实例并发上限 28（NFR-PERF-004）。
- **脚本化模型**：按整回合读取用户消息；指令参数按 JSON 结构解析以支持嵌套。
- **流程**：一次提交在 lint 失败时仍执行了（管道退出码取自 tail），已用 amend 修正；此后脚本使用 `set -o pipefail`。

## 2026-11-13 · 阶段 0 完成

- **0.1b 完成**：compose 骨架（postgres+pgvector、valkey、seaweedfs、openbao dev、nginx edge），网络 edge / app / kernel(internal) / egress；`pnpm stack:*` 由 `tools/stack` 封装，首次运行生成随机密钥到 `deploy/compose/.env`（0600，不提交），SeaweedFS S3 配置生成到 `.generated/`。从干净数据卷 `stack:up` + `stack:smoke` 5 项通过；core 内存约 110 MB。
- **修复**：postgres 初始化脚本缺执行权限导致应用角色未创建；SeaweedFS 健康检查改为探测 S3 端口（S3 网关晚于 master 启动）；`.env` 已存在时权限未收紧。
- **文档批准**：docs-consistency-reviewer 第一轮不批准（9 条必须修改：NFR 未挂路线图、路线图缺 REQ、kernel 网络缺 server、未定义角色"空间管理员"、缺基础设施构件与多环境、驱动协议定稿步骤不一致、ADR 引用错误、方案版本号、3 条验收标准不可测），全部修改后第二轮批准。
- **0.6 完成**：docs-gate 新增需求 ↔ 路线图追溯检查（支持 `REQ-KER-002/005` 与 `NFR-PERF-*` 缩写）与 ADR 索引双向检查。Spectral、tbls 随第一个接口 / 迁移接入（2.1、2.2）。
- **偏离**：项目级子 agent 在创建它的会话里不可用，本会话以通用 agent 加载 `.claude/agents/*.md` 规则执行审查；新会话可直接使用。

## 2026-11-13 · 阶段 0 启动

- **0.1 完成**：独立 git 仓库（位于上级 gupo 仓库目录内，上级仓库未改动）；pnpm 12 工作区；TypeScript 6.0.3（7.0 原生版无 JS API，周边工具未适配）；Node 24 直接运行 `.ts`；oxlint、dependency-cruiser（内核隔离等 6 条规则）、Vitest（unit / contract / isolation 三个项目）；docs-gate 断链检查。
- **决策**：供应链防护 `minimumReleaseAge: 3 天`，但 `@deepseek-ai/*`、`@agentclientprotocol/*` 例外（要跟踪最新内核）。
- **决策**：DSH 锁定 `0.2.2-rc.1`（npm latest），`0.2.2-rc.2`（next）作为升级演练目标。
- **决策**：中文全文检索改为应用侧 jieba 分词 + `simple` tsvector，不编译 zhparser（ADR-0007）。
- **决策**：C4 图使用 Mermaid（零工具依赖、可在任何 Markdown 渲染），不引入 LikeC4。
- **环境**：Docker Hub 可直连（较慢），DaoCloud 镜像不通；npm 源为阿里云镜像。宿主机 Ollama 可用：qwen2.5:7b、bge-large 等。无 DeepSeek API key → "云端"路由由 Ollama 承接但仍经 EgressGuard。
- **0.2–0.5 完成**：CLAUDE.md、钩子、7 个命令、3 个审查子 agent；文档骨架与模板；arc42 12 章 + 11 个 ADR（0010、0011 待阶段 1 实验定稿）；PRD 9 份、NFR；路线图。
- **自主批准说明**：用户授权全托管，文档状态写 `approved (autonomous, 日期)`。
