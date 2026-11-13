---
status: accepted
date: 2026-11-13
related: [REQ-KER-005, REQ-SES-005, NFR-PRIV-002]
---

# ADR-0014 空间实例启动基线

## 背景
实验 V4 与 DSH 文档表明：patch 层整体替换、可被后续层重新开启；`--patch` 是最后一层；DSH 会读取宿主 `~/.agents/skills`、`$DSH_HOME/AGENTS.md`、启动目录 `.env`、`$DSH_HOME/.credentials.yaml`；AGENTS.md 的项目根由 `projectRootMarkers` 决定，默认 `.git`，会一路向上读到含 `.git` 的目录。

## 考虑过的方案
1. **在 profile 的 cordis.patch.yml 中关闭能力**：可被 `--patch` 层重新开启。
2. **安全层作为 runtime-host 传入的最后一个 `--patch`，并隔离进程环境**。

## 决策
选方案 2。kernel-dsh 把安全基线编译进启动计划，runtime-host 只按计划执行，不理解其内容。每个空间实例：
- 安全 patch 永远是最后一层：禁用本地执行 / 文件 / 网络 / 技能 / 子 agent / 目标 / DeepSeek 官方外联 / 插件管理工具行；`agent-instructions` 配置为 `maxBytes: 65536`、`projectRootMarkers: ['.guling-root']`、`instructionFileCandidates: ['AGENTS.md']`、`localInstructionFileCandidates: []`。
- 进程环境：独立 `HOME`、独立 `DSH_AGENTS_HOME`（空）、`DSH_TELEMETRY_DISABLED=1`、只注入模型网关凭据；启动目录为空目录。
- 工作目录树 `/data/ws/<tenant>/<space>/<user>`，租户目录放 `.guling-root` 标记。
- 契约测试以 `--dump-config` 断言最终组合，并断言模型可见工具 ⊆ 白名单（古灵 MCP 工具 + MCP 资源读取 + todo / goal 只读类）。
- patch 整体替换行配置：profile 编译器必须从方言提供的行默认配置合并，不能只写差异字段。

## 后果
- 正面：V4 实测——模型只见白名单工具；三级 AGENTS.md 按用户隔离；宿主技能不可见；前置层重新开启 bash 无效。
- 负面：方言需维护被禁用行清单与行默认配置；DSH 新增工具行默认会出现在模型可见工具中，必须由契约测试的白名单断言发现。

## 验证方式
`experiments/src/v4-baseline.ts`；kernel-contract 中的"不安全能力不可开启"与"工具白名单"用例。
