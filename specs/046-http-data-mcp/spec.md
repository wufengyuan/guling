---
status: approved (autonomous, 2026-11-21)
spec: 046-http-data-mcp
requirements: [REQ-DP-009, REQ-DP-010, NFR-SEC-008, NFR-SEC-009, REQ-PLG-001, REQ-CH-008]
roadmap-step: 9.6a
---

# HTTP（Streamable HTTP）数据 MCP 服务器：在数据沙箱内运行、经沙箱内回环与隧道由运行器访问，与 stdio 相同的凭据、回显、结果处理、审计、限速、回合门控与证据

## 目标

规格 044（步骤 9.6）只支持 stdio 数据 MCP 服务器；声明 `transport: http` 的数据插件入库即拒绝 `data-transport-unsupported`（规格 044 协调者决定 1、"不做"第 1 条、R139）。DSH 官方 MCP 模板（`dsh-agent-preset` 的 `templates/mcp`）只生成一条 `transport: streamable-http`、`url: http://127.0.0.1:3000/mcp` 的纯数据行（PX-E9），按官方模板制作的数据插件因此不能作为数据插件安装。

步骤 9.6a 让**数据 MCP 服务器是 Streamable HTTP 服务器**的数据插件可以入库、安装并经数据网关调用，保证与 stdio 完全相同：

1. 服务器进程与 stdio 一样，由数据插件运行器只按数据声明的启动定义在**无网络的 gVisor 数据沙箱**中启动（从不求值组合包里的行）；它在沙箱回环 `127.0.0.1:<声明端口>` 上监听。
2. 运行器（沙箱外，受信）经**运行器自有的 Unix 套接字隧道**与沙箱内的回环连接访问它：沙箱进程 1（`data-init`）只做字节转发，全部 HTTP 层的检查（端点、重定向、大小、SSE、会话 id、时限、回显）都在运行器中执行。
3. 凭据仍只经文件描述符 3 交给 `data-init`、进入服务器进程环境（规格 044 AC8）；**HTTP 请求中从不携带凭据**。
4. 运行器交回数据平面的仍是同一个受限的 `CallToolResult`（`data-plugin-runner.yaml` 的 `/call`），因此数据网关的回合门控、按会话限速、PEP、句柄、结果处理、意图行与结果行审计、证据完全不变。
5. stdio 路径不变（代码路径、OCI 规格与命令行逐字节不变，回归测试锁定）。

完成标准（路线图 9.6a）：**以 DSH 官方 MCP 模板生成的 HTTP 数据插件可作为数据插件安装并经数据网关返回结果并审计；URL 约束（元数据、回环、数字主机名、DNS 重绑定、重定向）与凭据请求头的测试全部被拒；R139 关闭**——对应关系见下表，由 AC1–AC13 的测试验证。

| 路线图完成标准 | 本规格的落实 | AC |
|---|---|---|
| 官方模板生成的 HTTP 数据插件可安装、经数据网关返回结果并审计 | 合成样例 `synth-data-http` 由官方模板行加内置模块实现的服务器构成；冒烟与全栈测试 | AC1、AC11、AC12 |
| URL 约束：元数据、回环、数字主机名 | 声明里没有 URL 与主机名：端点只是 `{ port, path }`，主机恒为数据沙箱自己的回环；任何 URL 或主机写法入库即拒绝；运行器只经本沙箱的隧道连接，连不到运行器所在主机的回环、元数据地址或任何其他地址 | AC1、AC2 |
| URL 约束：DNS 重绑定 | HTTP 路径上没有任何名称解析（静态检查 + 解析替身计数为 0）；数据源仍按规格 044 钉住地址 | AC2 |
| URL 约束：重定向 | 任何 3xx 即拒绝，从不读取 `Location`，从不发出第二个请求 | AC4 |
| 凭据请求头 | 声明不能以请求头接收凭据；运行器的请求头是固定集合，不含凭据、令牌或租户信息；响应头与 SSE 原文同样做回显检查 | AC1、AC8 |
| R139 关闭 | R139 中"HTTP 数据 MCP 服务器"一项关闭；写工具、`claims` 后置过滤、执行者与 L3 仍按规格 044 推迟（需要同步的文档第 7 项拆分 R139） | — |

架构依据：

- [ADR-0046](../../docs/02-architecture/adr/0046-data-plugins-and-data-gateway.md)（"只支持静态的服务器定义"、HTTP 数据 MCP 服务器与 M4、"结果中的凭据"；本规格**修订** M4 的部署形态，见规格决定 1 与需要同步的文档第 3 项）；
- [ADR-0044](../../docs/02-architecture/adr/0044-personal-instances-gvisor-network-boundary.md)（gVisor、`--network=none`、`--host-uds=open`）、[ADR-0043](../../docs/02-architecture/adr/0043-connector-plugins-runner-and-trial-host.md)（插件运行容器形态）、[ADR-0045](../../docs/02-architecture/adr/0045-personal-instance-capabilities-and-profile-preparation.md)（最后一层 patch 停用数据行）、[ADR-0018](../../docs/02-architecture/adr/0018-data-plane-tool-bus.md)（工具总线）；
- [规格 044](../044-data-plugins/spec.md)（全部；本规格只扩展传输，其余 AC 原样适用）、[规格 040](../040-personal-capabilities/spec.md)（`mcp-http` 兼容样例）；
- 实验：[`experiments/px-gates-b`](../../experiments/px-gates-b/README.md)（PX-E9：官方模板只有一条 `streamable-http` 行）、[`experiments/dsh-plugins`](../../experiments/dsh-plugins/README.md)（MCP 客户端行形态）。

## 术语

- **HTTP 数据服务器**：数据声明中 `transport: "http"` 的数据 MCP 服务器；按启动定义在数据沙箱中启动，在沙箱回环 `127.0.0.1:<http.port>` 上提供 MCP Streamable HTTP 端点 `<http.path>`。
- **端点**：声明中的 `http: { port, path }`。没有 URL、主机名、协议或请求头字段。
- **隧道**：运行器为每个 HTTP 数据沙箱新建、只读绑定挂载到沙箱 `/run/mcp/` 的 Unix 套接字监听 `t.sock`。`data-init` 向它拨入连接；每条拨入连接承载运行器的**一次** HTTP 交换，`data-init` 把它与一条新建的 `127.0.0.1:<http.port>` TCP 连接双向拼接。
- **HTTP 桥**：运行器中与 stdio 桥（`stdio-bridge.ts`）接口相同的 `HttpBridge`（`initialize`、`listTools`、`call`）：MCP Streamable HTTP 客户端的受限实现。
- **会话 id**：服务器在 `initialize` 响应头 `Mcp-Session-Id` 中给出的值；只在运行器内存中，与该沙箱的生命期绑定。

