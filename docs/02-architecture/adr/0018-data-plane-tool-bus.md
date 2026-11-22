---
status: accepted
date: 2026-11-14
related: [REQ-DP-001, REQ-DP-002, REQ-DP-003, REQ-DP-008, REQ-TEN-006, REQ-APR-001, REQ-APR-002, REQ-APR-003, NFR-SEC-003, ADR-0006, ADR-0010, ADR-0013, ADR-0016]
---

# ADR-0018 数据平面工具总线：连接器清单、服务令牌转调与监听隔离

## 背景

步骤 3.1 把 `guling` 挂载从 server 的临时 `/mcp`（规格 004）移到独立进程 data-plane（ADR-0006）。需要决定四件事：

1. 连接器如何向总线声明工具的读写类别与数据级别（PDP 的输入）；
2. 需要会话事件流与会话队列的动作（`ask_user`、写操作转审批、时间线中的判定）如何从 data-plane 到达 server——会话事件订阅与会话队列都在 server 进程内存中；
3. 总线如何把调用者上下文交给连接器（行过滤只有连接器能做：责任关系来自业务系统，REQ-TEN-006）；
4. R13：server 同时在 app 与 kernel 网络上，kernel 网络上的实例可直接访问 `/api`；data-plane 也会同时在两个网络上。

## 决策驱动因素

- 失败即拒绝（NFR-SEC-003）：凭据、PDP、审计任一不可用即拒绝。
- 内核与连接器都不被信任：连接器只能看到经 PEP 判定后的调用，内核只能看到经裁剪的结果。
- 简单优先：不新增中间件（消息队列、服务网格）。

## 考虑过的方案

**连接器清单**
1. 总线配置文件中逐个工具登记类别与级别：与连接器代码分离，容易漂移。
2. **MCP 工具定义的 `_meta.guling` 字段**（选定）：连接器用 mcp-kit 注册工具时声明 `kind`（read / write）、`level`（L0–L3）与按字段的级别；总线启动时（及定期）经 `tools/list` 读取。未声明 `_meta.guling` 的工具一律不暴露（失败即拒绝）。

**data-plane → server**
1. data-plane 直接使用 core 的 ApprovalService 与 EventLog 写数据库：事件不会到达 server 进程内的 SSE 订阅者，待办答复也无法进入 server 的会话队列。
2. 引入消息队列 / PostgreSQL `LISTEN/NOTIFY`：新组件或新的跨进程语义。
3. **server 内部接口 + 服务令牌**（选定）：server 另开只在 app 网络监听的内部端口，接口 `POST /internal/v1/approvals`（提问与写操作待办）与 `POST /internal/v1/events`（时间线中的 PEP 判定）；data-plane 以 Ed25519 服务令牌（`aud: guling-server`、`sub: data-plane`，步骤 2.3）调用。写操作获批后，server 以服务令牌（`aud: guling-data-plane`）调用 data-plane 内部接口执行。

**总线 → 连接器**
1. 原样转发会话凭据：连接器就能冒充会话调用其他工具。
2. **每次调用签发短期服务令牌**（选定）：`aud` 为连接器名、`sub` 为 data-plane、`typ` 为 `connector`，声明租户、空间、成员、会话、用途、数据范围与工具名，有效期 60 秒；mcp-kit 中间件校验后把上下文交给工具处理函数。读取工具清单用 `typ: catalog` 的令牌，不能调用工具。所有服务令牌都校验 `aud`、`sub`、`typ` 三者；内部接口用 `typ: internal`；连接器名不能以 `guling` 开头（受众冒用）。

**监听隔离（R13）**
1. 每个进程只监听 0.0.0.0：kernel 网络上的实例可达全部端口。
2. **按网络绑定地址**（选定）：compose 为 server 与 data-plane 在各网络上分配固定地址；server 的 `/api` 与内部端口只绑定 app 网络地址；data-plane 的 MCP 端口只绑定 kernel 网络地址，内部端口只绑定 app 网络地址。kernel 网络上的实例只能到达 data-plane 的 MCP 端口（与 runtime-host、模型后端）。

## 决策

按上表选定方案。PEP 流水线：凭据校验 → 工具目录 → PDP（白名单、用途 × 数据级别、读写类别）→ 审计与动作（判定已知的拒绝 / 转审批先审计后转调；连接器读调用在结果裁剪后审计，审计失败结果作废）→ 字段裁剪（按路径，文本只由裁剪后的结构化结果生成）→ 输入防护（步骤 3.5 接入，本步为直通）→ 判定事件（尽力而为，审计才是记录）。实体句柄化在步骤 3.3 接入裁剪之后。

对 ADR-0013 的细化：`needs_approval` 返回结构化结果 `{ status: "pending_approval", approvalId }`；审批通过后由 data-plane 执行，执行在同一事务中领取并写"开始执行"审计（失败即不执行），结束审计走 ADR-0016 例外（副作用已发生）。

## 后果

