# 内核技术验证（阶段 1）

对真实 DSH（`@deepseek-ai/dsh@0.2.2-rc.1`，ACP 驱动）运行的实验脚本。每个脚本输出 `results/<名称>.json` 并以退出码表示是否通过；结论写入对应 ADR。本目录代码不进入产品。

| 实验 | 脚本 | 问题 | 结论 |
|---|---|---|---|
| V1 | `src/v1-token.ts` | 上下文令牌能否按会话穿过 DSH 到达 PEP，且模型看不到 | 通过：ACP 按会话 HTTP MCP 请求头（ADR-0010） |
| V2 | `src/v2-models.ts` | 双模型分工、子 agent 令牌继承 | 待运行 |
| V3 | `src/v3-approval.ts` | 外部应答权限请求与提问 | 待运行 |
| V4 | `src/v4-baseline.ts` | cwd / AGENTS.md 隔离、不安全能力关闭 | 待运行 |
| V5 | `src/v5-concurrency.ts` | 单实例并发基线 | 待运行 |

运行：`node experiments/src/v1-token.ts`（自动启动脚本化模型、桩 MCP 与 DSH，无需 API key）。

公共部件：`src/acp-harness.ts`（ACP 客户端）、`src/stub-mcp.ts`（记录身份头的桩 MCP）、`src/common.ts`（provider patch 与实验环境）。

## 观察到的安全事项

- DSH 默认的 `skill-filesystem` 会读取宿主用户目录 `~/.agents/skills`：空间实例必须以独立 `HOME` 启动并关闭文件系统技能（REQ-KER-005）。
