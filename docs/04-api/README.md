# 接口文档

| 文件 | 内容 | 消费方 |
|---|---|---|
| `openapi/internal.yaml` | 工作台、控制台使用的接口（含句柄显示 `POST /api/sessions/{id}/handle-reveals`、`POST /api/approvals/{id}/handle-reveals`，tag `handles`，规格 023） | apps/workbench、Web 应用的管理控制台（apps/workbench/src/console） |
| `openapi/authoring.yaml` | 工作台的对话内创作与发布接口（`/api/authoring/*`：创作会话、试用与草稿、提交到市场、审核人试用；规格 043）。认证与错误约定同 `internal.yaml` | apps/workbench |
| `openapi/admin-console.yaml` | 管理控制台补充的只读接口：安装列表、数据插件的空间视图（规格 045）。认证与错误约定同 `internal.yaml` | 管理控制台（apps/workbench/src/console） |
| `openapi/public.yaml` | 开放 API | 第三方集成、生成的 SDK |
| `openapi/runtime-host.yaml` | runtime-host 内部接口：创建 / 列出 / 删除实例、原地重启（`restartInstance`，规格 009）、stdio 中继；执行者宿主的工作目录接口 `/executor-work/*`（规格 024） | server 的运行时池（经 runtime-launcher） |
| `openapi/model-gateway.yaml` | 模型网关（OpenAI 兼容）：`/v1/models`、`/v1/chat/completions`；实例绑定凭据、按目录路由、出域判定（规格 013） | 内核实例（DSH 的 OpenAI 兼容 provider） |
| `openapi/server-internal.yaml` | server 内部接口：创建待办（幂等）、撤销待办、时间线中的 PEP 判定（规格 010）；创建执行者 `createExecutor`（规格 024） | data-plane |
| `openapi/data-plane-internal.yaml` | data-plane 内部接口：执行已获批的写操作（一次性令牌，规格 010）；插件目录刷新与运行容器移出（规格 038）；句柄显示 `POST /internal/v1/handles/reveal`（`act: handle-reveal` 令牌，规格 023）；执行者结果封装、丢弃台账（规格 024） | server |
| `openapi/plugin-runner.yaml` | 插件运行容器：控制接口（状态、加载、回收）与 MCP 端点（规格 038，ADR-0043） | server（控制）、data-plane（MCP） |
| `openapi/plugin-supervisor.yaml` | 外部监督进程：`/v1/verify` 返回 `Verdict`（规格 038 第 3a 节，与规格 034 同形；规格 044 起含数据类别的字段含义与可选 `sandboxCgroups`） | server、data-plane |
| `openapi/data-gateway.yaml` | 数据插件与数据网关的管理接口（允许清单、数据源、绑定、工具确认、角色收窄、重新启动）与会话的数据证据；数据挂载（MCP）在文件说明中描述（规格 044）。认证与错误约定同 `internal.yaml` | apps/workbench、控制台（9.7） |
| `openapi/data-plugin-runner.yaml` | 数据插件运行器（插件运行容器的 `data` 类别）：状态、解析、安装、数据沙箱、工具清单与调用（规格 044，mTLS） | server（编排）、data-plane（调用） |
| `asyncapi/session-events.yaml` | 标准化 agent 事件流（SSE） | 工作台、审计 |
| [`mcp/guling-tools.md`](mcp/guling-tools.md) | `guling` 挂载的 MCP 工具（名称、参数、输出、错误） | 内核 |
| `kernel/README.md` | 内核五接口在 kernel-port 中的定义 | kernel-dsh |

规则：接口先改 YAML，再运行 `pnpm gen:contracts` 生成 `packages/contracts`；每个操作用 `x-req` 标注需求编号；各文档中 `/api/admin/*`、`/api/platform/*`、`/api/space-grants*`、`/api/instructions/*` 下的每个操作另用 `x-authz` 列出处理器与用例经过的 `authz` 动作（无授权动作的写 `[]`；规格 048，隔离测试由它推导平台管理员被拒的接口集合，缺标记即失败）；错误统一结构 `{ code, message, details?, traceId }`。
