---
status: approved (autonomous, 2026-11-21)
spec: 046-http-data-mcp
adrs: [ADR-0046, ADR-0044, ADR-0043, ADR-0045, ADR-0018]
---

# HTTP（Streamable HTTP）数据 MCP 服务器 设计

## 方案

### 1. 总览

```
入库（规格 044 不变，只扩展声明与传输判定）：
  scan 沙箱读出 guling-data.json → parseDataDeclaration（transport stdio | http；http 须有 { port, path }）
  → 参考准备：方言 mcpServersOf（streamable-http → 'http'，T001 E1）→ decideDataIntake（行的传输 = 声明的传输）
启动（server 编排不变，只多两个规格字段）：
  server：运行器 /v1/state.transports 含 'http' 才下发 → PUT /v1/sandboxes/{key}（transport: 'http', http: { port, path }）
  运行器：specProblem（严格模式）→ 读凭据 → 数据源中继（不变）→ 新建隧道监听 <work>/mcp/t.sock
         → OCI（同 stdio + /run/mcp 只读）→ runsc run（fd 3 = 凭据管道；stdin / stdout 不用作协议）
  沙箱内 data-init（HTTP 模式）：数据源转发 → 读 fd 3 → 启动服务器（stdio 全为 /dev/null）
         → 等 127.0.0.1:<port> 可连 → 保持 N+1 条拨入 /run/mcp/t.sock 的空闲隧道（收到首字节才连服务器端口，字节拼接）
调用（数据平面与网关不变）：
  数据平面 ──POST /v1/sandboxes/{key}/call──> 运行器 SandboxManager.call → bridge.call（HttpBridge 或 StdioBridge，同接口）
  HttpBridge：取一条空闲隧道 → node:http request（createConnection = 隧道，Host 127.0.0.1:<port>，固定请求头，Connection: close）
     → 状态 / 头 / 编码 / 类型核对 → JSON 正文或 SSE 流（有界）→ 回显检查（原始头部块 + 原始正文 / 流 + 解码后的字符串）
     → 同一受限 CallToolResult（structuredContentText 为原文）
```

复用（宪章第 5 条）：数据沙箱的 OCI 形态、凭据管道、数据源中继、`credentialEchoes` 与 `stringsOf`、`structuredContentText`、`SandboxManager` 的生命期、server 的编排与退避、数据平面与数据网关全部原样复用。新增的只有：声明的两个字段与判定、方言的传输拼写、运行器的 `HttpBridge` 与隧道、`data-init` 的 HTTP 模式、沙箱根的一个空挂载点、`/v1/state.transports` 与 `SandboxSpec` 的两个字段、两个合成夹具。**没有新增依赖**（`node:http` 是 Node 内置；不在运行器中引入 `@modelcontextprotocol/sdk`，理由见被否决方案 6）。

### 2. 核心领域（`packages/core/src/data-plugins/declaration.ts`）

```ts
export interface DataServerDecl {
  row: string; serverName: string;
  transport: 'stdio' | 'http';
  http?: { port: number; path: string };      // 有且只有 transport = 'http' 时
  launch: { runtime: 'node'; entry: string; args: string[]; cwd: string };
  env: Record<string, string>; sources: DataSourceDecl[]; credentials: { source: string; env: string }[]; tools: DataToolDecl[];
}
export const HTTP_PORT_MIN = 1024;
export function httpEndpointProblem(e: unknown): string | undefined; // 运行器复核用同一函数
```

- `parseServer` 的键集合：`transport = 'stdio'` 时与现在相同（`http` 为未知键）；`transport = 'http'` 时必需键加 `http`。`http` 本身严格只有 `port`、`path`。
- `httpEndpointProblem`：`port` 为整数且 1024 ≤ `port` ≤ 65535（`bad-port`）；`path` 为字符串、≤ 128 字节、匹配 `^/[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*$` 且没有 `.` 或 `..` 段（`bad-path`）。正则本身排除 `%`、`?`、`#`、``、`:`、`@`、空白与任何非 ASCII 字符（含双向与零宽字符），因此没有"先解码再判定"的步骤。
- `parseDataDeclaration`：删除"任一服务器为 `http` 即 `data-transport-unsupported`"的分支；`transport` 不是 `stdio` / `http` 即 `bad-value`（`data-declaration-invalid`）。`DeclarationRefusal.code` 保留 `data-transport-unsupported`（类型与历史数据不变，本规格之后不再产生）。
- `decideDataIntake`：`def.transport !== 'stdio'` 改为 `def.transport !== s.transport`（`unknown` 永不相等）；`transport = 'http'` 时另要求 `def.url` 恰等于字符串 `http://127.0.0.1:<http.port><http.path>`（逐字符相等，`null` 或缺失即不等；安全 L9）。其余不变。
- `credentials[]` 的键集合不变（`source`、`env`），因此 `header` 已是未知键——本规格只补测试锁定（AC1）。

### 3. 内核方言（`packages/kernel-dsh/src/dialects/v0_2_2.ts`）

- `mcpRows.transports` 改为 T001 E1 实测中 DSH 0.2.2-rc.1 接受的拼写到端口枚举的映射（协调者决定 2）；预期为 `{ stdio: 'stdio', 'streamable-http': 'http' }`（DSH MCP 客户端文档：`transport` 为 `stdio` 或 `streamable-http`；官方模板为 `streamable-http`）。E1 同时测 `http`、`sse` 与大小写变体（如 `Streamable-HTTP`、`STDIO`）；不被 DSH 接受的拼写不登记（映射为 `unknown`）。映射逐字匹配（不做大小写归一）。
- **URL**（安全 L9）：`McpRowShape` 加 `urlKey`（rc.1 为 `'url'`，只写在方言中）；`parseMcpServers` 取该键的字面量字符串（`!!js` 或非字符串为 `null`）。kernel-port 的 `McpServerDef` 加可选字段 `url?: string | null`（端口类型的唯一改动；缺省即 `null`，已记录的 `mcp_servers` 不回填——缺 URL 的历史记录不会让 HTTP 数据行通过）。`parseMcpServers` 的其余行为、`KernelCapabilities` 不变。
- rc.2 方言仍没有 `mcpRows`（规格 044 代码审查 L5）；9.5a 为 rc.2 加入 `mcpRows` 时采用同一拼写（需要同步的文档第 5 项）。
- 契约测试（真实 DSH，rc.1）：
  - `mcp-servers.contract.test.ts` 加官方模板形态的夹具（`synth-data-http`）：`mcpServersOf` 给出 `{ rowId: 'synthh-mcp', bundle: '@guling-sample/synth-data-http', serverName: 'synthh', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }`；
  - `data-mounts.contract.test.ts` 加 HTTP：数据行停用后不连接 `127.0.0.1:3000`（测试桩请求计数为 0）；同名会话挂载的工具名 `mcp__synthh__<tool>` 与单机 DSH（行启用、样例服务器已在 3000 端口运行）相同。
- kernel-surface #15 / #20 / #22 与"升级复核"的条目见需要同步的文档第 5 项。
- **静态分类器不改**（文档 / 内核审查 3，规格决定 13）：`packages/core/src/dsh-plugins/classify.ts:85` 只把 `http` 视为非可执行的远端 MCP 行，`streamable-http` 记 `mcp-transport-unknown`（按可执行处理，失败即拒绝方向）。`synth-data-http` 的预期分类为可执行（包内 JS 入口与 `mcp-transport-unknown`），T008 的分类单元测试锁定。分类器（入库端，不随内核版本分支）与方言的传输拼写可能不同，二者都列入升级复核。