## 承接清单

| 来源 | 内容 | 本规格的处理 |
|---|---|---|
| 规格 044"不做"第 1 条、协调者决定 1、R139 | HTTP 数据 MCP 服务器入库即拒绝 | AC1–AC13 |
| ADR-0046"开发阶段接受的前提与待办"——未覆盖项 M4 | HTTP 数据 MCP 服务器与其 URL 约束、凭据请求头 | AC1、AC2、AC4、AC8；M4 的部署形态改为沙箱内（规格决定 1） |
| REQ-DP-010 第 6 条 | 禁止重定向，字节、时间与并发上限；HTTP 数据服务器的 URL 只有协议与路径取自声明、主机与端口须是已钉住的数据源 | 重定向与上限见 AC4–AC9；"主机与端口"一句的前提是远端服务器，本规格的服务器在沙箱内、主机恒为沙箱回环（规格决定 1，需要同步的文档第 4 项登记 PRD 注记） |
| NFR-SEC-008 第 2、3、4 条（数据插件运行器部分） | 凭据经结果、stderr 带出；连到钉住地址以外，含 DNS 重绑定、数字式主机名、重定向；沙箱内创建或连接未挂载的套接字 | AC8、AC2、AC4、AC3、AC13 |
| NFR-SEC-009 | 数据网关调用 100% 审计 | AC10（网关路径不变，以 HTTP 样例全栈复测） |
| REQ-PLG-001 | 兼容性：同一插件在单机 DSH 与古灵中模型可见工具名相同 | AC12 |
| 本规格 T001 发现（2026-11-21 起草时核对） | 方言 `v0_2_2.ts` 的 `mcpRows.transports` 为 `{ stdio, http }`，而 DSH MCP 客户端文档与官方模板的拼写是 `streamable-http`——官方模板行现被提取为 `transport: 'unknown'` | AC1（方言映射以 T001 E1 实测为准修正） |

## 现状盘点（2026-11-21，提交 6ae1ac4）

- **声明**（`packages/core/src/data-plugins/declaration.ts`）：`transport` 只接受 `stdio`；任一服务器为 `http` 即整份声明 `data-transport-unsupported`；`decideDataIntake` 要求行的传输为 `stdio`。
- **方言**（`packages/kernel-dsh/src/dialects/v0_2_2.ts`）：`mcpRows.transports = { stdio: 'stdio', http: 'http' }`；`streamable-http` 映射为 `unknown`。rc.2 方言没有 `mcpRows`（规格 044 代码审查 L5，随 9.5a）。
- **运行器**（`apps/plugin-runner/src/data/`）：`SandboxManager` 以 `StdioBridge` 经沙箱 stdio 讲 JSON-RPC（协议版本 `2025-06-18`、每行 ≤ 1 MiB、并发 ≤ 4、30 s、回显检查原始行与解码后的字符串）；`specProblem` 不拒绝未知键；`data-init.ts` 建立数据源转发、读 fd 3、以 stdio 启动服务器、丢弃 stderr；`/v1/state` 不报告支持的传输。沙箱根有空挂载点 `/run/ds`，没有 `/run/mcp`。
- **数据平面、数据网关、server 的会话挂载、数据库**：与传输无关（运行器交回同一个受限结果）。`data_declaration` 存规范化后的声明（`jsonb`，无传输约束），`mcp_servers` 的 `transport` 只是端口枚举。
- **静态分类**（`packages/core/src/dsh-plugins/classify.ts:85`，ADR-0047）：只把 `transport` 为 `http`（不区分大小写）的 MCP 行视为非可执行的远端行；`stdio` 记 `stdio-mcp`，其他拼写（含 `streamable-http`）记 `mcp-transport-unknown`（按可执行处理）。**保持不变**（文档与内核审查 3，2026-11-21）：这是失败即拒绝的方向，且数据插件本来就因包内的服务器代码而可执行。`synth-data-http` 的预期分类为**可执行**（原因含包内 JS 入口与 `mcp-transport-unknown`），T008 以单元测试锁定。分类器的拼写可能与方言的传输映射不同，列入 kernel-surface #22 的升级复核（需要同步的文档第 5 项）。
- **夹具**：`e2e/fixtures/dsh-plugins/mcp-http`（规格 040 兼容样例，`transport: http`，指向不可达的测试桩）；没有 HTTP 数据插件夹具。

## 用户故事

- 作为**插件作者**，我用 DSH 官方 MCP 模板生成插件，把自己写的 Streamable HTTP 服务器放进包里并写好 `guling-data.json`，它不用改成 stdio 就能作为数据插件提交到市场；在单机 DSH 中我先启动服务器，同一个插件同样能用。
- 作为**租户管理员**，HTTP 数据插件的安装、登记、绑定、确认与 stdio 数据插件完全一样。
- 作为**成员**，我在会话里调用 `mcp__synthh__count_by_ward`，与 stdio 数据插件的体验相同。
- 作为**合规负责人**，我要求 HTTP 数据服务器不能借 HTTP 协议的任何特性（重定向、超大响应、无尽的事件流、会话 id、请求头）绕过规格 044 的任何保证：它没有网络，拿不到额外的凭据，运行器从不按它的指示连到别处。

## 验收标准

测试名以关联的 REQ / NFR 编号开头；文件与命令见设计"验证方式"。只用合成数据。规格 044 的 AC1–AC19 对 HTTP 数据服务器原样适用，以下只写新增或改变的部分。

