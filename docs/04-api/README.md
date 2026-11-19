# 接口文档

| 文件 | 内容 | 消费方 |
|---|---|---|
| `openapi/internal.yaml` | 工作台、控制台使用的接口 | apps/workbench、Web 应用的管理控制台（apps/workbench/src/console） |
| `openapi/authoring.yaml` | 工作台的对话内创作与发布接口（`/api/authoring/*`：创作会话、试用与草稿、提交到市场、审核人试用；规格 043）。认证与错误约定同 `internal.yaml` | apps/workbench |
| `openapi/public.yaml` | 开放 API | 第三方集成、生成的 SDK |
| `openapi/runtime-host.yaml` | runtime-host 内部接口：创建 / 列出 / 删除实例、原地重启（`restartInstance`，规格 009）、stdio 中继 | server 的运行时池（经 runtime-launcher） |
| `openapi/model-gateway.yaml` | 模型网关（OpenAI 兼容）：`/v1/models`、`/v1/chat/completions`；实例绑定凭据、按目录路由、出域判定（规格 013） | 内核实例（DSH 的 OpenAI 兼容 provider） |
| `openapi/server-internal.yaml` | server 内部接口：创建待办（幂等）、撤销待办、时间线中的 PEP 判定（规格 010） | data-plane |
| `openapi/data-plane-internal.yaml` | data-plane 内部接口：执行已获批的写操作（一次性令牌，规格 010）；插件目录刷新与运行容器移出（规格 038） | server |
| `openapi/plugin-runner.yaml` | 插件运行容器：控制接口（状态、加载、回收）与 MCP 端点（规格 038，ADR-0043） | server（控制）、data-plane（MCP） |
| `openapi/plugin-supervisor.yaml` | 外部监督进程：`/v1/verify` 返回 `Verdict`（规格 038 第 3a 节，与规格 034 同形） | server、data-plane |
| `asyncapi/session-events.yaml` | 标准化 agent 事件流（SSE） | 工作台、审计 |
| [`mcp/guling-tools.md`](mcp/guling-tools.md) | `guling` 挂载的 MCP 工具（名称、参数、输出、错误） | 内核 |
| `kernel/README.md` | 内核五接口在 kernel-port 中的定义 | kernel-dsh |

规则：接口先改 YAML，再运行 `pnpm gen:contracts` 生成 `packages/contracts`；每个操作用 `x-req` 标注需求编号；错误统一结构 `{ code, message, details?, traceId }`。