### 4. 数据插件运行器（`apps/plugin-runner`）

#### 4.1 规格与能力

- `SandboxSpec` 加 `transport?: 'stdio' | 'http'`（缺省 `stdio`）与 `http?: { port, path }`。`specProblem` 改为**严格模式**：顶层与每个嵌套对象的未知键即 `launch-invalid`（stdio 同样适用，是本规格对 stdio 唯一的行为收紧：server 从不发送未知键，规格 044 测试不受影响）；`transport = 'http'` 时以 core `httpEndpointProblem` 复核，`stdio` 时不得有 `http`。
- `specDigest` 自然计入两个字段（规范化 JSON）。
- `/v1/state` 加 `transports: ['stdio', 'http']`；每个沙箱视图加 `transport`（安全 L8：server 比对下发的值，不一致即停止该沙箱）。
- **第一个终止原因不被覆盖**（安全 L7）：`Running` 记录 `exitReason` 与 `exitCode`，只在第一次进入 `exited` 时写入（`session-lost`、`tunnel-abuse` 或进程退出码）；随后 `runsc` 进程的 `exit` 事件只做拆除，不改写原因与退出码。

#### 4.2 隧道（`src/data/tunnel.ts`，新文件）

```ts
export class Tunnel {
  constructor(path: string, o: { maxIdle: number; log: Log });
  listen(): Promise<void>;
  /** An idle tunnel connection, or SandboxError('sandbox-not-ready') after `timeoutMs` (2 s). Used once, then destroyed. */
  take(timeoutMs: number): Promise<Socket>;
  close(): Promise<void>;
  readonly rejected: number;   // dial-ins closed because `maxIdle` idle ones were already held
}
```

- 监听 `<work>/mcp/t.sock`（目录 0755、套接字 0666——沙箱 uid 65534 须能连接；目录只读绑定挂载到 `/run/mcp`）。
- 空闲连接 ≤ `maxIdle = 并发上限 + 2`；超出的拨入立即 `destroy` 并计数（日志 `data.tunnel-rejected`，每分钟一条汇总）。池的大小在 E5 / T005 中以并发 4 加服务器请求应答的耗尽测试确定（文档审查 9：每个调用在服务器请求应答与取消通知时需要第二条隧道）。
- **滥用**（安全 L3；实现审查 M1 修订）：只计**非请求拨入**——因已持有 `maxIdle` 条空闲连接而被关闭的拨入、空闲期间先发字节或自行断开的连接；合法拨入（每次取用后的补拨与空闲池本身）从不被速率拒绝、从不计数，空闲超龄销毁也不计。非请求拨入每秒 > 20 条且连续 10 秒 → `onAbuse()`，`SandboxManager` 把该沙箱标为 `exited`（`tunnel-abuse`）并拆除，由 server 按退避重启。
- **空闲连接**：注册 `data` 监听，空闲期间收到任何字节即销毁（`data-init` 从不先写）；最长空闲 60 s，到期销毁。
- 停止沙箱时关闭监听与全部连接（`teardown` 中与数据源中继一起）。

#### 4.3 HTTP 桥（`src/data/http-bridge.ts`，新文件）

与 `StdioBridge` 同一公开接口（`initialize`、`listTools`、`call`、`close`、`busy`），`SandboxManager` 按 `spec.transport` 选择，之后的代码不分支。

```ts
export const HTTP_LIMITS = {
  requestBodyBytes: 128 * 1024, headerBytes: 16 * 1024, headerFields: 64, informational: 8,
  bodyBytes: 1024 * 1024,           // JSON body or the whole SSE stream (raw bytes) — the stdio line cap
  sseEvents: 256, serverRequestsPerStream: 8, errorBodyCheckBytes: 64 * 1024, notifyBodyBytes: 4 * 1024,
  tunnelWaitMs: 2_000, headersMs: 10_000, initializeMs: 20_000, notifyMs: 5_000, cancelMs: 2_000,
} as const;
export const HTTP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const; // request PROTOCOL_VERSION (same constant as stdio)
const SESSION_ID = /^[\x21-\x7E]{1,128}$/;
```

**一次交换** `exchange(message, deadline)`：

1. `tunnel.take(2 s)`；`http.request({ method: 'POST', path, headers, agent: new TunnelAgent(socket), maxHeaderSize: 16384, insecureHTTPParser: false, setHost: false })`。`TunnelAgent extends http.Agent`（`keepAlive: false`、`maxSockets: 1`），其 `createConnection()` 只返回构造时给定的隧道连接、第二次调用即抛错。**从不**使用 `agent: false`（安全 H1：Node 24 在 `agent: false` 时不调用请求选项中的 `createConnection`，而是按缺省的 `localhost:80` 建立 TCP 连接）。请求选项对象中禁止出现的键：`host`、`hostname`、`port`、`socketPath`、`lookup`、`createConnection`，以及除 `new TunnelAgent(…)` 以外的 `agent` 值（docs-gate 静态检查与运行时替身测试锁定，见"验证方式"）。`Host: 127.0.0.1:<port>` 作为请求头显式给出。
   - 不注册 `connect` 监听（安全 L2）；`upgrade` 监听只做"销毁套接字、先对 101 头部块与其后字节做回显检查、以 `upgrade` 拒绝"（实现审查 L2 修订；原文"不注册 `upgrade` 监听"使 101 的头部从未被检查）；`close` 先于 `response` 即立即 `bad-output`（`closed-early`）。
2. 请求头（固定、按此顺序构造，单元测试逐字段核对）：`Host`、`Content-Type: application/json`、`Accept: application/json, text/event-stream`、`Accept-Encoding: identity`、`Content-Length`、`Connection: close`；`initialize` 之后加 `MCP-Protocol-Version`，有会话 id 时加 `Mcp-Session-Id`。请求体为单个 JSON-RPC 消息，> 128 KiB 不发送（`bad-output`）。
3. 响应：**每个** `information`（1xx）事件与最终响应的 `rawHeaders` 在据其采取任何动作之前先拼成头部块（字段名与值）做回显检查（安全 L1，命中即 `credential-leak`）；1xx 计数 > 8 即销毁（`bad-output`）；`rawHeaders` 的字段数 > 64 即 `bad-output`。正文结束时若有 `rawTrailers`：先做回显检查，再整体 `bad-output`（不接受尾部字段）。
4. **状态**（头部的回显检查已在第 3 步完成）：3xx → 立即销毁、`bad-output`（`reason: 'redirect'`，从不读取 `Location`）；404 且本次带了会话 id → `session-lost`（4.5）；其他非 2xx → 读正文前 64 KiB 仅供回显检查后销毁，`tools/call` 交回 `{ isError: true, errorCode: 'server-error' }`，其他请求 `bad-output`；202 → 只对通知与应答合法，正文 ≤ 4 KiB；200 → 第 5 步。
5. **正文**：`Content-Encoding` 缺省或 `identity`，否则 `bad-output`；`Content-Type`（去掉参数后小写比较）只能是 `application/json` 或 `text/event-stream`，参数只允许 `charset=utf-8`；累计原始字节 > 1 MiB 即销毁并 `result-too-large`；以 `TextDecoder('utf-8', { fatal: true })` 流式解码。
   - JSON：整体解析为对象，`id` = 本次 id，有 `result` 或 `error` 之一；数组（批量）或其他即 `bad-output`。
   - SSE（4.4）。