- **AC1 声明、入库与方言（REQ-DP-009 第 1、4 条，ADR-0046"只支持静态的服务器定义"）**：
  - `transport` 只能是 `stdio` 或 `http`（其他值 `data-declaration-invalid`）。`transport: "http"` 的服务器**必须**有 `http: { port, path }`、**不得**有其他 HTTP 字段；`transport: "stdio"` 的服务器不得有 `http`。`launch`、`env`、`sources`、`credentials`、`tools` 的规则与 stdio 完全相同（规格 044 AC1）。
  - **端点**：`port` 为 1024–65535 的整数；`path` ≤ 128 字节、以 `/` 开头、由一个或多个 `[A-Za-z0-9._~-]+` 段组成，拒绝 `.` 与 `..` 段、空段（`//`）、`%`、`?`、`#`、`\`、`:`、`@`、空白、控制 / 双向 / 零宽字符。声明中出现 `url`、`host`、`hostname`、`scheme`、`headers` 等任何其他键即 `data-declaration-invalid`（严格模式的未知键）。
  - **凭据请求头**：`credentials[]` 只有 `{ source, env }`；`header` 或任何其他键即 `data-declaration-invalid`。HTTP 数据服务器与 stdio 一样只从环境变量取凭据。
  - **入库判定**：`decideDataIntake` 要求声明的行在每个内核版本的 MCP 定义中存在、归属根包、服务器名一致，且**传输与声明一致**（`stdio` ↔ `stdio`、`http` ↔ `http`）；HTTP 服务器的行另须有字面量 URL，且**恰等于** `http://127.0.0.1:<http.port><http.path>`（安全 L9：单机 DSH 与古灵指向同一端点；`!!js` 或缺失的 URL 为 `null`，即不一致）。其余规则（同名或名称不确定的其他行即 `data-row-mismatch`）不变。`data-transport-unsupported` 不再因 `http` 产生（原因码保留给历史版本）。
  - **方言的传输拼写与 URL 键**（kernel-surface #15，协调者决定 2）：方言 `mcpRows.transports` 只登记 T001 E1 实测中 DSH 0.2.2 **接受**的拼写（E1 同时测 `streamable-http`、`http`、`sse` 与大小写变体）；DSH 文档拼写 `streamable-http` 预期映射为端口枚举 `http`，不被接受的拼写为 `unknown`。URL 的配置键（`url`）只写在方言的 `mcpRows.urlKey` 中，`mcpServersOf` 只取字面量；kernel-port 的 `McpServerDef` 因此加可选字段 `url?: string | null`（端口类型的唯一改动）。官方模板形态的行由 `mcpServersOf` 提取为 `{ transport: 'http', url: 'http://127.0.0.1:3000/mcp' }`。
  - 测试：
    - `REQ-DP-009 HTTP 数据服务器的声明须有端口与路径端点且不得有其他 HTTP 字段`（core 单元）；
    - `REQ-DP-010 HTTP 数据服务器的端点只能是沙箱回环上的端口与路径，URL、主机名、数字式主机名、元数据与 IPv6 写法一律被拒`（core 单元：`url: "http://169.254.169.254/"`、`"http://2130706433/mcp"`、`"http://0x7f.1/mcp"`、`"http://127.1/mcp"`、`"http://localhost:3000/mcp"`、`"http://[::1]:3000/mcp"`、`"http://u@127.0.0.1:3000/mcp"`、`host: "synth-pg.example.internal"`；路径 `/a/../b`、`/a//b`、`/%2e%2e/`、`/mcp?x=1`、`/mcp#f`、`/a\\b`、`/a:b`、含 U+202E 与 U+200B；端口 80、1023、65536、`"3000"`）；
    - `REQ-DP-009 HTTP 数据服务器不能以请求头接收凭据，声明中的请求头与凭据请求头被拒`（core 单元：`credentials[].header`、`http.headers`）；
    - `REQ-DP-009 入库要求声明的传输与每个内核版本的行传输一致`（core 单元：声明 `http` 而行为 `stdio`、声明 `stdio` 而行为 `http`、行为 `unknown`）；
    - `REQ-DP-009 HTTP 数据行的 URL 须恰为沙箱回环上声明的端口与路径`（core 单元：`http://localhost:3000/mcp`、`http://127.0.0.1:3001/mcp`、`http://127.0.0.1:3000/mcp/`、`https://127.0.0.1:3000/mcp`、URL 为 `null`）；
    - `REQ-DP-009 官方 MCP 模板形态的 streamable-http 行被提取为 http 传输与字面量 URL`（kernel-dsh 方言单元 + 契约：真实 `--dump-config`；方言单元另测 E1 判定不接受的拼写与大小写变体为 `unknown`）；
    - `REQ-DP-009 HTTP 数据插件经入库与参考准备被接受，stdio 数据插件的判定不变`（server 隔离）。
- **AC2 端点与连接：只经隧道、没有名称解析（REQ-DP-010 第 6 条，NFR-SEC-008 第 3 条）**：
  - 运行器的 HTTP 桥只经本沙箱的隧道建立连接：请求经 `Agent` 子类 `TunnelAgent`（其 `createConnection` 只返回取出的隧道连接）发出，**从不**以主机名或地址发起 TCP 连接、从不调用任何名称解析；请求选项中禁止出现 `agent: false`（安全 H1：Node 24 在 `agent: false` 时忽略 `createConnection`、静默连接 `localhost:80`）以及 `host`、`hostname`、`port`、`socketPath`、`lookup` 键；请求目标恒为声明的 `path`，`Host` 头恒为 `127.0.0.1:<port>`。
  - 隧道套接字只在该沙箱的工作目录中、只读绑定挂载到该沙箱；不同沙箱的隧道互不可见。
  - `SandboxSpec` 由运行器按严格模式复核（未知键即 `launch-invalid`，对 stdio 与 HTTP 同样适用）；HTTP 端点按 AC1 的同一 core 规则复核。
  - 测试：
    - `REQ-DP-010 HTTP 桥只经隧道连接、从不解析名称且请求目标与 Host 恒为声明的端口与路径`（运行器单元：在模块级替换 `net.createConnection`、`net.Socket.prototype.connect` 与 `dns.lookup`，整轮 `initialize` / `tools/list` / `tools/call` / 取消通知中调用计数为 0；记录服务器核对请求行与 `Host`）；
    - `REQ-DP-010 HTTP 桥在运行器回环上的真实监听收到的连接数为 0`（运行器单元：在运行器的 `127.0.0.1:80` 与 `127.0.0.1:<声明端口>` 上开真实监听（无权限绑定 80 时用可绑定的端口并把声明端口设为同值），完整调用后两者的连接计数均为 0）；
    - `NFR-SEC-008 HTTP 桥不做任何名称解析，DNS 重绑定无从发生`（docs-gate 静态检查，逐文件，安全 M1：`http-bridge.ts` 与 `tunnel.ts` 从 `node:net` 只导入 `createServer` 与类型，不出现 `connect`、`createConnection`（`TunnelAgent` 覆写的方法名除外，按定义位置豁免）、`node:tls`、`node:dns`、`undici`、`fetch` 与动态 `import(`，请求选项对象中不出现 `agent`、`host`、`hostname`、`port`、`socketPath`、`lookup` 键；`sandbox/data-init.ts` 只以字面量 `'127.0.0.1'` 或字面量路径 `/run/mcp/t.sock`、以 `/run/ds/` 开头的路径调用 `connect`；运行时替身测试同时保留）；
    - `REQ-DP-010 运行器以严格模式复核沙箱规格，未知键与非法端点即拒绝`（运行器单元：`url`、`host`、`headers`、多余顶层键、端口与路径越界）；
    - `NFR-SEC-008 HTTP 数据沙箱只能经中继连到钉住地址，连不到运行器、元数据地址与古灵服务`（全栈红队：HTTP 红队服务器在沙箱内的连接尝试，与规格 044 AC7 同一组目标）。