- 正面：server 的 `/api` 不再对 kernel 网络开放（R13 消除）；连接器无法冒充会话；工具清单与代码在一处。
- 负面 / 代价：
  - server 与 data-plane 之间多了两组内部接口（OpenAPI 登记、服务令牌密钥分发）；
  - 每次工具调用一次数据库审计写入（NFR-PERF-002 的基准测试覆盖）；
  - 固定地址依赖 compose 网络配置，服务之间必须用固定地址（同在两个网络上的服务名可能解析到没有监听的地址）；Kubernetes 形态以 NetworkPolicy 达到同样效果（4.6）。
  - 残余风险 R17：服务令牌在 app 网络上明文传输、有效期内可重放（写执行接口要求一次性 `jti`，其余接口不要求）；不可信的连接器也在 app 网络上（注：步骤 3.2 起 compose 中的连接器改在内部网络 `connectors`，只与 data-plane 相连，见规格 011；data-plane ↔ server 的令牌仍在 app 网络上明文传输）。4.6 以 mTLS / NetworkPolicy 消除。

- 注（步骤 3.3，规格 012 / ADR-0019）：句柄化与字段裁剪在同一遍历中完成；调用连接器之前先解析声明参数中的句柄。
- 注（步骤 4.2，规格 017 / ADR-0022）：PDP 成为同步函数端口（`ToolBusService` 的 `pdp` 选项只供故障注入测试，生产组合根不注入，使用 `rulePdp`）；策略为版本化的声明式数据 `ACCESS_POLICY`；PDP 输出判定、允许级别、数据范围义务与策略版本，PEP 校验输出取值与范围一致性，越界即拒绝；连接器服务令牌的 `scope` 取自判定；`auth_tool_context`（迁移 0015 重建）合并有效临时授权与紧急访问，仍为一次查询。

## 验证方式

PEP 每种判定的单测与故障注入（凭据、PDP、审计、server 不可用即拒绝）；隔离测试：跨会话、跨租户、白名单外工具、研究用途访问 L2；冒烟：runtime-dsh 容器访问 server `/api` 与 data-plane 内部端口失败；基准测试 NFR-PERF-002。

## 补充（2026-11-16，ADR-0041，规格 036，步骤 6.2 实施）

- 本 ADR 按 [ADR-0041](0041-agent-factory-per-session-presets.md)"对既有 ADR 的修订"中 ADR-0018 一条修订，随规格 036 实施生效；推迟到所属步骤恢复时生效的部分除外。

## 修订（ADR-0043，规格 038，2026-11-16）

- data-plane 在 `kernel-np` 上另有一个 MCP 监听器并核对监听类别与实例类别；只出站接入 `plugin-*` 与监督网络；插件目录（作用范围、规则、清单杂凑）、RPC 禁止重定向与按流字节上限（全部连接器）、参数与结果检查、移出确认、试跑白名单输入（规格 038 第 5 节）。

## 修订（ADR-0044 / ADR-0046，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0046](0046-data-plugins-and-data-gateway.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.1、9.6 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：数据平面的 MCP 监听经中继接入个人实例并核对中继标注；来自个人实例与创作实例的全部工具总线调用按允许清单做回合门控（在 ToolBusService 中按凭据的会话执行，回合外只接受 `initialize`、`notifications/initialized`、`tools/list`、`ping`）、按会话限速，并在每次调用时核对 `egress-flag-stale`。
- ADR-0046：工具目录增加"数据插件的提供方声明 + 租户管理员确认"作为来源（未声明即不暴露的规则不变）；数据平面新增按安装挂载的 MCP 端点（数据网关）与对数据插件运行器的转调；会话级 MCP 可以挂载多个具名服务器（与组合包中被停用的原行同名）。

## 注记（规格 044，步骤 9.6 实施，2026-11-21）

- 数据挂载入口为个人监听上的 `/mcp/i/<实例>/d/<挂载 id>`（运行时宿主中继按确切路径列表放行；创作监听 403 `data-not-in-authoring`）。
- 按会话限速覆盖个人与创作实例的全部工具调用（Valkey 用户 `dgate`，键 `dg:*`）；拒绝风暴节流（同一原因每窗口只审计第一条）与汇总行（`suppressed`）；每次数据调用先写意图行 `data.calling`，失败即不调用，结果行 `data.called`。
- 回合外的数据挂载 `tools/call` 在传输层回合门控被拒，并以 `outside-turn` 经上述节流写审计。

## 补充（2026-11-22，步骤 4.8，规格 027，ADR-0032）

> 步骤 4.8（规格 027，ADR-0032）起：`CONNECTORS` 条目可声明 `statistical: true`，该连接器的 L0 工具只收录部署清单 `l0Tools` 中列出的，L1 工具必须声明 `_meta.guling.aggregate`（含 `grid`），PEP 在裁剪前复核格表大小、取值域、键名、最小格与取整，不满足即拒绝，并在数据库中执行每日上限；`_meta.guling.revision` 进审计；连接器服务令牌增加 `level`（mcp-kit 缺失即拒绝）；连接器可在 `ToolFailure` 中给出错误码（`tool.called` 的 `connectorError`，错误文本不进审计），统计型连接器另报告 `sourceRole`，越级即拒绝。
>
> 另（规格 027 AC17 审查修订 M9）：统计型连接器的工具只对个人实例、生产空间实例（非试跑、非评测）与执行者实例的会话可用；其他实例（创作、试跑池、评测、实例类别缺失或未知）不在 `tools/list`，调用拒绝（原因 `statistical-nonprod`）。评测标记来自 `auth_tool_context.instance_evaluation`（迁移 0037），缺失即按评测处理。统计型连接器的错误文本不进入模型：总线按错误码给固定文本，未知或缺失的码为“工具暂不可用”；未声明的参数一律拒绝（`lake-invalid`）。