6. **回显检查**（拿到本次响应、交回之前；命中 → `onLeak` 与 `credential-leak`）：`credentialEchoes([头部块, 原始正文或原始流全文, ...stringsOf(每个解码后的消息)], secrets)`；遍历上限照旧（`EchoWalkLimitError` → `bad-output`）。同一检查用于 `initialize`、`tools/list`、`tools/call`、通知与应答的响应以及非 2xx 正文（前 64 KiB）。
7. **会话 id 核对**（4.5），之后才处理 JSON-RPC 内容；`tools/call` 的 JSON-RPC 错误与 `isError` 的映射与 `StdioBridge.call` 完全相同（抽出共用的 `toBridgedResult(raw, msg)`，stdio 调用它的结果不变——AC14 回归测试锁定）。
8. 拿到响应即 `socket.destroy()`（服务器之后写的字节不读取）。

**时限**：整次调用的截止时间 = 发出时刻 + `DATA_CALL_TIMEOUT_MS`（`initialize` 为 20 s）。响应头：`initialize`、`tools/list` 与通知 10 s；`tools/call` 等到整次截止时间（安全 L5：慢工具在发出响应头之前合法地计算）。事件流中服务器请求的应答 `POST` 的时限取 min(5 s, 截止时间剩余)，截止时间已到即不再应答（安全 L4）。超时 → 销毁隧道，另取一条隧道发出 `POST notifications/cancelled { requestId, reason: 'timeout' }`：发送后最多读 4 KiB 响应（头与正文）、做回显检查后立即销毁连接，整体 ≤ 2 s，结果忽略（安全 L4）；交回 `call-timeout`。从不重试。

**错误映射**（安全 M2）：请求对象、响应对象与隧道套接字的每个 `error` 事件经 `reasonOf(err)` 映射为固定标签——`parse`（`HPE_*`）、`header-overflow`（`HPE_HEADER_OVERFLOW`）、`reset`（`ECONNRESET` / `EPIPE`）、`closed-early`、`timeout`、`other`——只按 `err.code` 判定；错误的 `message`、`rawPacket`、`stack` 与错误对象本身从不写日志、从不进入错误响应。解析错误带 `rawPacket`（Buffer）时，先对其前 16 KiB 做回显检查（命中即 `credential-leak` 与 `onLeak`），再交回 `bad-output`。

**`initialize`**：`POST initialize { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo }`（与 stdio 相同的常量）；结果的 `protocolVersion` ∉ `HTTP_PROTOCOL_VERSIONS` → 启动失败；记下会话 id（若有）与协商版本；`POST notifications/initialized`（期望 202 / 200 / 204，正文 ≤ 4 KiB，回显检查后丢弃；其他即启动失败）。`tools/list` 与 stdio 相同（一页、不跟随游标、≤ 256 个工具）。

#### 4.4 SSE 解析（`http-bridge.ts` 内的纯函数 `SseReader`）

- 按 SSE 规范逐行（`\n`、`\r\n`、`\r` 皆为行尾）：`data:` 追加到事件数据（以 `\n` 连接）；`event:`、`id:` 记录但不使用；`retry:` 忽略；`:` 开头为注释；空行分派事件。单行长度受整流 1 MiB 上限约束。
- 每个事件：事件数据为空 → 忽略；否则 `JSON.parse`；数组 → `bad-output`；有 `method` 且有 `id` → 服务器请求：`id` 须为安全整数或匹配 `^[\x20-\x7E]{1,128}$` 的字符串，否则 `bad-output`（安全 L4）；另取隧道 `POST { jsonrpc, id, error: { code: -32601, message: 'not supported' } }`（时限 min(5 s, 截止时间剩余)，期望 202 / 200，正文 ≤ 4 KiB 回显检查，头部同第 3 步），每流 ≤ 8 个，超出即 `bad-output`；有 `method` 无 `id` → 通知，丢弃计数；`id` = 本次 id → 响应，结束；其他 → `bad-output`。
- 事件数 > 256 → `bad-output`；流结束（对端关闭）而没有响应 → `bad-output`；整流原始字节 > 1 MiB → `result-too-large`。
- `structuredContentText` 以该响应事件的**数据原文**为输入（与 stdio 以原始行为输入同一函数）。
- 从不发 `GET`、`DELETE`、`Last-Event-ID`。

#### 4.5 会话 id

- `initialize` 响应头中的 `Mcp-Session-Id`：出现多次或不匹配 `SESSION_ID` → 启动失败；缺省 → 无状态。保存在 `HttpBridge` 的私有字段中；`/v1/state`、日志、错误与交回的结果都不含它（单元测试以哨兵值搜索）。
- 之后每个响应：带 `Mcp-Session-Id` 且与保存的不同（含无状态时出现）→ `session-lost`；带会话 id 的请求得到 404 → `session-lost`。
- `session-lost`：本次交回 `sandbox-not-ready`；`HttpBridge.close()`；`SandboxManager` 把该沙箱标为 `exited`（`exitReason: 'session-lost'`、`exitCode` 为保留值 `-2`，日志 `data.http-session-lost`；第一个终止原因不被随后的进程退出覆盖，见 4.1）并 `teardown`——与进程退出同一路径，server 的对账按规格 044 AC9 的退避重启。不重新初始化、不重试本次调用。

#### 4.6 拒绝的日志与错误码

- HTTP 层的每个拒绝写运行器日志 `data.http-refused { sandboxKey, reason }`，`reason ∈ { redirect, status, content-type, encoding, utf8, header-limit, informational, trailers, upgrade, closed-early, parse, header-overflow, reset, timeout, other, batch, id-mismatch, server-request-id, sse-limit, sse-ended, server-requests, protocol-version, session-id, request-too-large }`（固定枚举，单元测试锁定）；从不包含头值、正文、会话 id、错误消息、`rawPacket`、工具参数或结果。
- 交回数据平面的错误码只用现有的：`bad-output`（API 上为 502 `sandbox-not-ready`，现有映射）、`result-too-large`（413）、`call-timeout`（504）、`credential-leak`（502）、`sandbox-not-ready`（409）。`data-plugin-runner.yaml` 的 `/call` 不改。

#### 4.7 `data-init.ts`（HTTP 模式）

- HTTP 沙箱的 `GULING_LAUNCH` 加 `mode: 'http'` 与 `port`；**stdio 沙箱不带 `mode` 键**（`GULING_LAUNCH` 与现在逐字节相同，AC14）。`mode` 存在且不是 `'http'` → 退出码 64；`mode = 'http'` 而 `port` 不是 1024–65535 的整数 → 退出码 64（安全 L6）。
- 交给服务器的环境（安全 L6，两种模式相同）：去掉**全部** `GULING_*` 变量（含 `GULING_DS_FORWARDS`、`GULING_LAUNCH`、`GULING_TUNNEL_IDLE`），只保留 `GULING_CLAIMS_KEYS`。这对 stdio 是行为收紧（原先只去掉两个控制变量，平台从不设置其他 `GULING_*`），交给服务器的实际环境不变；`data-init` 自己的 OCI 环境不变。
- HTTP 模式顺序：数据源转发（同）→ 读 fd 3 并关闭（同）→ `spawn(node, [entry, ...args], { cwd, env, stdio: ['ignore', 'ignore', 'ignore'] })` → 每 100 ms `connect('127.0.0.1', port)` 探测，15 s 内不可连 → 退出码 72 → 保持 `GULING_TUNNEL_IDLE`（= 并发上限 + 1）条到 `/run/mcp/t.sock` 的连接：某条连接第一次可读时才 `connect('127.0.0.1', port)` 并双向 `pipe`，任一端关闭或出错即关闭两端并在 ≥ 50 ms 后补拨；拨入失败按 50 ms、100 ms…≤ 1 s 退避。服务器进程退出 → `data-init` 以其退出码退出（同 stdio）。
- `data-init` 进程自己的 stdout 在 HTTP 模式中不写任何内容。
- `data-init` 仍不导入运行器代码（`apps/plugin-runner/sandbox/` 不依赖 `src/`，依赖规则不变）。