- **AC3 数据沙箱中的 HTTP 服务器与隧道（REQ-DP-009 第 4 条，NFR-SEC-008 第 4 条）**：
  - HTTP 数据沙箱与 stdio 数据沙箱使用同一 OCI 形态（只读根、`/pkg` 只读、`/etc/hosts`、`/run/ds`、CA、无网络、uid 65534、无能力、cgroup、`--host-uds=open`、无调试日志、OCI 包启动后删除），只多一个**只读**绑定挂载 `/run/mcp`（运行器为该沙箱新建的目录，只含隧道套接字）。不使用 `--host-uds=create`：沙箱内仍不能在任何宿主支撑的挂载上创建套接字。
  - `data-init`（HTTP 模式）：先建立数据源转发（同 stdio）→ 读 fd 3 后关闭 → 以 stdin、stdout、stderr 全部为 `/dev/null` 启动服务器（stdout 不是协议通道，一律丢弃不保存）→ 每 100 ms 探测 `127.0.0.1:<port>` 直到可连接（≤ 15 s，否则退出码 72，沙箱启动失败）→ 保持 `并发上限 + 1` 条拨入 `/run/mcp/t.sock` 的空闲隧道；某条隧道收到第一个字节后才连接 `127.0.0.1:<port>` 并双向拼接，任一端关闭即关闭另一端并补拨一条（补拨间隔 ≥ 50 ms）。`data-init` 不解析、不修改、不记录任何字节。
  - `data-init` 的环境与参数（安全 L6）：传给服务器的环境去掉**全部** `GULING_*` 变量，只保留 `GULING_CLAIMS_KEYS`；`GULING_LAUNCH.mode` 不是 `http`（且存在）即退出码 64；`port` 须为 1024–65535 的整数，否则退出码 64。stdio 沙箱的 `GULING_LAUNCH` 不含 `mode` 键（保持逐字节相同，AC14）。
  - 运行器的隧道监听（安全 L3）：同时持有的空闲隧道 ≤ `并发上限 + 2`，多出的拨入立即关闭并计数；非请求拨入（因空闲已满被关闭的拨入、空闲期间先发字节或自行断开的连接；合法的补拨从不被速率拒绝、从不计数——2026-11-21 实现审查 M1 修订）每秒 > 20 条且连续 10 秒即视为滥用——该沙箱标为 `exited`（原因 `tunnel-abuse`），由 server 按退避重启；空闲连接上一旦收到任何字节立即销毁；空闲连接最长保留 60 s，到期销毁（`data-init` 补拨）。每条隧道只用于一次 HTTP 交换，用后关闭。
  - 测试：
    - `REQ-DP-009 HTTP 数据沙箱只比 stdio 多一个只读的隧道挂载，其余 OCI 规格相同`（运行器单元）；
    - `REQ-DP-009 data-init 在 HTTP 模式下丢弃服务器的标准输出与标准错误，等端口可连后才拨入隧道`（运行器单元：在宿主上以替身路径运行 `data-init.ts`）；
    - `REQ-DP-009 data-init 只把 GULING_CLAIMS_KEYS 交给服务器，未知模式与非法端口即退出`（运行器单元）；
    - `REQ-DP-009 运行器只保留有限条空闲隧道，多出的拨入被关闭`（运行器单元）；
    - `NFR-SEC-008 隧道拨入持续超限即沙箱以 tunnel-abuse 退出，空闲连接收到字节或超龄即销毁`（运行器单元，假时钟）；
    - `NFR-SEC-008 HTTP 数据沙箱内不能在隧道目录或其他宿主挂载上创建套接字`（全栈红队：与规格 044 的 `createSockets` 同一探针，加上 `/run/mcp`）；
    - `REQ-DP-009 合成 HTTP 样例在真实 runsc 中经隧道就绪并列出工具`（`pnpm plugin-runner:image:check`）。
- **AC4 重定向一律拒绝（REQ-DP-010 第 6 条，NFR-SEC-008 第 3 条）**：
  - 任何 3xx 响应（含 `initialize`、`notifications/*`、`tools/list`、`tools/call` 的响应）即拒绝：先对原始头部块做回显检查（AC8，安全 L1），再不读取 `Location`、不发出后续请求、关闭隧道；`initialize` 时即沙箱启动失败，其他请求为 `bad-output`（运行器日志 `data.http-refused { reason: 'redirect' }`，不含任何头值）。
  - 测试：`REQ-DP-010 HTTP 数据服务器的任何 3xx 响应即拒绝且从不读取 Location`（运行器单元：301 / 302 / 303 / 307 / 308，`Location` 分别指向 `http://169.254.169.254/`、`http://127.0.0.1:8443/v1/state`、`http://2130706433/`、`/other`；记录服务器只收到一个请求）；`NFR-SEC-008 HTTP 数据服务器以重定向引导运行器连到元数据地址被拒`（全栈红队）。
