# 接口文档

| 文件 | 内容 | 消费方 |
|---|---|---|
| `openapi/internal.yaml` | 工作台、控制台使用的接口 | apps/workbench、apps/console |
| `openapi/public.yaml` | 开放 API | 第三方集成、生成的 SDK |
| `asyncapi/session-events.yaml` | 标准化 agent 事件流（SSE） | 工作台、审计 |
| `mcp/*.json` | MCP 工具清单与参数 Schema | 内核、连接器 |
| `kernel/README.md` | 内核五接口在 kernel-port 中的定义 | kernel-dsh |

规则：接口先改 YAML，再运行 `pnpm gen:contracts` 生成 `packages/contracts`；每个操作用 `x-req` 标注需求编号；错误统一结构 `{ code, message, details?, traceId }`。