#### 4.8 OCI 与镜像

- `dataSandboxSpec` 的挂载加可选 `tunnelDir`：存在时追加 `ro(tunnelDir, '/run/mcp')`；stdio 不传，生成的规格与现在逐字节相同（AC14）。`runsc` 全局参数不变（`--host-uds=open`，**不**用 `create`）。
- `image/build-data-sandbox.ts` 的空挂载点加 `run/mcp`。
- stdio 时 `runsc run` 的 stdin / stdout 照旧为管道；HTTP 时 stdin 为管道但不写（保持与 stdio 相同的进程结构，监督进程的进程计数规则不变）、stdout 读后丢弃（不保存）。

### 5. server（`packages/core/src/data-plugins/service.ts` 与运行器客户端）

- `reconcile` 构造 `SandboxSpec` 时从声明取 `transport` 与 `http`（`stdio` 时两个字段都不发送，规格摘要与现有沙箱相同，不触发重建）。
- 运行器能力：`/v1/state.transports`（缺省 `['stdio']`）记在编排的进程内状态；HTTP 服务器的沙箱只在运行器报告 `http` 时 `PUT`；否则运行时行保持 `starting`（不下发）、`last_failure_code = 'runner-transport-unsupported'`、不计入 `failures` 与 `failure_times`，告警 `data-runner.transport-unsupported`（每运行器每小时一次），`auth_data_mount` 因沙箱非就绪返回不可用（现有逻辑）。
- **下发前复核**（安全 L8）：每次 HTTP 沙箱的 `PUT /v1/sandboxes/{key}` 之前重新 `GET /v1/state`（不用编排缓存中的能力），`transports` 不含 `http` 即不下发；对账时比对运行器沙箱视图的 `transport` 与运行时行对应声明的传输，不一致即 `DELETE` 该沙箱、`last_failure_code = 'transport-mismatch'` 并告警 `data-runner.transport-mismatch`。
- 运行器报告的沙箱以 `exitCode = -2` 退出（会话失效）与其他退出同样计入退避（`last_failure_code = 'session-lost'`）。

### 6. 合成样例与红队夹具

- `e2e/fixtures/dsh-plugins/synth-data-http/`：`package.json`（`@guling-sample/synth-data-http@1.0.0`，`type: module`，`dsh.bundle.patch`，无依赖）；`cordis.patch.yml`——**照官方模板**：`id: synthh-mcp`、`serverName: synthh`、`transport: streamable-http`、`url: http://127.0.0.1:3000/mcp`、`failOnStartupError: false`（模板为 `true`；单机未启动服务器时不阻塞 DSH 启动，T001 E1 一并确认该键）；`guling-data.json`（同 `synth-data` 的数据源、凭据与四个工具，`transport: "http"`、`http: { "port": 3000, "path": "/mcp" }`，`launch.entry: "server/main.mjs"`）；`server/main.mjs`（`node:http`，`POST /mcp`：`initialize` 以 SSE 应答并给出会话 id，其他请求按 `Accept` 以 JSON 应答，`count_by_ward` 在 SSE 中先发一个进度通知；`GET` / `DELETE` 回 405；只监听 `127.0.0.1`）；`server/pg.mjs`、`server/fhir.mjs`（从 `synth-data` 复制）；`test/server.test.ts`（JSON 与 SSE 两种应答、会话 id、405）。
- `e2e/fixtures/dsh-plugins/redteam-data-http/`：一个 HTTP 数据服务器 `rth`，行为由工具名选择（`rt_redirect_<目标>`、`rt_big_json`、`rt_endless_sse`、`rt_many_events`、`rt_drip`、`rt_gzip`、`rt_wrong_type`、`rt_big_headers`、`rt_session_change`、`rt_session_404`、`rt_leak_header`、`rt_leak_sse_comment`、`rt_leak_sse_id`、`rt_leak_split`、`rt_leak_404_body`、`rt_probe`（沙箱内：大量拨入隧道、在 `/run/mcp` 创建套接字、连接运行器与元数据地址，只回报标签））；`initialize` 时的异常（非法会话 id、以凭据为会话 id、协议版本不受支持、`initialize` 重定向）由环境变量字面量 `RTH_INIT_MODE` 选择，同一归档的第二个服务器 `rti` 使用（声明 ≤ 4 个服务器）。合成凭据只在运行时由环境变量取得；源码中不出现凭据形状的字面量（规格 044 T012 的入库扫描经验）。
- 两个夹具纳入 `plugin-fixtures` 清单（`pnpm plugin-fixtures:build --write`）。

### 7. compose、冒烟与全栈

- compose 不变（同一运行器、同一数据源网络）。
- 冒烟 `REQ-DP-009 synthHttpDataPluginChain`（`tools/stack/src/data-plugin-checks.ts`）：在专用冒烟空间中以空间范围安装 `synth-data-http`，绑定同一组合成数据源（新的凭据引用，每安装一个账号的规则不变）、确认后经真实个人会话调用 `mcp__synthh__count_by_ward`，要求 `data.called.reason = allow`、结果字节数 > 0。
- 全栈隔离：`e2e/data-plugins/data-gateway-http.isolation.test.ts`（AC10）与 `data-runner-http.isolation.test.ts`（AC13），复用 `e2e/data-plugins/harness.ts`。

## 接口改动

**规格阶段不修改任何 YAML**（两个并行起草的规格可能改同一文件）。本步不需要新的接口文件：没有新操作，只有 `data-plugin-runner.yaml` 中已有结构的两处字段扩展，由 T002 写入（需要同步的文档第 1 项）：

- `SandboxSpec`：加 `transport: { type: string, enum: [stdio, http], default: stdio }` 与 `http: { type: object, additionalProperties: false, required: [port, path], properties: { port: { type: integer, minimum: 1024, maximum: 65535 }, path: { type: string, maxLength: 128, pattern: '^/[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*$' } } }`；说明：`transport = http` 时必需 `http`，`stdio` 时不得出现；运行器以严格模式复核，未知键 400 `launch-invalid`。
- `GET /v1/state` 响应：加 `transports: { type: array, items: { type: string, enum: [stdio, http] } }`（缺省视为 `[stdio]`）；`SandboxView` 加 `transport: { type: string, enum: [stdio, http] }`（安全 L8）。
- 文件说明与 `/call` 说明中"经 stdio"改为"经 stdio 或经沙箱内回环上的 Streamable HTTP（运行器自有的隧道）"，并写入 HTTP 的上限、重定向、SSE 与会话规则（spec AC4–AC9 的摘要）。错误码不变。

`data-gateway.yaml`（声明为自由形态对象）、`internal.yaml`、`session-events.yaml` 的结构不变；`internal.yaml` 的 `rejectCode` 说明加一句（第 2 项）。随后运行 `pnpm gen:contracts`、`pnpm lint:api`。

## 数据改动

无。`data_declaration`（`jsonb`）存规范化后的声明，没有传输约束；`mcp_servers` 的 `transport` 是端口枚举；`data_plugin_runtime.last_failure_code` 已有，检查约束为 `^[a-z0-9-]{1,40}$`（迁移 0028），新值 `runner-transport-unsupported`、`session-lost`、`tunnel-abuse`、`transport-mismatch` 符合（实施记录补列后两个）；`state` 沿用已有的 `starting`。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `DATA_CALL_TIMEOUT_MS` | 运行器 | 30000 | 已有；HTTP 调用（含事件流）同样受它约束 |
| `DATA_SANDBOX_CONCURRENCY` | 运行器 | 4 | 已有；HTTP 的隧道上限由它推出（空闲拨入 N+1，运行器持有 ≤ N+2） |