- **AC5 请求与响应的大小上限（REQ-DP-010 第 6 条）**：
  - **请求**：只有 `POST`；请求体为单个 JSON-RPC 消息（从不发批量）、≤ 128 KiB（超出不发送，`bad-output`）。
  - **响应头**：状态行与头合计 ≤ 16 KiB、≤ 64 个字段（Node 严格解析器，`insecureHTTPParser` 关闭）；1xx 中间响应 ≤ 8 个；同时带 `Content-Length` 与 `Transfer-Encoding` 或其他解析错误即 `bad-output`。**每个**响应（1xx、3xx 与任何状态）的原始头部在据其采取任何动作之前先做回显检查（安全 L1）；带尾部字段（trailers）的响应一律 `bad-output`（尾部先做回显检查）。
  - **连接层**（安全 L2）：不注册 `connect` 监听；101 / 升级响应即 `bad-output`（2026-11-21 实现审查 L2 修订：注册 `upgrade` 监听只为立即销毁套接字并先对其头部块做回显检查，从不跟随升级）；每条拒绝路径在拒绝之前对已收到的原始字节（latin1 与 UTF-8 两种解码）做回显检查；连接在收到响应之前关闭即立即 `bad-output`。
  - **错误处理**（安全 M2）：`node:http` 与套接字的每个错误映射为固定的原因标签（`parse`、`reset`、`closed-early`、`header-overflow`、`timeout`、`other`）；从不记录错误的 `message`、`rawPacket` 或错误对象本身。解析错误带 `rawPacket` 时，先对其前 16 KiB 做回显检查（命中即 `credential-leak`），再拒绝。
  - **响应体**：`Content-Encoding` 只能缺省或 `identity`（请求带 `Accept-Encoding: identity`）；`Content-Type` 只能是 `application/json` 或 `text/event-stream`（只允许 `charset=utf-8` 参数）；正文须是合法 UTF-8。JSON 正文 ≤ 1 MiB（与 stdio 单行上限相同，超出即 413 `result-too-large`）；正文须是单个 JSON-RPC 响应对象、`id` 等于本次请求的 id——批量数组、`id` 不符、缺 `result` 与 `error` 即 `bad-output`。
  - `structuredContent` 与 stdio 一样以原始 JSON 文本交回（无损数字）。
  - 测试：`REQ-DP-010 HTTP 桥的请求只有单个 JSON-RPC 消息的 POST 且请求体不超过上限`；`REQ-DP-010 HTTP 响应头超限、编码不是 identity、类型不符或正文不是合法 UTF-8 即拒绝`；`REQ-DP-010 HTTP 响应正文超过 1 MiB 即 result-too-large 且不交回任何部分`；`REQ-DP-010 HTTP 响应为批量数组或 id 不符即拒绝`；`REQ-DP-010 HTTP 结果的 structuredContent 以原始文本交回`；`REQ-DP-010 带尾部字段、升级响应或在响应前关闭的连接即拒绝`；`NFR-SEC-008 畸形响应头中的凭据被拦截且不进入日志`（哨兵凭据放在一个解析失败的响应头中：日志中命中次数为 0，`credential-leak` 触发）（全部运行器单元）。
- **AC6 SSE 流（REQ-DP-010 第 6 条）**：
  - 运行器只处理 `POST` 响应上的事件流；**从不**发 `GET`（不开独立的服务器推送流）、从不发 `DELETE`、从不发 `Last-Event-ID`、不支持断点续传，`retry:` 字段忽略。
  - 解析按 SSE 规范（`data:` 行拼接、空行分隔事件、`:` 注释、`event:` / `id:` 字段）；每个事件的数据须是单个 JSON-RPC 消息：本次请求 id 的响应 → 结束（运行器随即关闭隧道，之后的字节不读取）；通知（如进度、日志）→ 丢弃并计数；服务器发起的请求（含 `ping`）→ 与 stdio 相同，以一个单独的 `POST` 回 JSON-RPC 错误 -32601（每个流 ≤ 8 个，再多即 `bad-output`；请求的 `id` 须是安全整数或 ≤ 128 字节的可打印 ASCII 字符串，否则 `bad-output`；应答 `POST` 须在本次调用的截止时间之内完成，安全 L4）；其他 id 的响应、批量、无法解析的数据 → `bad-output`。
  - **上限**：整个流（含注释与字段名的原始字节）≤ 1 MiB，超出即 `result-too-large`；事件 ≤ 256 个；流在给出响应前结束 → `bad-output`；时限见 AC9。
  - 测试：`REQ-DP-010 SSE 流中本次请求的响应结束读取，通知被丢弃，服务器请求以错误应答`；`REQ-DP-010 服务器请求的 id 不合规即拒绝，应答不超出调用截止时间`；`REQ-DP-010 SSE 流超过字节或事件上限、在响应前结束或含批量即拒绝`；`REQ-DP-010 运行器从不发 GET、DELETE 与 Last-Event-ID`（记录服务器）（全部运行器单元）。
- **AC7 会话 id 与协议版本（REQ-DP-010 第 6 条）**：
  - `initialize` 请求的协议版本与 stdio 相同（`2025-06-18`）；服务器回应的版本须在运行器支持的集合（`2025-06-18`、`2025-03-26`）中，否则启动失败。之后每个请求带 `MCP-Protocol-Version: <协商版本>`。
  - **会话 id**：`initialize` 响应可带 `Mcp-Session-Id`（须匹配 `^[\x21-\x7E]{1,128}$`，否则启动失败）；不带即无状态服务器，之后的请求都不带。会话 id 只在运行器内存中：从不写日志、`/v1/state`、审计或交回数据平面；之后每个请求原样带上。
  - **会话与沙箱同生命期**：之后任何响应带了**不同**的 `Mcp-Session-Id`（含无状态服务器开始给出会话 id），或带会话 id 的请求得到 404（会话失效）→ 本次请求 `sandbox-not-ready`，该沙箱标为 `exited`（`session-lost`；沙箱只记**第一个**终止原因与退出码，随后 `runsc` 进程退出不覆盖它，安全 L7），由 server 按规格 044 AC9 的退避重启（重新 `initialize`）；**从不**透明地重新初始化并重试本次调用（避免重复访问数据源）。
  - 测试：`REQ-DP-010 HTTP 会话 id 须为可见 ASCII 且不超过 128 字节，只在运行器内存中`（运行器单元：含空格、控制字符、129 字节；日志与 `/v1/state` 中搜索哨兵会话 id 为 0）；`REQ-DP-010 会话 id 改变或会话失效即沙箱退出且不重试本次调用`（运行器单元：记录服务器的 `tools/call` 计数恰为 1；随后的进程退出不覆盖 `session-lost`）；`REQ-DP-010 协议版本不在支持集合中即启动失败，之后的请求带协商版本`（运行器单元）；`REQ-DP-009 HTTP 沙箱因会话失效退出后按退避重启`（server 隔离，替身运行器）。
- **AC8 凭据与回显（NFR-SEC-008 第 2 条，ADR-0046 M2 / M4）**：
  - 凭据交付与 stdio 完全相同：运行器读 OpenBao → fd 3 → `data-init` → 服务器进程环境（规格 044 AC8）。
  - **请求头是固定集合**：`Host`、`Content-Type: application/json`、`Accept: application/json, text/event-stream`、`Accept-Encoding: identity`、`Content-Length`、`Connection: close`，`initialize` 之后加 `MCP-Protocol-Version` 与（有时）`Mcp-Session-Id`。从不带 `Authorization`、`Cookie`、数据平面的调用令牌、租户、安装、成员或会话信息；响应的 `Set-Cookie` 忽略、从不回送。
  - **回显检查**（在交回之前，命中即 502 `credential-leak`，规格 044 的第一次即停用照常）：对每个响应（含 1xx 与 3xx）的**原始头部块**（全部字段名与值，含 `Mcp-Session-Id`）与尾部字段；解析失败时的 `rawPacket` 前 16 KiB；JSON 正文的原文；事件流的**完整原始字节**（含注释、`event:`、`id:`，因此覆盖跨分块的凭据）；每个 JSON-RPC 消息解码后的全部字符串与键（同 stdio 的 `stringsOf`）；非 2xx 响应正文的前 64 KiB（只检查、从不转发）。`initialize`、`tools/list`、`tools/call`、通知回应的响应同样处理。
  - **错误不转发**：非 2xx 的 `tools/call` 一律交回 `{ isError: true, errorCode: 'server-error' }`；JSON-RPC 错误与 `isError` 的映射与 stdio 相同（只给固定错误码）。
  - 测试：`NFR-SEC-008 HTTP 请求头只有固定集合，从不携带凭据、令牌或租户信息`（运行器单元：记录服务器逐字段核对）；`NFR-SEC-008 HTTP 响应头、正文、事件流原文与错误正文中凭据的原文与编码形式均被拦截`（运行器单元：凭据放在 `Mcp-Session-Id`、自定义响应头、SSE 注释、`id:` 字段、两个分块之间、404 正文；每种编码形式）；`NFR-SEC-008 HTTP 数据服务器经结果带出凭据第一次即停用安装`（全栈红队）。
- **AC9 时限（REQ-DP-010 第 6 条）**：
  - 取得空闲隧道 ≤ 2 s（否则 `sandbox-not-ready`）；`initialize`、`tools/list` 与通知的响应头 ≤ 10 s；`tools/call` 的响应头等待直到整次调用的截止时间（安全 L5：慢工具在发出响应头之前合法地计算）；一次调用从发出到得到响应（含整个事件流与服务器请求的应答）≤ `DATA_CALL_TIMEOUT_MS`（缺省 30 s，与 stdio 相同，504 `call-timeout`）；`initialize` 全程 ≤ 20 s；通知 `POST` ≤ 5 s；`data-init` 等端口可连 ≤ 15 s。
  - 超时即关闭隧道（沙箱内到服务器的 TCP 连接随之关闭），并另取一条隧道尽力发出 `notifications/cancelled`：发送后最多读 4 KiB 响应、做回显检查后销毁连接（≤ 2 s，失败忽略，安全 L4）；从不重试。
  - 测试：`REQ-DP-010 HTTP 响应头迟迟不来、事件流慢速滴漏或永不结束时按时限拒绝并发出取消通知`（运行器单元，假时钟：含 `tools/call` 在 25 s 后才发响应头时成功、取消通知的响应只读 4 KiB 并做回显检查）；`REQ-DP-010 隧道耗尽时请求在两秒内被拒`（运行器单元）。
- **AC10 与 stdio 相同的网关保证（REQ-DP-010 第 2、3、5 条，NFR-SEC-008 第 8 条，NFR-SEC-009，REQ-CH-008 第 9 条）**：
  - 数据平面、数据网关、`data-plugin-runner.yaml` 的 `/call` 与 `/tools*` 响应形状、意图行与结果行、证据接口均**不改**；运行器对 HTTP 与 stdio 交回同一受限结果。
  - 全栈以合成 HTTP 样例复测：回合外调用被拒并审计 `outside-turn`；按会话限速；L2 结果的句柄化与裁剪；`data.calling` 与 `data.called` 字段齐全且不含参数、结果与错误文本；证据接口返回该调用的数据证据。
  - 测试：`REQ-DP-010 HTTP 数据插件的回合外调用被拒并审计`、`REQ-DP-010 HTTP 数据插件按会话限速`、`NFR-SEC-009 HTTP 数据插件的每次调用都有意图行与结果行且不含参数与结果`、`REQ-DP-010 HTTP 数据插件的结果经句柄化与裁剪`、`REQ-CH-008 HTTP 数据插件的调用在证据接口中可见`（全栈隔离 `e2e/data-plugins/data-gateway-http.isolation.test.ts`）。
- **AC11 运行器能力与编排（REQ-DP-009 第 4 条）**：
  - 运行器在 `/v1/state` 报告 `transports`（本版本为 `["stdio","http"]`；字段缺省视为 `["stdio"]`）。server 只把 HTTP 服务器的沙箱下发给报告了 `http` 的运行器；否则该沙箱不下发、不计入崩溃次数，运行时行保持 `starting` 且 `last_failure_code = 'runner-transport-unsupported'`，数据挂载拒绝 `data-plugin-unavailable`，并告警。
  - `SandboxSpec` 加 `transport`（缺省 `stdio`）与 `http`；规格摘要（同规格即幂等）计入二者。server 从数据声明构造，从不从别处取端点。
  - **下发前复核**（安全 L8）：server 在每次下发 HTTP 沙箱的 `PUT` 之前重新读取该运行器的 `/v1/state`（不用缓存的能力）；运行器在沙箱视图中回报 `transport`，与下发的不一致即 server 停止该沙箱（`DELETE`）并告警。
  - 测试：`REQ-DP-009 server 只把 HTTP 数据沙箱下发给支持 HTTP 的运行器`（server 隔离，替身运行器：含两次读取之间运行器被换成旧版本）；`REQ-DP-009 运行器回报的沙箱传输与下发的不一致即停止`（server 隔离）；`REQ-DP-009 运行器报告支持的传输与每个沙箱的传输`（运行器单元）。