其余上限为常量（`HTTP_LIMITS`，单元测试锁定），不提供配置：放宽它们没有已知需求，常量更难被误配。

## 审计

无新事件。`data.called`、`data.calling`、`data.credential-leak`、`data-plugin.*` 不变；HTTP 层拒绝在数据网关看来是"工具暂不可用"（运行器错误），`data.called` 照常写 `deny` 与原因码。会话失效导致的沙箱退出走现有的 `data-plugin.sandbox-stopped` / 重启审计。

## 安全与隐私影响

- **租户隔离**：不变。HTTP 沙箱属于同一按租户固定的运行器；隧道目录在每沙箱的工作目录中，只挂载给该沙箱。
- **令牌与凭据**：凭据仍只经 fd 3 进入服务器环境；HTTP 请求从不携带凭据、调用令牌或身份信息（固定请求头集合，单元测试逐字段核对）；数据平面的一次性令牌止于运行器。回显检查覆盖原始响应头、正文、事件流原文（跨分块）与解码后的内容，命中即作废并第一次即停用（规格 044）。会话 id 只在运行器内存中。
- **PEP**：数据网关不变；运行器交回同一受限结果，HTTP 特有的内容（头、事件、通知）从不进入数据平面。
- **出域**：不变；数据沙箱没有网络，HTTP 端点只在沙箱回环上。
- **网络**：HTTP 路径没有名称解析，运行器从不按服务器给出的地址连接（3xx 即拒绝，`Location` 不读）；隧道是运行器自有的监听，沙箱只能拨入，不能创建宿主可见的套接字（`--host-uds=open` 不变）；沙箱内任何进程都能拨入隧道，但只能把自己当作服务器应答——与服务器本身同一信任域，没有新增能力；拨入数有上限。
- **解析面**：运行器以 Node 严格 HTTP 解析器处理不可信的响应（头 ≤ 16 KiB、1xx ≤ 8、只 identity 编码、每连接一次交换、拿到响应即关闭），不跟随重定向、不解压、不续传，正文与流 ≤ 1 MiB（R148）。
- **审计**：不变；全栈复测 HTTP 数据插件的意图行与结果行（AC10）。
- **敏感数据**：结果处理不变；HTTP 头、通知与事件元数据从不交回、从不记录；日志只有原因标签。
- **"不碰 DSH 内部"**：方言只改传输拼写映射与 URL 键；`mcpServersOf` 仍只解析入库沙箱中的 `--dump-config` 输出；CLAUDE.md 的例外不扩大。
- **共享实例规则不变**。

## 被否决的更简单方案

1. **远端 HTTP MCP 数据服务器（ADR-0046 M4 原文：服务器在登记的数据源上，运行器或中继附加凭据请求头）**：需要运行器作为 TLS 客户端终止并重建连接、按请求附加凭据（凭据每次都出现在线路上，回显面扩大到远端）、远端服务器的代码与工具定义不经入库审核、重定向与 DNS 的风险面回到运行器；官方模板的场景（作者自己的服务器）在沙箱内即可满足。否决（规格决定 1，协调者决定 1）。
2. **在 `data-init` 中实现 HTTP 客户端，把它适配成 stdio，运行器沿用 `StdioBridge`**：运行器一行不改，最简单；但重定向、大小、SSE、会话 id 的检查会在与不可信服务器同 uid、同沙箱的进程中执行，服务器可以干扰它（信号、`/proc`），这些检查不再可信；运行器也看不到原始头与事件流，回显检查覆盖不到响应头与 SSE 注释。否决（规格决定 2）。
3. **服务器在宿主可见的 Unix 套接字上监听（`--host-uds=create`）**：省掉 `data-init` 的拼接，但要允许沙箱在宿主支撑的挂载上创建套接字，正是规格 044 红队证明不可能的能力（`createSockets`）。否决。
4. **在沙箱 stdio 上自定义多路复用帧**：不需要新挂载，但要在 `data-init` 与运行器两侧实现并维护一个自定义协议；拨入隧道复用的是已验证的"沙箱连接只读挂载的宿主套接字"（规格 044 E4）与普通 TCP。否决。
5. **给数据沙箱一个网络命名空间（veth）让运行器直连服务器端口**：破坏"数据沙箱没有网络"的不变式。否决。
6. **运行器使用 `@modelcontextprotocol/sdk` 的 Streamable HTTP 客户端**：协议细节现成；但它会跟随某些行为（自动重连、续传、`GET` 推送流、OAuth 发现），可定制的上限有限，且是新的运行器依赖；受限的手写客户端只需要 POST、JSON 与有界 SSE，行为可逐项测试。否决（宪章第 5 条：不新增依赖）。
7. **用 `fetch`（undici）发请求**：缺省跟随重定向、自带名称解析与连接池，要经自定义 dispatcher 才能走 Unix 套接字；`node:http` 的 `request` + `createConnection` 天然不跟随、不解析。否决（规格决定 6）。
8. **隧道连接保持长连接、多次交换**：省掉每次拨入；但跨调用的连接状态（流水线、未读完的正文）使一次调用的残留影响下一次；本地 Unix 套接字 + 回环的建连开销可忽略（T001 E5 测量）。否决。
9. **端点写成 URL 字符串（与 DSH 行的 `url` 一致），以严格语法校验**：作者更熟悉；但 URL 解析器之间的差异（WHATWG 把 `http://0x7f.1/`、`http://2130706433/`、`http://127.1/` 都规范化为 127.0.0.1，反斜杠、IDNA、百分号编码）正是 URL 约束问题的根源；声明里根本没有主机，就没有可约束的主机。否决（规格决定 3）。
10. **跟随同源重定向**：没有已知需求；任何跟随都意味着按服务器的指示再发一个请求。否决（规格决定 5）。
11. **会话失效时透明地重新初始化并重试调用**：对读操作也会重复访问数据源，并掩盖服务器的异常；交给 server 的退避重启，与进程崩溃同一路径。否决（规格决定 8）。
12. **为 HTTP 层的拒绝新增错误码**：数据网关对所有运行器错误给同一固定文本，新码只增加接口改动；具体原因在运行器日志中。否决（规格决定 9）。
13. **服务器请求不应答、直接结束调用**：与 stdio 的行为不一致，且会让发 `ping` 的正常服务器失败。否决（与 stdio 一致：-32601）。
14. **不报告运行器能力，靠新规格在旧运行器上启动失败来"失败即拒绝"**：方向正确但会让滚动升级期间的安装因 `crash-loop` 被停用、需要人工重新启动。否决（规格决定 11）。
15. **把静态分类器改为也认 `streamable-http` 为远端行**：会让只含官方模板行的组合包被判为不可执行；当前的 `mcp-transport-unknown` 是失败即拒绝的方向，数据插件本来就因服务器代码可执行，没有收益。否决（规格决定 13）。
16. **以 `agent: false` 加 `createConnection` 选项走隧道**（初稿）：Node 24 在 `agent: false` 时忽略该选项、静默连接 `localhost:80`。否决（安全 H1），改为 `TunnelAgent`。

## 风险