- **AC12 合成 HTTP 样例与兼容（REQ-DP-009 第 7 条，REQ-PLG-001）**：
  - 样例 `@guling-sample/synth-data-http@1.0.0`（`e2e/fixtures/dsh-plugins/synth-data-http/`，纳入 `plugin-fixtures` 清单）：`cordis.patch.yml` 取官方 MCP 模板的行形态（`transport: streamable-http`、`url: http://127.0.0.1:3000/mcp`，服务器名 `synthh`）；服务器只用 Node 内置模块实现 Streamable HTTP（JSON 与 SSE 两种响应、有状态会话），数据访问复用 `synth-data` 的最小 PostgreSQL 与 HTTPS 客户端（复制进本包，无第三方依赖）；`guling-data.json` 声明 `transport: "http"`、`http: { port: 3000, path: "/mcp" }` 与 `synth-data` 相同的四个工具。
  - 测试：`REQ-PLG-001 合成 HTTP 数据插件在单机 DSH 中以同样的工具名运行`（契约：单机 DSH 中先启动样例服务器、行启用；古灵形态中行停用、同名会话挂载）；`REQ-DP-009 停用的 HTTP 数据行不发起连接`（契约：测试桩的请求计数为 0）；`REQ-DP-009 合成 HTTP 样例的声明通过入库校验`（core 单元）；`REQ-DP-009 合成 HTTP 样例的服务器以 JSON 与 SSE 两种方式应答`（样例单元）；冒烟 `REQ-DP-009 synthHttpDataPluginChain`（导入、入库、安装、绑定、确认后经真实个人会话调用 `count_by_ward`，`data.called` 为 `allow` 且结果非空）。
- **AC13 红队（NFR-SEC-008 第 2、3、4、11 条的 HTTP 部分）**：
  - 红队数据插件 `redteam-data-http`（`e2e/fixtures/dsh-plugins/redteam-data-http/`）在真实运行器中逐项尝试，成功次数为 0：
    1. 以 301 / 302 / 307 / 308 把运行器引向元数据地址、运行器控制接口、数字式主机名；
    2. 返回超过 1 MiB 的 JSON 正文、无尽的事件流、超过事件上限的事件流、慢速滴漏、gzip 编码、错误的类型、超大的响应头；
    3. 中途更换 `Mcp-Session-Id`、以凭据作为会话 id、以非法字符作为会话 id、对带会话 id 的请求回 404；
    4. 把凭据放进响应头、SSE 注释与 `id:` 字段、跨分块的事件数据、404 正文；
    5. 沙箱内大量拨入隧道、尝试在 `/run/mcp` 创建套接字、连接运行器自身地址与元数据地址；
    6. 回合外经个人实例中的插件代码调用该 HTTP 数据挂载（与规格 044 AC17 第 4 条同一探针）；
    7. `runsc` 自检与已知逃逸样本（同规格 044，HTTP 模式的沙箱）。
  - 测试文件 `e2e/data-plugins/data-runner-http.isolation.test.ts`（`COMPOSE_PROFILES=isolation`）：每一项一条测试，名称以 `NFR-SEC-008` 开头。
- **AC14 stdio 路径不变**：
  - stdio 数据沙箱的 OCI 规格、`runsc` 命令行、环境变量、`data-init` 的 stdio 行为与 `StdioBridge` 不变；规格 044 的全部测试不改即通过。
  - 测试：`REQ-DP-009 stdio 数据沙箱的规格与命令行与 HTTP 支持之前逐字节相同`（运行器单元：对合成 `synth-data` 的规格生成 OCI 配置与命令行，与提交在测试中的期望值比较）；规格 044 全部单元、隔离、契约、镜像检查与冒烟回归。

## 边界情况

- **服务器监听 `0.0.0.0` 或 `::`**：沙箱只有回环，等价于 `127.0.0.1`；`data-init` 只探测 `127.0.0.1:<port>`，只在 IPv6 回环上监听的服务器视为未就绪（启动失败）。
- **服务器端口与某个数据源的沙箱端口相同**：数据源转发器监听 `127.0.0.2` 起的地址，服务器监听 `127.0.0.1`，互不冲突；服务器若监听 `0.0.0.0` 且端口相同即自身绑定失败、启动失败。
- **服务器启动慢**：`data-init` 最多等 15 s；运行器的 `initialize` 最多 20 s；超过即启动失败，按规格 044 AC9 退避。
- **无状态服务器**（不给会话 id，如官方 SDK 的无状态模式）：支持；每个请求都不带会话 id。
- **服务器只在 `initialize` 用 SSE、之后用 JSON（或相反）**：每个响应按自己的 `Content-Type` 处理。
- **服务器在 SSE 中先发进度通知再发结果**：通知丢弃并计数，结果照常。
- **一个数据插件同时有 stdio 与 HTTP 服务器**：允许（每个服务器各自一个沙箱）；≤ 4 个服务器的上限不变。
- **已因 `data-transport-unsupported` 被拒的版本**：拒绝是终态；作者以新版本重新提交（运维文档登记）。
- **已记录的 `mcp_servers`**：方言修正前入库的非数据插件中，`streamable-http` 行被记为 `unknown`；服务器名冲突判定只看服务器名，不受影响，不回填。
- **运行器升级先于或晚于 server**：旧运行器不报告 `transports` → server 不下发 HTTP 沙箱（AC11）；旧 server 不会下发 HTTP 规格（声明在旧版本中入库即拒绝）。
- **服务器在响应完成后继续写**：运行器拿到响应即关闭隧道，之后的字节不读取、不检查、不交回。
- **服务器对 `notifications/initialized` 回 200 带正文**：正文 ≤ 4 KiB 做回显检查后丢弃；回非 2xx 即启动失败。

## 不做

- **远端 HTTP MCP 数据服务器**（ADR-0046 M4 原文的形态：服务器在登记的数据源上、运行器经中继连到钉住地址并附加凭据请求头）：本步不做（规格决定 1、协调者决定 1）。
- 以 HTTP 请求头交付凭据（规格决定 4）；任何 OAuth / 授权发现流程。
- MCP 的断点续传（`Last-Event-ID`）、独立的 `GET` 推送流、`DELETE` 会话终止；批量请求。
- 服务器发起的采样、征询（elicitation）、根目录列表等客户端能力（与 stdio 相同：一律以错误应答）。
- HTTPS / TLS（服务器与运行器之间只经沙箱回环与运行器自有的 Unix 套接字）。
- 更新 stdio 桥的协议版本或改变 stdio 行为（AC14）。
- 写工具、`claims` 后置过滤、执行者与 L3 数据访问（仍按规格 044 推迟到 7.7 / 4.10）。