| 编号（暂定） | 风险 | 缓解 |
|---|---|---|
| R148 | 运行器以 HTTP 解析器处理不可信服务器的响应，解析器缺陷可能影响受信的运行器进程 | Node 严格解析器、头与 1xx 上限、只 identity 编码、每连接一次交换、拿到响应即关闭、正文与流 ≤ 1 MiB、时限；红队超大头与畸形响应；运行器容器本身的能力与 seccomp 不变 |
| R149 | 沙箱内任何进程都能拨入隧道，冒充服务器应答或占满隧道 | 与服务器同一信任域，冒充没有新增能力；运行器持有的空闲拨入 ≤ 并发 + 2，超出即关闭并计数；隧道耗尽时调用在 2 s 内拒绝 |
| R150 | 不支持远端 HTTP MCP 数据服务器：已有 MCP 端点的数据源不能直接接入 | 作者可把客户端逻辑放进沙箱内的服务器、经数据源中继访问；协调者决定 1 |

编号在 R147 之后暂定，若他规格先占用则顺延；实施时写入 `docs/02-architecture/arc42/11-risks.md`，并把 R139 拆分（第 7 项）。

## 需要同步的文档

规格阶段**只**新建本目录。以下改动由实施代理（T002、T010）写入，或交协调者：

1. **`docs/04-api/openapi/data-plugin-runner.yaml`**（T002）：见"接口改动"——`SandboxSpec.transport` / `http`、`/v1/state.transports`、文件与 `/call` 说明；随后 `pnpm gen:contracts`。
2. **`docs/04-api/openapi/internal.yaml`**（T002）：`rejectCode` 说明中 `data-transport-unsupported` 注明"规格 046 起不再因 HTTP 产生，保留给历史版本"。
3. **ADR-0046 注记**（协调者批准）：逐行改正与本规格矛盾的表述——第 41 行（数据声明的启动定义写"HTTP：URL"、凭据"以哪些环境变量名或请求头交给服务器"→ HTTP 为 `{ port, path }` 端点，凭据只经环境变量）；第 61 行（M4"由同一中继把数据平面的 MCP 请求转发到登记的 URL，凭据作为请求头由中继附加……主机与端口必须是本安装已绑定、已钉住的某个数据源"→ HTTP 数据 MCP 服务器与 stdio 一样在数据沙箱内运行，运行器经自有隧道访问沙箱回环，任何 3xx 即拒绝；远端 HTTP MCP 数据服务器不支持，协调者决定 1）；第 104 行（"未覆盖"中的 M4 → 已由规格 046 覆盖）；第 130 行（单测清单中"HTTP 数据 MCP 的 URL 约束"→ 端点约束、无名称解析、重定向拒绝与凭据请求头拒绝）；第 152 行（"只支持 stdio（HTTP 为 9.6a）"→ stdio 与沙箱内 HTTP）。
4. **PRD 注记**（协调者）：REQ-DP-010 第 6 条——"HTTP 数据 MCP 服务器的 URL 只有协议与路径取自数据声明，主机与端口须是本安装已绑定、已钉住的数据源"改为沙箱内形态（端点只有端口与路径、主机恒为数据沙箱回环、任何 3xx 即拒绝、HTTP 层上限），远端形态不支持；REQ-DP-009 第 1 条——数据声明的传输为 `stdio` 或 `http`；原 9.6 实施注记"HTTP 为后续步骤 9.6a"更新。NFR-SEC-008 第 3 条无需改文字（重定向、DNS 重绑定、数字式主机名由本规格测试覆盖）。
5. **kernel-surface**（T010）：#15——配置键清单加 `url` 与 `failOnStartupError`，传输拼写（`streamable-http` → `http`，以 E1 实测为准，含不接受的拼写）与 `McpServerDef.url`；"规格 044 的升级复核"第 1 条加传输拼写、`url` 与 `failOnStartupError`，第 2 条加"停用的 HTTP 行不发起连接"（E2）；#20 停用的 HTTP 数据行不发起连接；#22 的升级复核加静态分类器的传输拼写（`classify.ts` 只认 `http`，可能与方言映射不同，二者分别核对）；新"已知行为"按 E1 / E2 结论；给 9.5a 的说明：rc.2 加入 `mcpRows` 时采用同一拼写与 `urlKey`。
6. **arc42**（T010）：第 8 章数据网关一节加"HTTP 数据服务器经运行器隧道"；第 11 章 R148–R150；**`docs/07-operations/data-plugins.md`**：HTTP 数据插件、运行器 `transports` 与 `runner-transport-unsupported` 告警、因 `data-transport-unsupported` 被拒的旧版本须以新版本重新提交。
7. **R139**（协调者，arc42 第 11 章）：拆分——"HTTP 数据 MCP 服务器"关闭（规格 046）；写工具、`claims` 后置过滤、执行者与 L3 数据访问保留（7.7 / 4.10）。
8. **规格 044 修订记录**（T010）：注记"不做"第 1 条与协调者决定 1 已由规格 046 实现；`data-transport-unsupported` 不再因 HTTP 产生。
9. **路线图与进展日志**（协调者）：9.6a 行的"关联需求"加 NFR-SEC-008 与 REQ-PLG-001；完成标准中的"URL 约束（元数据、回环、数字主机名、DNS 重绑定、重定向）"注记为沙箱内 `{ port, path }` 形态（声明中没有 URL 与主机；运行器只经隧道连接、没有名称解析、任何 3xx 即拒绝）；9.6a 状态；R139 拆分。
10. **docs-gate**（随代码，T005，安全 M1）：新增逐文件的"HTTP 桥不连到别处"静态检查——`apps/plugin-runner/src/data/http-bridge.ts` 与 `tunnel.ts`：从 `node:net` 只导入 `createServer` 与类型；不出现 `connect(`、`createConnection`（`TunnelAgent` 类体内覆写的同名方法除外）、`node:tls`、`node:dns`、`undici`、`fetch(`、动态 `import(`；请求选项对象字面量中不出现 `agent: false` 及 `host`、`hostname`、`port`、`socketPath`、`lookup` 键。`apps/plugin-runner/sandbox/data-init.ts`：`connect(` / `createConnection(` 的第一个参数只能是字面量 `'127.0.0.1'`（以端口为另一个参数）、字面量 `'/run/mcp/t.sock'` 或以 `` `/run/ds/ `` 开头的模板字面量。运行时替身测试（AC2）同时保留。
11. **进展日志与路线图的跟踪后续**（协调者，协调者决定 2）：若 E1 表明 DSH 不接受 `http` 拼写，登记一个针对 REQ-PLG-001 的跟踪后续：修正规格 040 的 `mcp-http` 兼容样例（改用 DSH 接受的拼写并更新 `plugin-fixtures` 清单与兼容测试的期望）。
12. **kernel-port**（T004，随代码）：`McpServerDef` 加可选 `url?: string | null`（端口类型的唯一改动，内核审查已知）；假内核同步。

## 验证方式

| AC | 文件 |
|---|---|
| AC1 | `packages/core/test/data-declaration.test.ts`、`data-intake.test.ts`；`packages/kernel-dsh/test/data-rows.test.ts`（方言单元）、`mcp-servers.contract.test.ts`；`apps/server/test/data-intake.isolation.test.ts` |
| AC2 | `apps/plugin-runner/test/data-http-bridge.test.ts`（模块级替身 `net.createConnection`、`net.Socket.prototype.connect`、`dns.lookup` 计数为 0；运行器回环上的真实监听连接数为 0）、`data-sandbox.test.ts`；`tools/docs-gate/test/http-bridge-static.test.ts`（逐文件静态检查单元）；`e2e/data-plugins/data-runner-http.isolation.test.ts` |
| AC3 | `apps/plugin-runner/test/data-sandbox.test.ts`、`data-tunnel.test.ts`、`data-init-http.test.ts`；`apps/plugin-runner/test/image/data.test.ts`（`pnpm plugin-runner:image:check`）；`e2e/data-plugins/data-runner-http.isolation.test.ts` |
| AC4–AC9 | `apps/plugin-runner/test/data-http-bridge.test.ts`（记录与异常行为的替身服务器经真实 Unix 套接字隧道）；AC4、AC8 另有 `e2e/data-plugins/data-runner-http.isolation.test.ts`；AC7 另有 `apps/server/test/data-runtime.isolation.test.ts` |
| AC10 | `e2e/data-plugins/data-gateway-http.isolation.test.ts` |
| AC11 | `apps/server/test/data-runtime.isolation.test.ts`；`apps/plugin-runner/test/data-api.test.ts` |
| AC12 | `packages/kernel-dsh/test/data-mounts.contract.test.ts`、`mcp-servers.contract.test.ts`；`packages/core/test/data-declaration.test.ts`；`e2e/fixtures/dsh-plugins/synth-data-http/test/server.test.ts`；`tools/stack/src/data-plugin-checks.ts`（冒烟） |
| AC13 | `e2e/data-plugins/data-runner-http.isolation.test.ts` |
| AC14 | `apps/plugin-runner/test/data-sandbox.test.ts`（stdio 规格与命令行的期望值）；规格 044 全部测试回归 |

**依赖边界与静态检查**：`apps/plugin-runner/sandbox/` 不依赖 `src/`；`packages/core/src/data-plugins/` 不依赖 `@deepseek-ai/*`、`kernel-dsh`、`apps/*`；传输拼写只在 `packages/kernel-dsh/src/dialects/`；docs-gate 新增项见"需要同步的文档"第 10 项。

**命令**：`pnpm check`、`pnpm test:contract`、`COMPOSE_PROFILES=isolation pnpm test:isolation`、`pnpm plugin-runner:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm docs:check`、`pnpm lint:api`、`pnpm gen:contracts:check`。

**审查**：`security-reviewer`（必需：出域与隔离相关）、`kernel-boundary-reviewer`（方言改动）、`docs-consistency-reviewer`。

## 实测

T001（实施时填写；不成立的项按"被否决的更简单方案"修订设计并请协调者重新评审）。脚本与输出在 `.tmp/p046/t001/`，不进仓库：

- **E1** DSH 0.2.2-rc.1 的 MCP 客户端行：官方模板形态（`streamable-http`）、`http`、`sse` 与大小写变体（`Streamable-HTTP`、`HTTP`、`STDIO`）分别经 `--dump-config` 的输出形态；DSH 加载时是否接受 `http`（以单机 DSH 与测试桩判定是否发出连接）；`failOnStartupError: false` 时服务器不可达不影响启动。据此确定方言的 `transports` 映射。
- **E2** 产品形态：HTTP 数据行停用后不发起连接；同名会话挂载与 `guling` 并存、工具名 `mcp__synthh__*` 与单机相同。
- **E3** gVisor（插件运行器镜像、同一能力集与 seccomp、`--network=none --host-uds=open`）：沙箱内进程拨入只读挂载的宿主套接字目录中运行器的监听；经该连接与沙箱回环 TCP 拼接后，运行器侧的 `node:http` 请求与 SSE 流式响应逐块到达（不被缓冲到流结束）；对端半关闭与销毁的传播；沙箱内在 `/run/mcp` 创建套接字失败。
- **E4** 官方 TypeScript SDK 的 Streamable HTTP 服务器（实验目录中已有的 `@modelcontextprotocol/sdk`，只在 `.tmp` 实验中使用，不进入产品依赖）在有状态与无状态两种模式下，对运行器的固定请求头、协议版本 `2025-06-18`、`Connection: close` 与"每个请求一条新连接"的应答；它的 `initialize` 用 JSON 还是 SSE；`Host` 校验是否接受 `127.0.0.1:<port>`。
- **E5** 隧道池容量（文档审查 9）：并发 4 个 `tools/call`，每个在事件流中发出服务器请求（需要第二条隧道应答）时池不耗尽、2 s 内取得隧道；据此确定 `data-init` 的空闲拨入数与运行器的 `maxIdle`（T005 以单元测试锁定）。开销：每次调用的拨入与建连开销、隧道上的 1 MiB 事件流耗时、HTTP 数据沙箱的常驻内存与进程 / 线程数（与 stdio 的 ≈ 70 MiB、≈ 50 比较，核对 `pids_limit: 768` 是否仍够 `DATA_SANDBOX_MAX` 个）。


**实测结论（2026-11-21，实施代理）**：

- **E1 成立**（`.tmp/p046/t001/e1.ts`、`e1-results.json`；真实 DSH 0.2.2-rc.1，每个变体一个实例与一个记录桩）：DSH 的 MCP 客户端配置模式只接受 `stdio` 与 `streamable-http`（逐字、区分大小写）。`streamable-http` 行连接测试桩并出现工具；`http`、`sse`、`Streamable-HTTP`、`HTTP`、`STDIO` 的行在 `--dump-config` 中照常列出，但 DSH 不连接、不启动进程、不出现工具（DSH 本身照常启动）。`failOnStartupError: true` 且服务器不可达时 DSH 仍可开会话；`false` 时同样。方言因此为 `transports = { stdio: 'stdio', 'streamable-http': 'http' }`、`urlKey: 'url'`（与第 3 节预期一致）。**`http` 不被 DSH 接受**：规格 040 的 `mcp-http` 兼容样例在单机 DSH 中实际不加载——按协调者决定 2 登记跟踪后续（需要同步的文档第 11 项，交协调者）。DSH 对 HTTP 服务器的请求序列：`server/discover` 探测、`initialize`（协议版本 2025-11-xx）、`notifications/initialized`、`GET` 独立推送流、`tools/list`。
- **E2 成立**（契约 `data-mounts.contract.test.ts` 的 HTTP 两项）：停用的 `streamable-http` 行请求计数 0；单机 DSH（行启用、样例服务器先启动）与古灵形态（行停用、同名会话挂载）的工具名同为 `mcp__synthh__*`。
- **E3 成立**（`pnpm plugin-runner:image:check` 的 HTTP 用例，真实 runsc、`--network=none --host-uds=open`）：沙箱内 `data-init` 拨入只读挂载的运行器套接字并与沙箱回环 TCP 拼接；运行器侧 `node:http` 请求的 SSE 应答经隧道逐块到达（进度通知先于结果，未被缓冲到流结束）；对端关闭向两侧传播（每次交换后补拨）；沙箱内在 `/run/mcp`、`/run/ds`、根上创建套接字失败。
- **E4 成立**（`.tmp/p046/t001/e4.mjs`，实验目录中的 `@modelcontextprotocol/sdk` 1.32.2，不进入产品依赖）：官方 SDK 服务器有状态 / 无状态、SSE / JSON 四种组合都经 `HttpBridge` 完成 `initialize`、`tools/list`、`tools/call`（固定请求头、`Connection: close`、每请求一条连接、协议版本 2025-06-18）；缺省 `initialize` 以 SSE 应答、`notifications/initialized` 回 202。SDK 打开 DNS 重绑定保护时 `allowedHosts` 须写 `127.0.0.1:<端口>`（只写主机即 403，运行器按非 2xx 拒绝启动）——写入运维文档的作者须知。
- **E5 成立**：单元 `REQ-DP-010 并发 4 且每个调用有服务器请求应答时隧道池不耗尽` 与镜像检查（并发 4 个调用全部成功、拨入风暴下运行器只保留 ≤ 6 条）维持 `data-init` 空闲拨入 = 并发 + 1、运行器持有上限 = 并发 + 2。开销：宿主上经隧道每次调用约 1 ms；gVisor 中 P50 约 3 ms；HTTP 数据沙箱启动约 0.5 s、容器内存增量约 67 MiB、进程与线程增量约 63（含 `runsc run` 父进程；stdio 为约 70 MiB / 约 50），`pids_limit: 768` 足够 `DATA_SANDBOX_MAX` 个。

## 修订记录

- 2026-11-21 初稿（draft）。
- 2026-11-21 按两份设计审查与协调者决定 1–3 修订（逐项见规格修订记录）：4.3 以 `TunnelAgent` 取代 `agent: false`、禁止的请求选项键（H1）；需要同步的文档第 10 项逐文件静态检查（M1）；4.3 错误映射为固定标签、`rawPacket` 先做回显检查（M2）；每个响应（含 1xx、3xx、尾部字段）先做回显检查（L1）；不注册升级监听、响应前关闭即拒绝（L2）；4.2 拨入速率、`tunnel-abuse`、空闲连接收到字节即销毁与最长空闲时间（L3）；4.4 服务器请求 id 与应答时限、取消通知只读 4 KiB（L4）；`tools/call` 的响应头等待到整次截止时间（L5）；4.7 `data-init` 的环境与模式（L6）；4.1 第一个终止原因（L7）；第 5 节下发前重新读取能力与沙箱视图的传输（L8）；第 2、3 节 HTTP 行 URL 恰为回环端点、`urlKey` 只在方言、`McpServerDef.url`（L9）；分类器不改（规格决定 13）；E1 加 `sse` 与大小写变体；E5 隧道池耗尽测试；需要同步的文档第 3、5、9、11、12 项。批准（autonomous, 2026-11-21）。
- 2026-11-21 实施记录（实施代理，T001–T009，偏离逐项交协调者复核）：
  - E1–E5 结论见"实测"；E1 证实 DSH 不接受 `http` 拼写（需要同步的文档第 11 项的跟踪后续成立）。
  - 4.6：拒绝原因枚举加 `body-limit`（JSON 正文或通知应答正文超限；原枚举没有对应标签）。
  - 需要同步的文档第 10 项：`data-init` 的静态规则按 Node 的 `connect(port, host)` 签名实现为"两个参数时第二个须是字面量 `'127.0.0.1'`；一个参数时须是字面量 `'/run/mcp/t.sock'` 或以 `` `/run/ds/ `` 开头的模板字面量"（原文"第一个参数只能是字面量 `'127.0.0.1'`"与 Node 签名不符）；HTTP 桥的规则另禁止 `require(`、`net` 等裸模块名与请求选项中的展开（`...`）。
  - 4.1：`SandboxView` 另加 `exitReason`（`process` / `session-lost` / `tunnel-abuse`），隧道滥用的保留退出码为 `-3`；server 把 `session-lost` / `tunnel-abuse` 作为失败码计入退避。
  - 4.3：通知与应答 `POST` 的非 2xx 即拒绝（`initialized` 即启动失败）；取消通知只读 4 KiB、命中回显仍计入凭据回显（`onLeak`）。事件流中服务器请求的应答在交回本次结果之前完成（其回显检查一并生效）。
  - 第 6 节：红队夹具的四个服务器为 `rth`（攻击工具）与 `rti` / `rtj` / `rtk`（凭据作会话 id、非法会话 id、`initialize` 重定向）；"协议版本不受支持"的 `initialize` 只由运行器单元测试覆盖（声明 ≤ 4 个服务器）。
  - 第 5 节：`transport-mismatch`（运行器沙箱视图的传输与声明不一致）经 `crashed()` 处理，与其他失败码一样计入 `failures` / `failure_times`，因而计入退避与崩溃循环判定。
  - 数据改动：`last_failure_code` 的新值另有 `tunnel-abuse` 与 `transport-mismatch`（均符合 `^[a-z0-9-]{1,40}$`）。
  - 第 6 节：`synth-data-http` 的服务器拆为 `server/http.mjs`（只用 Node 内置模块的 Streamable HTTP：JSON / SSE、有状态会话、`Host` 守卫）与 `server/tools.mjs`（四个工具与数据访问），入口 `server/main.mjs` 只做装配；`pg.mjs` / `fhir.mjs` 复制自 `synth-data`。
  - 冒烟：`synthHttpDataPluginChain` 结束后停止该冒烟空间的个人实例（否则多出的个人实例使后续冒烟项 `personal-capacity`）。
  - 第 7 节：AC13 第 6 项（回合外调用）与 AC10 的回合外用例合并在 `data-gateway-http.isolation.test.ts`（同一红队 bundle 探针）；全栈测试复用冒烟的 HTTP 样例安装（凭据引用 `synth-pg-ro-http` / `synth-fhir-token-http`，由 `stack:up` 与原引用同值写入 OpenBao）。
- 2026-11-21 按三项实现审查修订（实施代理；安全"有条件通过"、内核"通过（低）"、文档"修后批准"）：
  - 4.2（安全 M1）：滥用只计非请求拨入（见 4.2），单元 `NFR-SEC-008 合法拨入从不计入滥用：每秒约 30 次调用持续 12 秒不触发 tunnel-abuse，也不拒绝拨入（安全审查 M1）` 与 `NFR-SEC-008 空闲隧道上先发字节或断开计为非请求拨入（安全审查 M1）`；拨入风暴仍触发。
  - 需要同步的文档第 10 项（安全 L1）：`request(` 的第一个参数须是对象字面量（`request-first-arg`）；`node:http` 只允许导入 `request`、`Agent` 与类型（默认 / 命名空间导入与别名即拒绝），裸 `'http'` 等模块名只在导入语句中判定；`data-init` 禁止 `node:net` 的默认 / 命名空间导入，`.connect(` / `.createConnection(` 与 `new Socket(` / `new net.Socket(` 一律拒绝。
  - 4.3（安全 L2）：每条拒绝路径（JSON 的 UTF-8 / 解析 / 大小，SSE 的解析 / 批量 / 服务器请求 id / id 不符 / 超限，超时，状态与头部上限）在拒绝之前对已收到的原始字节做回显检查：运行器从隧道读到的最后 64 KiB 原始字节（`HTTP_LIMITS.rawTapBytes`，覆盖跨分组的畸形头部块的前段）、正文字节、已解码的事件，以及解析错误的 `rawPacket`；原始字节同时以 latin1 与 UTF-8 两种解码匹配（非 ASCII 凭据）。101 响应改为注册 `upgrade` 监听：立即销毁套接字，先对其头部块与其后的字节做回显检查，再以 `upgrade` 拒绝（原"不注册升级监听"——Node 销毁连接而头部从未被检查）。单元 `NFR-SEC-008 每条拒绝路径在拒绝之前对已收到的原始字节做回显检查（安全审查 L2）`（ASCII 与非 ASCII 凭据各 11 种情形）。
  - 内核：契约 `REQ-PLG-001 合成 HTTP 数据插件在单机 DSH 中以同样的工具名运行` 的同名会话挂载改为只提供声明的四个工具名（`startToolServer({ toolNames })`），断言其工具集与单机完全相等；3000 端口被占用即以明确信息失败。
  - 文档：规格 AC2 / AC3 / AC4 / AC8 的全栈测试名以独立用例出现在 `data-runner-http.isolation.test.ts`，断言 AC13 第 5、5、1、4 项记录下的结果（vitest 没有 `test.step`）。