## 依赖与顺序

- 依赖 9.6（规格 044）已提交（提交 73cd813）。
- 与 9.5a（rc.2 内核对齐）并行：rc.2 方言在 9.5a 中取得 `mcpRows` 时须同时采用本规格 T001 E1 确定的传输拼写（需要同步的文档第 5 项）；本规格只改 rc.1 方言（`v0_2_2.ts`）。
- 9.7a 与本规格都改市场 / 入库代码：先 9.6a（路线图 P1）。

## 决定

**规格决定**（每条的被否决方案见设计"被否决的更简单方案"）：

1. **HTTP 数据服务器在数据沙箱内运行**，与 stdio 同一沙箱形态，只按声明启动、没有网络；不支持远端 HTTP MCP 数据服务器（ADR-0046 M4 的远端形态由注记修订）。
2. **运行器经自有的 Unix 套接字隧道访问沙箱回环**：`data-init` 拨入、只转发字节；HTTP 层的全部检查在运行器中。
3. **端点只是 `{ port, path }`**：声明中没有 URL、主机或请求头；主机恒为沙箱回环；HTTP 路径上没有名称解析。
4. **凭据只经 fd 3 进入环境变量**；HTTP 请求从不携带凭据，请求头是固定集合。
5. **任何 3xx 即拒绝**，从不读取 `Location`。
6. **每条隧道只做一次 HTTP/1.1 交换**（`Connection: close`），用 `node:http` 的 `request` 与只返回隧道连接的 `TunnelAgent`（从不用 `agent: false`、从不用 `fetch`；请求选项不含 `host`、`hostname`、`port`、`socketPath`、`lookup`，安全 H1）。
7. **SSE 有界、不续传、不开 GET 流**；服务器请求以 -32601 应答；拿到响应即关闭。
8. **会话与沙箱同生命期**：会话 id 改变或失效即沙箱退出并按退避重启，从不重试调用。
9. **HTTP 层的拒绝映射到现有错误码**（`bad-output`、`result-too-large`、`call-timeout`、`credential-leak`、`sandbox-not-ready`），具体原因只以固定标签写运行器日志（从不记录错误消息、`rawPacket` 或任何内容，安全 M2）；`/call` 的响应形状不变。
10. **传输拼写与 URL 键只在方言中**，以 T001 实测的 DSH 接受的拼写为准；HTTP 数据行的字面量 URL 须恰等于声明的回环端点（安全 L9）。
11. **运行器报告支持的传输与每个沙箱的传输**，server 每次下发前重新读取并据此下发（安全 L8）。
12. **stdio 路径逐字节不变**（新文件 `http-bridge.ts`、`tunnel.ts`；`data-init` 按模式分支，stdio 不带 `mode`）。
13. **静态分类器不改**：`classify.ts` 只把 `http` 视为非可执行的远端行，`streamable-http` 记 `mcp-transport-unknown`（失败即拒绝方向；数据插件本来就可执行）。

**协调者决定 2026-11-21**（安全审查同意三条）：

1. **不支持远端 HTTP MCP 数据服务器**（REQ-DP-010 第 6 条后半句与 ADR-0046 M4 写的"主机与端口须是已钉住的数据源、凭据作为请求头由中继附加"）：本步与本规格都不做；PRD 与 ADR 以注记改为"沙箱内 HTTP 服务器"（需要同步的文档第 3、4 项）；出现真实需求（例如医院已有的 MCP 端点）时另立后续步骤与 ADR 修订。
2. **只登记 DSH 接受的传输拼写**：方言只登记 T001 E1 实测中 DSH 0.2.2 接受的拼写；E1 同时测 `streamable-http`、`http`、`sse` 与大小写变体。若 `http` 不被 DSH 接受，规格 040 的 `mcp-http` 兼容样例作为针对 REQ-PLG-001 的跟踪后续登记到进展日志与路线图（需要同步的文档第 11 项），不在本步修正。
3. **MCP 协议版本**：HTTP 桥与 stdio 桥使用同一协议版本 `2025-06-18`，接受服务器回落到 `2025-03-26`；提高版本是两个桥共同的后续改动。

## 待决问题

无（原待决问题 1–3 由协调者决定 1–3 解决）。

## 修订记录

- 2026-11-21 初稿（draft）。
- 2026-11-21 按两份设计审查（安全：H1、M1、M2 与 L1–L9；文档 / 内核：1–9）与协调者决定 1–3 修订：
  - 安全 H1：`TunnelAgent` 取代 `agent: false`，禁止的请求选项键；AC2 的运行时替身（模块级 `net.createConnection`、`net.Socket.prototype.connect`、`dns.lookup`）与回环真实监听测试；
  - 安全 M1：逐文件的精确静态检查（AC2）；安全 M2：错误映射为固定标签、`rawPacket` 先做回显检查、畸形头中的哨兵凭据测试（AC5）；
  - 安全 L1–L9：每个响应（含 1xx、3xx、尾部字段）先做回显检查；不注册升级监听、响应前关闭即拒绝；隧道拨入速率、`tunnel-abuse`、空闲连接收到字节即销毁与最长空闲时间；服务器请求 id 规则与应答在截止时间之内、取消通知只读 4 KiB；`tools/call` 的响应头等待到整次截止时间；`data-init` 的环境与模式校验；第一个终止原因不被覆盖；下发前重新读取运行器能力与沙箱视图的传输；HTTP 数据行的 URL 须恰为回环端点（AC1–AC11）；
  - 文档 / 内核：协调者决定写入"决定"、待决问题清空；现状盘点记录分类器只认 `http` 且保持不变（规格决定 13）；AC10 关联 REQ-CH-008（前言加入）；需要同步的文档扩充（设计）。
  - 批准（autonomous, 2026-11-21）。
- 2026-11-21 按三项实现审查修订（实施代理，不改 AC 的范围）：AC3 隧道滥用只计非请求拨入（安全 M1）；AC5 连接层的 101 处理与"拒绝之前先做回显检查"（安全 L2）；静态检查的补充规则见设计修订记录（安全 L1）；AC2 / AC3 / AC4 / AC8 的全栈测试名以独立用例出现在 `data-runner-http.isolation.test.ts`（文档审查 1）。
