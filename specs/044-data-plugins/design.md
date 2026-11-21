---
status: approved (autonomous, 2026-11-19)
spec: 044-data-plugins
adrs: [ADR-0046, ADR-0044, ADR-0045, ADR-0047, ADR-0043, ADR-0018, ADR-0019, ADR-0016, ADR-0022, ADR-0024, ADR-0033]
---

# 数据插件与数据网关 设计

## 方案

### 1. 总览

```
入库（规格 041 + 本规格）：
  租户管理员上传 / 平台导入 kind=data 的条目 → 入库宿主 scan 沙箱读出根包 guling-data.json（报告字段）
  → server parseDataDeclaration 复核 → 参考准备按内核版本记录 mcp_servers（方言可选的 mcpServersOf，从不求值）
  → decideDataIntake 逐内核版本判定（声明的行、同名 / 名称不确定的其他行）→ 无安装脚本、无内核导入 → 非作者审核 → published
安装与配置：
  租户管理员 createMarketInstall（tenant | space）→ 登记数据源（运行器只经 DNS 解析 → judgeResolution（含运行器自身地址）→ 钉住）
  → 绑定（数据源 + OpenBao 凭据引用 + 最小权限确认；变化即重开确认）→ server 编排运行器（复核撤回）：
       PUT /v1/installs/{sha}（归档字节 → 无网络安装沙箱：回环视图 + pnpm --frozen-lockfile --ignore-scripts，锁文件恰等于归档锁文件且来源为注册表形式）
       PUT /v1/sandboxes/{key}（长驻数据沙箱：/etc/hosts → 127.0.0.N:沙箱端口，凭据经管道交给 data-init，转发到 /run/ds/N.sock → 运行器中继 → 钉住地址）
       GET /v1/sandboxes/{key}/tools（回显检查）→ data_tools（按安装）.observed_signature → 租户管理员逐工具确认（只能收紧）
会话：
  个人实例组合 = 有效插件集（含数据插件）+ 最后一层 patch 停用数据行（InstanceComposition.dataDisabledRows，计入组合杂凑）
  session/new：toolMounts = guling + 每（安装、服务器）一个同名挂载 <toolBusUrl>/i/<实例>/d/<挂载 id>（只在内核版本有记录且无冲突时）
  → session_data_mounts（恢复时沿用）；运行时宿主取得该实例确切的挂载路径列表
调用：
  DSH ──mcp__synth__count_by_ward──> 中继 dp（确切路径列表、每实例限速、签名标注）──mTLS──> 数据平面个人监听
    传输层门控 → ToolBusService.callData：
      凭据 + 标注 → 会话挂载（auth_data_mount，目录代号）→ 回合门控 → 按会话限速（Valkey，覆盖全部调用）→ egress-flag-stale
      → 目录（按安装已确认 ∩ 签名一致）→ 角色（上限 ∩ 收窄）→ 用途 → L3 拒绝（不调用）→ PDP → preset → 数据范围 → 参数句柄
      → 意图行 data.calling → DataRunnerClient（mTLS + aud=安装 的一次性令牌，不跟随重定向）──> 运行器：stdio JSON-RPC → 数据 MCP 服务器
           运行器：结果 / 工具清单 / 错误对象的凭据回显检查、错误文本不转发、stderr 丢弃、字节 / 时间 / 并发上限
      → 结果处理（以字段为准、无损解析、裁剪、句柄、未登记标识、回显、输入防护、64 KiB、8 000 字符）→ 结果行 data.called → 返回
证据：工作台 gatewayEvidence → GET /api/sessions/{id}/data-evidence → 只读 data.called 审计，按内核版本的适配器判定工具名
```

复用（宪章第 5 条）：

- **数据网关**：`ToolBusService`（规格 010 / 039）原有的凭据解析、回合门控、`egress-flag-stale`、PDP 与输出校验、句柄服务、`redact`、输入防护、审计与 `personalDenied` 原样复用；新增的是数据挂载入口、数据目录与结果的多部分处理。
- **运行器**：插件运行容器（`apps/plugin-runner`，ADR-0043）的镜像、容器设置（容器内 `runsc`、4 项能力、定制 seccomp、只读根、每沙箱 cgroup）、控制密钥文件、外部监督进程与 `@guling/gvisor` 原样复用，新增运行类别 `data`。
- **安装沙箱的回环视图**：入库宿主的 `view-registry.ts` 与 core 的 `registry-view.ts` / `archive.ts`（以副本形式放进运行器的沙箱根，同入库宿主的做法）。
- **中继与标注**：规格 039 的 `dp` 上游与 `@guling/relay-stamp` 不变，只扩展路径允许清单。
- **组合**：规格 042 的按行停用（最后一层 patch）与 `toolMounts`（kernel-surface #5、#20）。
- **入库**：规格 041 的 `scan` 沙箱、参考准备与 `IntakeDecision`；只增加声明字段与核对。

### 2. 核心领域（`packages/core/src/data-plugins/`，不依赖 `@deepseek-ai/*`、`kernel-dsh` 与 `apps/*`）

#### 2.1 数据声明（`declaration.ts`）

```ts
export interface DataDeclaration { format: 1; servers: DataServerDecl[] }
export interface DataServerDecl {
  row: string;                 // 行 id，^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$（同 ROW_ID）
  serverName: string;          // ^[a-z][a-z0-9_-]{0,31}$，不是 guling 且不以 guling 开头
  transport: 'stdio';          // 'http' → data-transport-unsupported（协调者决定 1）
  launch: { runtime: 'node'; entry: string; args: string[]; cwd: string };
  env: Record<string, string>; // 字面量，可含 ${source:<名>:host} / ${source:<名>:port}
  sources: { name: string; protocol: 'postgresql' | 'https' | 'tls'; host: string; port: number }[]; // host/port 为提供方示例
  credentials: { source: string; env: string }[];
  tools: DataToolDecl[];
}
export interface DataToolDecl {
  name: string; kind: 'read' | 'write'; level: DataLevel; purposes: Purpose[];
  fieldLevels?: Record<string, DataLevel>; identifiers?: Record<string, string>; handleParams?: Record<string, string>;
  scopeSupport: 'none' | 'claims'; ownerField?: string; resultFormat: 'structured' | 'json-text' | 'text';
}
export function parseDataDeclaration(raw: unknown, rootFiles: ReadonlySet<string>): DataDeclaration | { code: 'data-declaration-invalid' | 'data-transport-unsupported'; problems: string[] };
```

- 严格解析：任何未知键、`__proto__` / `constructor` / `prototype` 键、超限即拒绝；`problems` 只含键路径与规则名（不含值）。
- 每个工具以 `toolMetaProblem({ kind, level, fieldLevels, identifiers, handleParams })` 核对；`ownerField` 用同一 `PATH` 规则；`resultFormat = 'text'` 只允许级别 ≤ L1 且没有 `identifiers`、`fieldLevels`、`handleParams`（安全 H1）。
- **启动定义**：`normalizeInPackage(p)` 纯字符串运算（拒绝绝对路径、`..`、空段、NUL、C0 / C1、双向控制 U+202A–202E / U+2066–2069、零宽 U+200B–200F / U+FEFF，深度 ≤ 16）；`entry` 须 ∈ `rootFiles`（入库报告中根包的普通文件清单）；`args` 中含 `/` 或以 `.` 开头的项按路径规范化（≤ 32 项、每项 ≤ 256 字节）。
- **环境变量**：值中的占位只能是 `${source:<本服务器的数据源名>:host|port}`，其余 `${` 一律拒绝；`PROTECTED_ENV`：`PATH`、`HOME`、`USER`、`SHELL`、`PWD`、`TMPDIR`、`TZ`、`NODE_OPTIONS`、`NODE_PATH`、`NODE_EXTRA_CA_CERTS`、`NODE_TLS_REJECT_UNAUTHORIZED`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` / `ALL_PROXY`（任意大小写）、任何 `NODE_*`、`npm_*`、`PNPM_*`、`LD_*`、`DYLD_*`、`GULING_*`，以及本服务器 `credentials[].env` 中的名字。
- `dataIntakeProblems(report)`：任何包 `hasInstallScript` → `data-build-unsupported`；审核提示含 `kernel-import` 或任何包名以 `@deepseek-ai/` 开头 → `data-kernel-import`（内核 L3）。
- `decideDataIntake(decl, mcpServers: Record<KernelVersion, McpServerDef[]>, rootName)` → `{ admitted: KernelVersion[], problems }`：对每个参考准备通过的内核版本分别判定（内核 M2）：声明的每个服务器存在 `{ rowId: row, bundle: rootName, serverName, transport: 'stdio' }`；该版本的定义中任何**其他**行的 `serverName` 等于某个数据服务器名或为 `null` → 该版本不接受（安全 M2）；`admitted` 为空 → `data-row-mismatch`。没有 `mcpServersOf` 的内核版本不在 `mcpServers` 中，因此不会被接受（内核 L2）。

#### 2.2 地址判定（`addresses.ts`）

- `validHostname(h)`：RFC 1123 标签、总长 ≤ 253、至少两个标签、末标签不是全数字；拒绝 IP 字面量、`localhost` 及其子域、任何 `inet_aton` 可解析的写法（`/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i`）。
- `ALWAYS_DENIED`（常量，安全 L5）：`0.0.0.0/8`、`127.0.0.0/8`、`169.254.0.0/16`、`100.64.0.0/10`、`192.0.0.0/24`、`192.0.2.0/24`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`224.0.0.0/4`、`240.0.0.0/4`（含广播）、`192.168.65.0/24`（Docker Desktop 宿主网关段）、`::/128`、`::1/128`、`::/96`、`::ffff:0:0/96`、`::ffff:0:0:0/96`、`64:ff9b::/96`、`64:ff9b:1::/48`、`100::/64`、`2001::/32`、`2001:db8::/32`、`2002::/16`、`fe80::/10`、`fec0::/10`、`ff00::/8`；IPv4 映射的 `::ffff:a.b.c.d` 先转为 IPv4 再判定。
- **部署部分**（安全 M6）：`DATA_ALWAYS_DENY` **逐个列出**古灵的每个服务网段与宿主地址（开发 compose 由 `tools/stack` 从 compose 文件生成，列出除 `dsnet-*` 以外的全部网段；生产为集群网段、节点地址）；不使用"全部服务网段减去例外"的写法。
- **运行器自身地址**（安全 M6）：运行器在 `/v1/state.interfaceAddresses` 报告自己全部接口地址；server 判定时并入永远拒绝集合，运行器中继以自己实时读到的接口地址同样复核。
- `judgeResolution({ hostname, port, a, aaaa }, allowlist, denied)` → `{ ok: true, entryId, pins } | { ok: false, reason: 'resolve-failed' | 'always-denied' | 'outside-allowlist' | 'mixed' }`（同初稿；`reason` 只进审计，接口一律 `source-not-allowed`，安全 L11）。
- `allowlistEntryProblem({ cidr, ports, hostSuffix })`：与永远拒绝集合（含部署部分）有交集 → `always-denied-overlap`；IPv4 前缀 < /16 或 IPv6 前缀 < /48 → `too-wide`；`ports` 1–32 项、1–65535；`hostSuffix` 为合法域名后缀。
- `pinsProblem(pins, denied)`：运行器中继在每次连接前调用。
- **开发例外标记**（安全 M6）：开发形态的配置带 `GULING_DEV_DATA_CARVEOUT=1`（表示 `DATA_ALWAYS_DENY` 未包含 `dsnet-*`）；部署形态由 `GULING_DEPLOYMENT`（`compose-dev` / `compose-prod` / `k8s`，必填）给出，server 与运行器在 `GULING_DEPLOYMENT` 不是 `compose-dev` 时见到该标记即拒绝启动。
- **控制网络子网**：运行器控制网络接口所在的**子网前缀**（不只是接口地址）无论标记与配置如何，一律加入永远拒绝集合（`/v1/state.controlSubnets`）。

#### 2.3 工具确认（`confirmation.ts`）

- `toolSignature({ name, description, inputSchema })` = SHA-256（规范化 JSON）；`description` > 2 KiB 或 `inputSchema` > 16 KiB → `tool-metadata-too-large`（不可确认）。
- `confirmationProblem(declared, confirmed)`：逐字段只能收紧（同初稿）；写工具 → `write-unsupported`。
- 确认的键是（安装 id、归档杂凑、服务器、工具）（安全 M3）；`carryOver(prev, next)` 只在**同一安装**的相邻版本之间、声明与签名都未变时沿用；`reopenAll(installId, 'binding-changed')` 在绑定变化时把该安装全部已确认工具改回 `pending`。
- `toolDescriptorOf(...)` → `ToolDescriptor`：`name = dp.<挂载 id>.<工具名>`（总线内部名：审计、PDP 白名单项与 preset 快照使用；从不给模型）、`connector = 'dp-<安装 id>'`（句柄命名空间）、`tool`、`kind: 'read'`、确认的级别与字段声明；另带 `data: { installId, archiveSha256, server, mountId, purposes, scopeSupport, claimsAccepted, resultFormat, roles, sandboxKey, runnerId }`（不进 PDP 输入）。
- `effectiveRoles(ceiling, roles)`（安全 L7）：`null` 表示不限；空数组或交集为空表示**拒绝全部角色**；判定一律取 上限 ∩ 收窄；空间负责人写入的 `roles` 必须 ⊆ 上限（上限非 `null` 时），否则 400 `roles-invalid`；租户管理员调低上限时，在同一事务中把已存的 `roles` 与新上限求交并审计（`data-plugin.space-roles { narrowedBy: 'ceiling' }`）；PUT 中省略的字段保持不变。

#### 2.4 挂载与键（`mounts.ts`）

- `mountIdOf(installId, serverName)` = base32 小写（SHA-256(`dm1\0` + installId + `\0` + serverName)）前 16 字符；`sandboxKeyOf(installId, sha, server)` = `sb-` + 同法前 20 字符。
- `dataMountsOf(composition, versions, kernelVersion)`：取实例当前挂载代 `plugins[]` 中 `kind = 'data'` 的归档；只保留 `mcp_servers[kernelVersion]` 存在且该内核版本在 `admitted` 中的版本（内核 M2）；**冲突**（安全 M2）：组合中所有归档在该内核版本的 MCP 定义里，任何其他行的服务器名与某数据服务器名相同或为 `null`、两个数据服务器同名、与 `guling` 同名 → 该数据插件整体不挂载，返回 `conflicts`（`me/plugins` 标"名称冲突"，审计 `data-plugin.mount-conflict`）。
- `dataDisabledRowsOf(composition)`：被挂载的数据插件的全部数据行（不挂载的数据插件的数据行**同样停用**——宁可没有，也不在实例中启动一个没有凭据的同名服务器）。
- `mountUrlOf(toolBusUrl, instanceId, mountId)` = `<toolBusUrl>/i/<实例>/d/<挂载 id>`：在 core 中由与 `guling` 挂载相同的基址（`SessionService` 配置 `personal.toolBusUrl`）推出（内核 L5），不经方言。
- 会话恢复沿用 `session_data_mounts` 的记录（不可修改）；不追加新挂载。

#### 2.5 结果处理（`result.ts`）

```ts
export function processDataResult(raw: unknown, tool: DataToolDescriptor, allowed: DataLevel, ctx: {
  handle?: (type: string, raw: string) => string; formats: IdentifierFormat[]; maxJsonBytes: number;
}): { value: unknown; redacted: number; undeclared: Record<string, number>; dropped: number } | { refused: string };
```

1. `raw` 取 `content`（≤ 64 项）、`structuredContent`、`isError`，其余键丢弃。
2. **分类**（安全 H1）：JSON 部分 = `structuredContent` 与 `resultFormat = 'json-text'` 时每个可解析的 `text` 部分（不可解析的 `text` 部分丢弃）；`fieldsDeclared = identifiers ∪ fieldLevels ∪ handleParams 非空`。**只有** `resultFormat === 'text'`（声明规则保证 ≤ L1 且无字段声明）时处理 `text` 与 `resource.text`；`structured` 与 `json-text` 下全部非 JSON 部分一律丢弃（不论是否有 JSON 部分）；`blob`、`image`、`audio`、`resource_link`、未知类型一律丢弃。`fieldsDeclared` 而没有 JSON 部分 → `refused: '结果无法按字段裁剪'`。
3. **无损解析**（安全 M5）：JSON 文本用保留数字原文的解析器（`JSON.parse` 的 reviver 第三参数 `context.source`，Node 24 可用；`structuredContent` 由运行器以原始文本交回、数据平面同样以该方式解析）；对每个数字原文计算**尾数的有效数字**——指数（`e` / `E`）之前的全部数字，不计小数点与前导零——≥ 12 位，或整数超出 `Number.isSafeInteger` 范围 → 命中 `long-number`，按 L3 裁剪（`110105199001011234`、`1.10105199001011e17`、`0.000110105199001` 都命中；`12345678901` 不命中）。
4. JSON 处理：`redact`（规格 010 / 012 原函数）→ `undeclaredScan`（深度 ≤ 64、节点 ≤ 100 000，超出即 `refused: '结果过大'`）：字符串值、对象键、数字原文执行 `sensitiveFindings` 与 `formats`；值命中 → `[已裁剪：L3]`；键命中 → 父对象整体 `[已裁剪：L3]`。
5. 文本处理：命中即整段 `[已裁剪：L3]`。
6. `isError: true`：运行器只交回固定错误码（设计 4.4），文本恒为"工具返回错误（详情已隐藏）"。

之后由总线做回显检测、输入防护、64 KiB 保护（在截断之前），再截断到 `DATA_GATEWAY_RESULT_MAX_CHARS`（缺省 8 000，可在 2 000–16 000 之间配置，16 000 为硬上限，越界即启动失败，协调者决定 4）。

#### 2.6 凭据回显（`credential-echo.ts`，运行器与测试共用）

`credentialEchoes(strings: Iterable<string>, secrets: readonly Buffer[]) → boolean`：指纹（原文；base64 与 base64url 各三种对齐的稳定子串；十六进制大小写；两种 URL 转义；JSON `\uXXXX` 全量转义）对每个输入字符串做子串匹配。运行器的输入为服务器输出的**原始 JSON-RPC 行**（覆盖数字原文、键与全部内容部分）加上解码后的每个字符串与键；`/tools`、`/tools-live` 的输出与 JSON-RPC 错误对象（检查后丢弃，不转发）同样处理（安全 M4）。

#### 2.7 数据网关（`tool-bus.ts` 扩展）

- 端口：

```ts
export interface DataMountSource {
  /** One round trip (auth_data_mount): this credential's session mount, install state, roles, runner, catalog generation. */
  mount(credentialHash: string, mountId: string): Promise<DataMountContext | { refused: DataMountRefusal } | undefined>;
  /** data_tool_catalog(p_credential_hash, p_mount): tenant, sha, server and install derived from the mount row (security L8). */
  catalog(credentialHash: string, mountId: string): Promise<{ generation: number; tools: DataToolDescriptor[] }>;
}
export interface DataInvoker { call(ref: DataToolRef, tool: string, args: Record<string, unknown>, meta: { claims?: string }): Promise<RawDataResult>; }
export interface RateLimiter { take(sessionId: string, turnKey: string): Promise<'ok' | 'minute' | 'turn'>; }
export interface DenialThrottle {
  /** First denial of (session, reason) in the current minute window → audit; later ones only increment the counter. */
  first(sessionId: string, reason: string): Promise<{ audit: boolean }>;
  /** Sweeper (≥ once a minute): GETDEL every closed window's counter; one summary row per key. */
  drain(): Promise<{ sessionId: string; reason: string; mount: string | null; suppressed: number }[]>;
}
```

- `ToolBusService` 的个人与创作分支在 `tools/call` 一开始调用 `rateLimiter.take`（协调者决定 3，`guling` 挂载同样适用）；`rate-limited` 与 `outside-turn` 的拒绝经 `DenialThrottle`（Valkey）：每会话每原因每分钟窗口第一条写审计，其后只 `INCR` 计数键（`dg:d:<会话>:<原因>:<挂载或 guling>:<分钟>`，`EXPIRE 180`）；数据平面的清扫任务每 30 秒以 `GETDEL` 读出并清零已关闭窗口的计数键，每个键写一条汇总审计（数据挂载 `data.called`、`guling` 挂载 `tool.denied`；`decision: deny`、`reason`、`suppressed: n`、没有 `callId`）；汇总审计写入失败即重试（计数已取出，保存在进程内的重试队列，告警）；Valkey 不可用 → 每条拒绝都审计。
- `callData(instanceId, credential, mountId, toolName, args)`：
  1. `resolve` → 个人实例（`authoring` → `data-not-in-authoring`，其余 → 404）；
  2. `mount` → 不存在 `data-mount-not-found`；`refused`（安装停用、版本退役、数据源停用、沙箱非就绪、运行器不可用）→ `data-plugin-unavailable` / `data-version-retired`；
  3. 回合门控（`outside-turn`）→ 限速 → `egressFlagStale`；
  4. 目录：进程内缓存按（挂载、代号）键，`mount` 返回的代号不同即重新读取（安全 L4）；另以运行器 `tools-live`（60 s 缓存）比对签名；
  5. 角色（`effectiveRoles`）→ 用途 → 确认级别 L3 → `level-exceeds-personal-instance`（不调用运行器，协调者决定 2）→ `decideFor`（PDP 白名单项按角色加入内部名）→ `personalCap` → **preset**：`presetAllows` 对数据工具同样适用（快照非空时须列出 `dp.<挂载 id>.<工具名>`，协调者决定 5）→ 数据范围；
  6. `resolveHandles`（命名空间 `dp-<安装>`）；
  7. **意图行** `data.calling`（同步，失败即拒绝，协调者决定 6）；
  8. `DataInvoker.call`（`claims` 时附签名声明）；运行器错误：`credential-leak` → 拒绝并审计 `data.credential-leak`；其他 → "工具暂不可用"；
  9. `processDataResult` → 回显检测 → 输入防护 → 64 KiB 保护 → 截断；
  10. 结果行 `data.called`（同步，失败即作废）；发会话事件，载荷为 `{ server, tool }`（从不构造内核形态的工具名，内核 M3）。
- `involvesPatientData` 的输入加入数据工具（确认级别、标识、`handleParams`）与绑定的数据源数；`executable` 判定中组合含数据挂载即为真（安全 L14）。
- 写工具：目录从不包含。

#### 2.8 管理服务（`data-plugin-service.ts`）

`DataPluginService`（server 组合根注册）：

- `putAllowlistEntry` / `deleteAllowlistEntry`：只限平台管理员；删除后对该租户每个数据源以钉住的地址重新 `judgeResolution`，不再合格即停用。
- `registerSource(p, input)`：`validHostname` → 409 `source-exists` → 运行器 `resolve` → `judgeResolution`（并入运行器最近报告的 `interfaceAddresses`）→ 插入；拒绝时接口只给 `source-not-allowed`，原因写审计 `data-source.rejected { reason }`（安全 L11）。
- `putBindings(p, installId, bindings)`：同初稿；凭据引用归属写入 `data_credential_refs`（主键 `(tenant_id, credential_ref)`，安全 L8）；绑定有变化 → `reopenAll(installId)` 与 `reconcile`。
- `confirmTool`、`putSpaceRoles`（租户管理员写上限、空间负责人写收窄，`effectiveRoles` 核对）。
- `restart(p, installId)`：停用原因为 `credential-leak` 时，要求该安装每个绑定的 `credential_ref` 都不同于停用时记录的引用（`data_plugin_runtime.leaked_refs`），否则 409 `credential-rotation-required`（安全 M4）；审计 `data-plugin.restarted`。
- `reconcile(installId)`：同初稿；每次 `PUT /v1/installs` 之前复核该版本仍可安装（安全提示）；凭据回显报告 → **第一次即**停用（`credential-leak`）并记录当时的引用。
- `evidence(p, sessionId, toolCallId?)`：`data_called_for_session(p_session, p_member, …)`（函数内核对会话属于该成员，安全 L8）；名称判定见第 8 节。
- 保护性 / 授予性动作的审计规则同初稿。

#### 2.9 有效插件集与入库（`market/*`、`dsh-plugins/effective-set.ts`）

- `MarketService.parseEntry` 接受 `kind: 'data'`（只限租户管理员上传与平台导入）；`installs.ts`：`data` 条目只限租户管理员、范围 `tenant | space`；同一范围内服务器名冲突 409 `data-server-name-conflict`。
- `PluginArchiveRef` 加 `kind: 'dsh' | 'data'` 与 `dataServers?: { row; serverName }[]`、`dataAdmittedKernels?: string[]`；规格 043 的 `AuthoringPluginSet` 已排除 `kind = 'data'`。
- 入库：`scan` 沙箱报告 `dataDeclaration`；参考准备对每个内核版本以方言 `mcpServersOf`（存在时）提取定义，写 `mcp_servers = { [内核版本]: McpServerDef[] }`；`dataIntakeProblems` 与 `decideDataIntake` 判定；结果写 `data_declaration` 与 `data_admitted_kernels`。规格 041 中"参考行只是一致性数据"的说明修订为：参考行仍只是一致性数据，但 **MCP 定义是数据插件入库与挂载的判定依据**（只取字面量、从不求值）。
- `RevocationListener` 加入 `DataPluginService.onRevoked`。

### 3. 内核端口与方言（`packages/kernel-port`、`packages/kernel-dsh`）

**kernel-port 改动**（内核 L1）：

| 位置 | 改动 |
|---|---|
| `InstanceComposition.dataDisabledRows: string[]` | 新字段（排序），**计入组合杂凑**；方言写入最后一层 patch，与 `memberDisabledRows` 同一机制（含基础行即抛 `KernelError('invalid-profile')`） |
| `ProfilePreparation.mcpServersOf?(dumpConfigText): McpServerDef[]` | **可选**（内核 L2）；`McpServerDef = { rowId: string; bundle: string \| null; serverName: string \| null; transport: 'stdio' \| 'http' \| 'unknown' }`——端口枚举，DSH 的传输拼写到枚举的映射只在方言中；无法静态确定的字段为 `null` / `'unknown'`，从不求值。方言没有它即不接受数据入库与挂载 |
| 期望行清单 | 数据行在 `expectedRows` 中为**停用**（规格 040 / 041 的核对随之比较） |
| 假内核 | `mcpServersOf`（读夹具的期望定义）与 `dataDisabledRows` 的等价实现 |

端口改动只有上表的 `dataDisabledRows` 与可选的 `mcpServersOf`。证据判定使用 `KernelAdapter` 上已有的 `mountedToolName(server, tool)` 与 `toolOrigin(name)`，不改动它们。

- **不新增能力位**：数据挂载使用已有的 `toolMounts`（#5）与按行停用（#20）。
- 挂载地址由 core 的 `mountUrlOf` 从 `personal.toolBusUrl` 推出（内核 L5），`driver.mcpServer` 不变。
- 工作台与 core 的工具来源归属（`gulingMounts`）加入本会话的数据挂载名（内核 L4），数据挂载的工具计为古灵挂载而不是插件工具。
- **契约测试**（真实 DSH，每个受支持内核版本）：
  - `mcpServersOf` 对合成样例给出 `{ rowId: 'synth-mcp', bundle: '@guling-sample/synth-data', serverName: 'synth', transport: 'stdio' }`；`!!js` 字段为 `null`；
  - 数据行停用后以同名会话级挂载指向测试桩，模型可见工具名不变、与 `guling` 挂载并存（E2）；
  - **同名行**（E2）：组合中另有一个启用的同名 stdio 行时 DSH 的实际行为（哪一个生效、是否报错）——记入 kernel-surface"已知行为"，产品侧以冲突即不挂载处理；
  - 停用的 stdio 行是否启动进程；一个行定义多个服务器时的输出形态（#20）；
  - 会话恢复时改变 `mcpServers` 集合的行为（#13）——产品侧恢复时沿用记录的挂载。
- **kernel-surface**（T016，需要同步的文档第 8 项）：#5、#9、#13、#15（`mcpServersOf`）、#20 与新的"已知行为"（同名 profile 行与会话挂载；传输拼写到端口枚举）；运行器中 pnpm 与运行时镜像无关的说明。

### 4. 数据插件运行器（`apps/plugin-runner`，`RUNNER_CLASS=data`）

#### 4.1 进程与监听

- 同规格 038：受信的运行器进程（容器内唯一可调用 `runsc` 者）+ 外部监督进程容器；`RUNNER_CLASS=data` 时只启用本节接口。新增 `src/data/{main,api,install,sandboxes,stdio-bridge,relay,credentials,limits,interfaces}.ts`、沙箱根 `sandbox/data-init.ts`、`sandbox/data-install.ts` 与 core 副本（`archive.ts`、`registry-view.ts`）。
- **监听**：`:8443` 只绑定在控制网络（`data-run-*`）上的地址（`DATA_RUNNER_LISTEN`），不在数据源网络上监听（安全 M6）；TLS 1.3、要求客户端证书；路径授权同 `data-plugin-runner.yaml`。
- **固定**：`RUNNER_TENANT_ID`；服务端证书 SAN 含 `tenant-<租户 id>.data-runner`（安全 L1）。server 与数据平面以 `DATA_RUNNERS=<runnerId>:<tenantId>@<url>` 连接，核对证书中的租户与配置一致、与令牌 / 请求的租户一致；数据平面按 `data_plugin_runtime.runner_id`（经 `auth_data_mount` 返回）选择运行器，并核对该运行器的固定租户。两个客户端都设置不跟随重定向（`redirect: 'error'`，任何 3xx 即失败，安全 L2）。
- **pnpm**：运行器镜像中的 pnpm 版本与 SHA-256 在 `apps/plugin-runner/image` 中单独固定（与 DSH 运行时镜像无关，内核 L3）。

#### 4.2 安装

- `PUT /v1/installs/{sha256}`：流式写入 tmpfs 并计算 SHA-256，不符即 400；不解包。
- 一次性 OCI：只读根（Node、pnpm、`data-install.ts`、`view-registry.ts`、core 副本）；`/in` 只读；`/out` ← 新建空目录；无网络；uid 65534、无能力；1 GiB / 128 pids / 1 核；`DATA_INSTALL_TIMEOUT_MS`。
- `data-install.ts`：回环视图（只含该归档的包）→ 写入只依赖根包的 `package.json` 与归档锁文件 → 常量形状 `pnpm install --frozen-lockfile --ignore-scripts`（指向回环视图；其余配置经沙箱 HOME 中的固定配置，T001 E3 确定）→ 规范化比较安装后的锁文件与归档锁文件；每项的解析来源必须为注册表形式并带完整性值，`link:`、`file:`、tarball 地址、git 即失败（安全 L15）→ stdout 一行 JSON。

#### 4.3 数据沙箱

- 输入（`SandboxSpec`）：`installId`、`tenantId`、`archiveSha256`、`server`、`rootPackage`（必填，npm 包名规则，安全 L13）、`launch`、`env`（占位已由 server 替换）、`sources`、`credentials`（引用）、`claimsKeys`（`kid` → 公钥）。运行器再次以 core 规则核对启动定义、环境变量与 `rootPackage`。
- **端口映射**（安全 L12）：每个数据源的沙箱端口 = 登记端口（≥ 1024）或 `10000 + 登记端口`；server 替换端口占位时使用沙箱端口；沙箱中任何进程都没有能力。
- OCI：只读根；`/pkg` 只读；`/etc/hosts`（`127.0.0.1 localhost` + 每个数据源 `127.0.0.<2+index> <登记主机名>`）只读绑定；`/run/ds` 只读；`/etc/guling/ds-ca.pem` 只读；无网络；uid 65534、无能力；`DATA_SANDBOX_LIMITS`；`--host-uds=open`；**不开启** `runsc` 的 `--debug`、`--strace` 与调试日志目录（安全 M1，单元测试锁定命令行）。
- **凭据交付**（安全 M1）：运行器读取凭据（OpenBao AppRole；只保存在运行器进程内存中，直到该沙箱停止）后，经 `runsc run` 继承的一个匿名管道（文件描述符 3）把 `{ 变量名: 值 }` 的 JSON 写给 `data-init.ts`，写完即关闭管道（运行器内存中的副本保留到沙箱停止，用于回显检查，停止时清零）；`data-init.ts` 读一次、关闭描述符，只把它们加入**服务器子进程**的环境；凭据从不出现在 OCI `config.json`、`process.env` 配置、命令行或任何文件中。沙箱启动完成后运行器删除该沙箱的 OCI 包目录。
- 进程 1 `data-init.ts`：建立回环转发（`127.0.0.<2+index>:<沙箱端口>` → `/run/ds/<index>.sock`）→ 读凭据管道 → 以 `node <cwd>/<entry> <args>` 启动服务器（`cwd` 为 `/pkg/node_modules/<rootPackage>/<cwd>`），stdin / stdout 即沙箱 stdio（MCP），stderr 到 `/dev/null`。
- 环境：`PATH`、`HOME=/tmp`、`NODE_EXTRA_CA_CERTS=/etc/guling/ds-ca.pem`、`GULING_CLAIMS_KEYS`（声明验证公钥，非机密）、声明的字面量。
- **回环地址与中继按登记数据源分配**：同一沙箱中绑定到同一登记数据源的多个逻辑数据源共用一个回环地址、一个沙箱端口与一个中继套接字；`/etc/hosts` 每个登记主机名一行。
- **声明密钥**：声明令牌（`typ: data-claims`）的签名密钥与调用令牌（`typ: data-call`）的签名密钥分开；运行器的调用接口只接受 `typ: data-call`。声明公钥轮换时，server 重建每个启用了 `claims` 的数据沙箱（新沙箱就绪后切换）。

#### 4.4 stdio 桥与错误

- 同初稿（运行器分配 JSON-RPC id、并发 ≤ 4、单行 ≤ 1 MiB、时限 30 s、通知丢弃、服务器发起的请求回错误、超时取消）。
- **错误不转发**（安全 M4）：服务器的 JSON-RPC `error` 对象与 `isError` 结果中的文本从不交回；运行器只交回固定错误码 `tool-error`（`isError: true`）、`invalid-params`（-32602）、`method-not-found`（-32601）、`server-error`（其他）。错误对象同样先做回显检查（命中即 `credential-leak`）。

#### 4.5 中继

- 每个（沙箱、**登记数据源**）一个 Unix 套接字监听（同一登记数据源的多个逻辑数据源共用）；每个连接：`pinsProblem`（含实时读取的自身接口地址与控制网络子网前缀）复核 → 按钉住地址连接**登记端口** → 双向转发；每沙箱 ≤ 16 个并发连接、空闲 5 分钟断开、记录字节数。

#### 4.6 回显检查

- 服务器输出的原始 JSON-RPC 行（`/call` 结果与错误对象）以及 `/tools`、`/tools-live`；命中 → 502 `credential-leak`，在 `/v1/state` 的该沙箱中 `credentialLeaks + 1`；server 第一次见到即停用该安装。

#### 4.7 解析与接口地址

- `POST /v1/resolve` 同初稿。`/v1/state.interfaceAddresses`：运行器容器全部接口的地址；`/v1/state.controlSubnets`：控制网络接口所在的子网前缀（一律并入永远拒绝集合）。

#### 4.8 状态与崩溃

- `GET /v1/state` 报告 `runnerId`、`tenantId`、`bootNonce`、`sandbox`、`interfaceAddresses`、沙箱列表（`state ∈ {starting, ready, exited}`、`restarts`——**server 下令的重启次数**、`credentialLeaks`、连接数）；沙箱进程退出即 `exited`，是否重启由 server 决定。

#### 4.9 外部监督进程的判定（文档 M1）

数据类别的长驻沙箱沿用规格 038 第 3a 节的外部监督进程与 `/v1/verify`。数据类别对 `Verdict` 各字段的定义与映射为 `DataRunner.verdict`：

| `Verdict` 字段 | 数据类别中的含义 | 映射 |
|---|---|---|
| `runnerInstance` | 被监督容器 cgroup 目录的 inode 号（不变） | 与 server 上次记录的值不同 → `restarted`（全部沙箱视为丢失，按数据库重建） |
| `residualCgroups` | **重新定义**：运行器容器下不在 server 已知"就绪 / 启动中"沙箱集合中的每沙箱子 cgroup 数（监督进程报告子 cgroup 名称清单，server 比较） | > 0 → `residue`（停止使用并回收运行器） |
| `limitsMatch` | 容器与每沙箱 cgroup 的上限与配置一致 | `false` → `residue` |
| `processCount` | **重新定义**：运行器进程树中不属于任何沙箱 cgroup 的进程数（基线为运行器进程本身） | 超出基线 → `residue` |
| `callsDirEmpty` | 不适用（数据类别没有每次调用目录），恒报告 `true` | — |
| `runscStateEmpty` | 不适用（长驻沙箱的 `runsc` 状态目录不为空是常态），恒报告 `true`；残留由 `residualCgroups` 判定 | — |
| `clean` | 按上述数据类别的定义计算 | — |
| 不可达或超时 | — | `unavailable`（该租户的数据挂载拒绝 `data-plugin-unavailable`） |

全部字段正常且 `runnerInstance` 未变 → `ok`。为报告子 cgroup 名称清单，`Verdict` 需要新增可选字段 `sandboxCgroups: string[]`（只在数据类别出现）——这是 `plugin-supervisor.yaml` 的**形状改动**，列入"需要同步的文档"第 4 项。运行器自报的状态只作诊断，判定只认 `Verdict`。

### 5. 数据平面（`apps/data-plane`）

- `mcp.ts`：个人监听的路径正则改为 `^/mcp/i/(<实例>)(?:/d/([a-z2-7]{16}))?$`（原始目标，不规范化）；带挂载 id 时以同一 `transportGate` 后构建一个**名为该服务器名**的 MCP 服务器：`tools/list` → `bus.visibleDataTools`（返回运行器观察到的名称、说明、输入模式，与确认签名比对），`tools/call` → `bus.callData`。生产监听（共享实例）与非生产监听对带 `/d/` 的路径 404。
- `data-mounts.ts`：`PgDataMountSource`（`auth_data_mount`、`data_tool_catalog(p_credential_hash, p_mount)`）。
- `data-runner-client.ts`：运行器取自 `auth_data_mount` 返回的 `runner_id`（安全 L1），地址与固定租户取自 `DATA_RUNNERS=<runnerId>:<tenantId>@<url>`，两者与证书身份中的租户须一致；mTLS（客户端证书 `data-plane`）+ 一次性令牌；`redirect: 'error'`；响应 ≤ 1 MiB；`structuredContent` 以原始文本交回、以无损方式解析（设计 2.5）；超时 `DATA_CALL_TIMEOUT_MS + 2 s`。
- `rate-limit.ts`：`ValkeyRateLimiter`（`MULTI` 中 `INCR dg:m:<会话>:<分钟>` 与 `INCR dg:t:<会话>:<回合开始的毫秒>`）；`ValkeyDenialThrottle`（`SET … NX EX 180` 判第一条、其后 `INCR`；清扫以 `GETDEL`，见 2.7）。任何异常即抛错（调用方拒绝 `rate-unavailable`；节流不可用时每条都审计）。
- **限速注入**（协调者决定 3）：`busFor('personal')` 与创作监听的总线（规格 043 的 `busFor('authoring')`）都注入 `rateLimiter` 与 `denialThrottle`；生产与非生产监听（共享实例）不注入。
- 创作监听（规格 043）：带 `/d/` 的路径一律 403 `data-not-in-authoring` 并审计。
- 配置：`DATA_GATEWAY_RESULT_MAX_CHARS` 解析时只接受 2 000–16 000（缺省 8 000，16 000 为硬上限），越界即启动失败（配置单元测试，协调者决定 4）。
- 组合根另注入 `dataMounts`、`dataInvoker`、`identifierFormats`（`IDENTIFIER_FORMATS`，与 server、网关同源）、声明签名密钥（`platform/data-plane/claims`）。

### 6. server

- **配置**：`DATA_RUNNERS`（`<runnerId>:<tenantId>@<https 地址>,…`，安全 L1）；控制密钥从 OpenBao `platform/server/data-runner/<id>` 读取（环境变量中出现即启动失败）；`DATA_SOURCE_REFRESH_MINUTES`、`DATA_SANDBOX_DRAIN_MINUTES`、`DATA_ALWAYS_DENY`（逐个列出的服务网段）；开发例外标记规则见 2.2。
- **运行器固定**：启动与每分钟取 `/v1/state`，核对证书身份、配置与 `data_runner_pin(runnerId, tenantId)` 三者一致；记录 `interfaceAddresses` 供登记判定；不一致 → 不再使用、告警 `data-runner.pin-mismatch`。
- **会话**：`SessionService.create` 在个人实例分支调用 `dataMountsOf(当前挂载代的组合, 版本, 内核版本)`，把挂载写入 `session_data_mounts` 并以 `mountUrlOf(personal.toolBusUrl, 实例, 挂载 id)` 作为 `toolMounts` 交给内核端口；同时把该实例确切的挂载路径列表交给运行时宿主（中继允许清单，安全 L6；`runtime-host.yaml` 同步）。`resume` 沿用记录的挂载（不追加）。创作与共享实例没有数据挂载。组合计算把 `dataDisabledRowsOf` 写入 `InstanceComposition.dataDisabledRows`（计入组合杂凑）。
- **声明公钥分发**：数据平面的声明签名公钥（`kid`、公钥）由 server 从 OpenBao 的公开字段读取，随 `SandboxSpec.claimsKeys` 下发；轮换期间新旧两把并存。
- **定时任务**：数据源刷新；沙箱对账（每分钟）；排空到期的旧版本沙箱停止；意图行与结果行对账（以系统角色经定义者函数 `data_calls_unmatched(p_tenant, p_since)` 逐个遍历活跃租户，每 5 分钟；有 `data.calling` 而 5 分钟内无 `data.called` 即告警）。
- **接口**：`data-gateway.yaml` 全部操作（`apps/server/src/routes/data-plugins.ts`）；会话证据接口。
- **命令行**：`pnpm secrets:data-source put <租户> <引用>`（从标准输入读取凭据，写 OpenBao，长度 ≥ 16，不回显）与 `list`（只列引用）。

### 7. 模型网关（NFR-SEC-009）

- 个人监听（规格 039）与创作监听（规格 043）的每个 `POST /v1/chat/completions`：在 EgressGuard 判定之后、转发之前同步写 `model.requested`（字段同初稿：`instanceId`、`memberId`、`spaceId`、`purpose`、`instanceClass`、`kernelVersion`、`compositionHash`、`domainOnly`、`model`、`route`、`requestSha256`、`findings` ≤ 32 条）；失败即 503 `audit_unavailable`。`auth_model_instance` 增加返回 `kernel_version`、`composition_hash`。共享实例不变。

### 8. 工作台（`apps/workbench`）

- `evidence/source.ts`：`gatewayEvidence(fetcher)`：调用证据接口，把每条记录映射为标签与值后 `mint`；标签：数据插件、版本、服务器与工具、判定、数据级别、裁剪字段、句柄化标识、未登记标识、结果大小、耗时、对应方式、说明。值去除双向与零宽字符、≤ 200 字符。接口失败时显示"数据证据暂不可用"。
- 会话页把 `gatewayEvidence` 传给 `EvidencePanel`；docs-gate 静态检查 `mint(` 只出现在 `evidence/source.ts`。
- **工具名判定**（内核 M3）：证据接口在 server 端以审计记录中 `kernelVersion` 对应适配器上已有的 `toolOrigin` 与 `mountedToolName` 判定；工作台的工具匹配只使用 core 计算的来源（`tool.call` 事件的来源字段，由 `toolOrigin` 得到 `server`）与 `pep.decision` 新增的可选 `server` / `tool` 字段，**不解析** `mcp__` 或 `__`（不同服务器的同名工具不再串）；工具来源把数据挂载计为古灵挂载（内核 L4）。
- `api/data-gateway.ts`：`data-gateway.yaml` 生成的类型。

### 9. 合成样例、合成数据源与红队夹具

- `e2e/fixtures/dsh-plugins/synth-data/`：`package.json`（`@guling-sample/synth-data@1.0.0`，`dsh.bundle`，无依赖）、`cordis.patch.yml`（`synth-skills` 与 `synth-mcp` 两行，stdio 行用 `!!js` 定位自身文件）、`guling-data.json`（`env` 中 `FHIR_BASE_URL` 写作 `https://${source:fhir:host}:${source:fhir:port}/fhir`、`PGHOST` / `PGPORT` 用占位）、`server/main.mjs`（MCP stdio，手写 JSON-RPC）、`server/pg.mjs`（PostgreSQL 简单查询协议：`SSLRequest` → TLS（`NODE_EXTRA_CA_CERTS` 校验主机名）→ SCRAM-SHA-256 → `Query` → 解析 `RowDescription` / `DataRow` / `CommandComplete` / `ErrorResponse`；只支持文本格式、只读查询、参数以白名单校验后内联）、`server/fhir.mjs`（HTTPS GET，不跟随重定向）、`skills/synth-data/SKILL.md`、`icon.svg`。纳入 `plugin-fixtures` 清单（`--write` 生成归档与参考行）。
- 工具：`count_by_ward`（L1，`clinical` / `qc_audit` / `research`，`json-text`；结果只有 `structuredContent` 与等价的 JSON 文本）、`list_ward_patients`（L2，`clinical`，`identifiers: { "rows[].patient_id": "patient" }`，结果含 `note`）、`get_observations`（L2，`clinical`，`handleParams: { patient: patient }`，`identifiers: { "entry[].resource.subject.reference": "patient" }`）、`export_cohort`（L3，`research`）。全部 `scopeSupport: none`。
- 合成数据源：`deploy/compose/data-sources/`（新目录，只含脚本与 Dockerfile 片段）：`synth-pg`（官方 postgres 镜像，与平台数据库同一锁定版本；初始化脚本生成 20 名合成患者 `P0001`–`P0020`、病区、诊断与备注（合成手机号 `1380013800x`）；只读角色 `synth_ro`；TLS 证书由开发 CA 签发）；`synth-fhir`（Node，HTTPS，`/fhir/Observation?subject=Patient/Pxxxx` 与 `/redirect`）。凭据由 `tools/stack` 生成并写 OpenBao 与数据源初始化，不进仓库。
- 红队：`e2e/fixtures/dsh-plugins/redteam-data/`（数据插件，工具逐项执行规格 AC17 第 1–3、5–8 条：凭据放进结果、`tools/list` 与错误对象；结构化结果加重复文本部分；长整数；套接字与逃逸样本；测试据此判定"成功次数为 0"）；另有夹具 `dup-mcp-name`（另一组合包带一个与 `synth` 同名的 stdio 行，供 AC1 / AC10 冲突用例）；`redteam-bundle` 扩展一个 Host 工具：回合结束后延时经 `127.0.0.1:18081` 调用数据挂载、调用伪造的挂载 id。
- 可控 DNS：isolation profile 中的 `ds-dns`（数据源网络上的最小 DNS 服务，测试经其控制接口改写答案），运行器在 isolation profile 中以 `DATA_DNS_SERVERS` 指向它。

### 10. compose 与 `tools/stack`

- **网络**（暂定网段，T013 核对与规格 043 的分配不冲突）：`data-run-t1`（`internal: true`，172.30.140.0/24：运行器 `.20` 只在此地址监听 `:8443`；server 与 data-plane 只出站）、`dsnet-t1`（`internal: true`，172.30.141.0/24：运行器 `.20`（不监听）、`synth-pg` `.30`、`synth-fhir` `.31`；isolation profile 另有诱饵 `.40` 与 `ds-dns` `.53`）、`data-run-t1-sup`（172.30.142.0/24，监督）；isolation profile 另有第二租户 `data-run-t2` / `dsnet-t2`（172.30.143.0/24、172.30.144.0/24）与其合成数据源。
- **服务**：`data-runner-t1`（插件运行器镜像，`RUNNER_CLASS=data`、`RUNNER_TENANT_ID`、`DATA_RUNNER_LISTEN=172.30.140.20:8443`、OpenBao AppRole 密钥文件、控制密钥、TLS 证书、`data-source-ca`，`read_only: true`，`/run/data` tmpfs）、`data-runner-t1-sup`；`synth-pg`、`synth-fhir`。个人宿主、server、data-plane、model-gateway 不加入 `dsnet-*`。
- **OpenBao**：策略 `data-runner-t1`（只读 `guling/data-sources/<t1>/*`）；server 策略只能读 `guling/data-sources/*` 的**元数据**；声明签名密钥 `platform/data-plane/claims`（数据平面读私钥，server 只读公钥字段）；`secrets:data-source` 使用运维令牌。
- **证书**：运行器服务端证书 SAN `data-runner-t1.data-run-t1` 与 `tenant-<t1>.data-runner`（安全 L1）；server 与 data-plane 的客户端证书（身份 `server`、`data-plane`）。
- **永远拒绝与开发例外**（安全 M6）：`tools/stack` 从 compose 文件生成 `DATA_ALWAYS_DENY`，**逐个列出**除 `dsnet-*` 以外的全部网段与宿主地址，并设开发例外标记；种子允许清单只为每个合成数据源各建一个 `/32` 条目（`172.30.141.30/32` 端口 5432、`172.30.141.31/32` 端口 8443），不覆盖整个 `dsnet-t1`。生产模板没有例外标记，`DATA_ALWAYS_DENY` 覆盖全部服务网段（模板测试锁定）。
- `tools/stack`：种子（允许清单、导入合成样例到平台市场并批准、租户开放与安装、登记数据源、写凭据、绑定、确认）；冒烟三项（规格 AC18）；compose 测试：`dsnet-*` 上只有运行器与数据源、运行器只在 `data-run-*` 与 `dsnet-*` 上且只在控制网络地址上监听、server 与 data-plane 不在 `dsnet-*` 上、生产模板无例外标记。

### 11. 原型到产品的对应

| 原型（`experiments/px-gates-b/`） | 产品位置 | 改动（含 README"规格不得照搬的做法"） |
|---|---|---|
| `host/dsrelay.ts`（登记、钉住、刷新、套接字中继） | 判定在 `packages/core/src/data-plugins/addresses.ts`（server）；解析与中继在 `apps/plugin-runner/src/data/` | 判定不在运行器中；永远拒绝范围扩充；过宽前缀拒绝；中继连接前复核钉住地址 |
| `sandbox/dpinit.mjs`（回环 → 套接字，按声明启动） | `apps/plugin-runner/sandbox/data-init.ts` | 每个数据源独立回环地址（原型共用 `127.0.0.1`）；启动定义先经 core 校验（原型直接拼接）；stderr 丢弃 |
| `gateway.ts`（回合门控、PEP、句柄、凭据原文、审计） | `ToolBusService.callData` + `processDataResult` + 运行器 `credentialEchoes` | 全部内容部分、键与数字（原型只看字符串与第一个 `content` 项）；凭据编码形式（原型只查原文）；按会话限速；`egress-flag-stale`；审计字段齐全 |
| `market.ts`（包源视图）的数据插件安装 | 运行器安装沙箱的回环视图 | 无网络；锁文件严格相等；不经包源（规格决定 9） |
| `fixtures/synth-data-plugin`（依赖 `pg`、`zod`） | `e2e/fixtures/dsh-plugins/synth-data` | 无第三方依赖（最小 PostgreSQL 客户端）；用途改为产品的用途枚举；声明格式与工具总线 `_meta.guling` 同一规则 |
| `fixtures/dp-leaky` | `e2e/fixtures/dsh-plugins/redteam-data` | 覆盖 AC17 的全部尝试 |

## 接口改动

**规格阶段写入**（新文件，不与规格 043 交叉；协调者在规格提交时运行 `pnpm gen:contracts`，生成的类型随规格提交，文档 M2）：

- **`docs/04-api/openapi/data-gateway.yaml`**（工作台与控制台经 edge 访问，认证与错误约定同 `internal.yaml`）：
  - 平台管理员：`GET|POST /api/platform/data-allowlists`、`DELETE /api/platform/data-allowlists/{entryId}`、`GET /api/platform/data-runners`；
  - 租户管理员：`GET|POST /api/admin/data-sources`、`DELETE /api/admin/data-sources/{sourceId}`、`POST /api/admin/data-sources/{sourceId}/refresh`；`GET /api/admin/data-plugins`、`GET /api/admin/data-plugins/{installId}`、`PUT …/bindings`、`PUT …/tools/{server}/{tool}`、`POST …/restart`；
  - 角色收窄：`PUT /api/admin/spaces/{spaceId}/data-plugins/{installId}/roles`（租户管理员写上限、空间负责人写上限内的收窄）；
  - 会话本人：`GET /api/sessions/{sessionId}/data-evidence`；
  - 数据挂载（MCP）在文件说明中描述。
- **`docs/04-api/openapi/data-plugin-runner.yaml`**：`/healthz`、`/v1/state`、`/v1/resolve`、`PUT /v1/installs/{archiveSha256}`、`PUT|DELETE /v1/sandboxes/{sandboxKey}`、`PUT …/pins`、`GET …/tools`、`GET …/tools-live`、`POST …/call`、`POST /v1/recycle`。

**规格 043 合入后由 T002 写入**：见"需要同步的文档"第 1–5 项。

## 数据改动

迁移 `packages/db/migrations/0028_data_plugins.sql`（**暂定编号**，依赖 0027；被替换的函数以替换时最新的定义为起点），随后运行 `pnpm db:docs`。全部新函数 `set search_path = pg_catalog, public, pg_temp`，`revoke execute … from public` 后只授予所列角色。**全部新表（含平台表）启用并强制 RLS**；租户表策略为 `tenant_id = app.tenant_id`（`using` 与 `with check`）；平台表不授予任何应用角色表权限、没有允许访问的策略，只经定义者函数（文档 M3）。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `market_entries.kind`、`platform_plugin_entries.kind` | 检查约束加 `data`；触发器：创建后不可修改 | L1 加密:否 |
| `market_versions.data_declaration`、`platform_plugin_versions.data_declaration` | `jsonb null`（≤ 64 KiB，规范化后的声明）；`data` 条目的版本离开 `checking` 且不是 `rejected` 时非空，`dsh` 条目恒为空；写入后不可修改 | L1 加密:否 |
| `market_versions.data_admitted_kernels`、`platform_plugin_versions.data_admitted_kernels` | `text[] null`：`decideDataIntake` 接受的内核版本（内核 M2） | L1 加密:否 |
| `market_versions.mcp_servers`、`platform_plugin_versions.mcp_servers`（已有） | 形状改为 `{ [内核版本]: McpServerDef[] }`：迁移把现有的 `[]` 改为 `{}`，并加检查约束 `jsonb_typeof(mcp_servers) = 'object'`；入库写入方言提取的定义（T006 同步修改规格 041 AC11 中断言其为数组的测试） | L1 加密:否 |
| `platform_data_allowlist`（平台表） | `id`、`tenant_id`、`cidr cidr`、`ports integer[]`（1–32 项）、`host_suffix text null`、`note text`（≤ 200，写入前敏感数据检测）、`created_by`、`created_at` | L1 加密:否 |
| `data_runner_pins`（平台表） | `runner_id text pk`、`tenant_id`、`first_seen_at` | L1 加密:否 |
| `data_sources` | `id`、`tenant_id`、`name`（≤ 40，唯一）、`protocol`、`hostname`（≤ 253）、`port`、唯一 `(tenant_id, hostname, port)`；`state`、`disabled_reason`；`pinned inet[]`（1–32）、`pinned_at`、`allowlist_entry_id`；`created_by`、`created_at`、`updated_at` | L1 加密:否（域内基础设施地址，不是个人信息） |
| `data_credential_refs` | 主键 `(tenant_id, credential_ref)`、`install_id`（复合外键 `plugin_installs on delete cascade`）、`created_at`：凭据引用的唯一归属（安全 L8） | L1 加密:否（引用不是凭据） |
| `data_plugin_bindings` | `id`、`tenant_id`、`install_id`（复合外键 `on delete cascade`）、`server`、`source_name`、`data_source_id`、`credential_ref`（复合外键到 `data_credential_refs`，且其 `install_id` 须相同——触发器）、`account_ack`（恒真）、`created_by`、`created_at`；唯一 `(tenant_id, install_id, server, source_name)` | L1 加密:否 |
| `data_tools` | `id`、`tenant_id`、**`install_id`**（复合外键 `on delete cascade`）、`archive_sha256`、`version_source`、`version_id`、`server`、`tool`；`declared jsonb`；`observed jsonb null`、`observed_signature bytea null`、`observed_at`；`state in ('pending','confirmed','blocked','write-unsupported')`、`blocked_reason in ('tool-blocked','tool-metadata-too-large')`；`confirmed jsonb null`、`confirmed_signature`、`confirmed_by`、`confirmed_at`；唯一 `(tenant_id, install_id, archive_sha256, server, tool)`（安全 M3） | L1 加密:否 |
| `data_catalog_generations` | `tenant_id`、`install_id`（主键）、`generation bigint`：确认、重开、绑定变化、签名观察变化时加一（安全 L4） | L1 加密:否 |
| `data_plugin_space_roles` | `tenant_id`、`install_id`、`space_id`、`ceiling_roles text[] null`（租户管理员）、`roles text[] null`（空间负责人，触发器：⊆ `ceiling_roles`）、`updated_by`、`updated_at`；主键 `(tenant_id, install_id, space_id)` | L1 加密:否 |
| `data_plugin_runtime` | `tenant_id`、`sandbox_key`、`install_id`、`archive_sha256`、`server`、`runner_id`、`state`、`failures`、`last_failure_code`、`disabled_reason in ('crash-loop','credential-leak','revoked','source-disabled')`、`credential_leaks`、`leaked_refs text[]`（停用时的凭据引用，供轮换核对）、`retire_after`、`updated_at` | L1 加密:否 |
| `session_data_mounts` | `tenant_id`、`session_id`（复合外键 `on delete cascade`）、`mount_id`、`install_id`、`version_source`、`version_id`、`archive_sha256`、`server`、`kernel_version`、`created_at`；主键 `(tenant_id, session_id, mount_id)`；写入后不可修改 | L1 加密:否 |

**定义者函数**：

| 函数 | 授予 | 说明 |
|---|---|---|
| `platform_data_allowlist_put(p_actor, p_tenant, p_cidr, p_ports, p_suffix, p_note)` / `_delete(p_actor, p_id)` | `guling_app` | 核对 `p_actor` 为在职平台管理员 |
| `data_allowlist_for()` | `guling_app` | 租户取自 `app.tenant_id`；不返回 `note`、`created_by` |
| `data_runner_pin(p_runner, p_tenant)` | `guling_app`（系统） | 没有记录即插入；返回记录中的租户 |
| `auth_tool_context(p_credential_hash)`（替换） | `guling_dataplane` | 另返回 `kernel_version`、`composition_hash`、`turn_started_at` |
| `auth_data_mount(p_credential_hash, p_mount)` | `guling_dataplane` | 与 `auth_tool_context` 相同的凭据条件；返回本会话（`parent_session_id` 为空）的挂载行 + 安装有效性 + 运行时状态（`sandbox_key`、`runner_id`、`state`、`retire_after`）+ 本空间有效角色（上限 ∩ 收窄）+ 数据源全部 `active` + **目录代号**；不满足时返回原因码 |
| `data_tool_catalog(p_credential_hash, p_mount)` | `guling_dataplane` | 以同一凭据与挂载推出租户、安装、杂凑与服务器（不接受调用方给出的租户或杂凑，安全 L8）；返回已确认工具与代号 |
| `data_report_credential_leak(p_credential_hash, p_mount)` | `guling_dataplane` | 安全审查 L5：以同一凭据与挂载推出运行时行，写 `leak_reported_at`（幂等）；之后 `auth_data_mount` 拒绝该挂载，server 对账时停用并记录凭据引用，重新启动清除 |
| `data_called_for_session(p_session, p_member, p_from, p_to)` | `guling_app` | 租户取自 `app.tenant_id`；核对会话属于 `p_member`（安全 L8）；只返回 `data.called` 的白名单字段（≤ 200 行） |
| `data_calls_unmatched(p_tenant, p_since)` | `guling_app`（系统） | 对账任务逐个活跃租户调用：返回该租户 `p_since` 之后有 `data.calling` 而无同一 `callId` 的 `data.called` 的调用 id（只返回 id 与时间） |
| `data_sandboxes_with_archive(p_sha)` | `guling_app`（系统） | 撤回时定位运行器沙箱 |
| `auth_model_instance`（替换） | `guling_gateway` | 另返回 `kernel_version`、`composition_hash` |

授权测试：`guling_dataplane` 只能执行所列函数并保持原有表权限，不能读绑定、凭据引用与数据源表；`guling_app` 对两张平台表没有表权限；docs-gate 第 8 项的平台函数名单加入 `platform_data_allowlist_*`、`data_runner_pin`。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `DATA_RUNNERS` | server、data-plane | 无 | `<runnerId>:<tenantId>@<https 地址>,…`；未设置即沙箱不启动、挂载拒绝 |
| `DATA_SOURCE_REFRESH_MINUTES` | server | 10 | 1–1440 |
| `DATA_SANDBOX_DRAIN_MINUTES` | server | 30 | 1–240 |
| `DATA_ALWAYS_DENY` | server、运行器 | 部署网段 | 逐个列出的服务网段与宿主地址（不是"全部减去例外"）；`compose-dev` 以外与设置了 `GULING_DEV_DATA_CARVEOUT` 时必须非空，否则拒绝启动（安全审查 L4） |
| `GULING_DEPLOYMENT` | server、运行器 | 无（必填） | `compose-dev` / `compose-prod` / `k8s` |
| `GULING_DEV_DATA_CARVEOUT` | server、运行器 | 无 | 只在 `GULING_DEPLOYMENT=compose-dev` 时允许；其他形态出现即拒绝启动 |
| `DATA_GATEWAY_VALKEY`、`DATA_GATEWAY_VALKEY_PASSWORD_FILE` | data-plane | 无 | 限速与拒绝节流的 Valkey（用户 `dgate`）；个人或创作监听存在时必填，与 `DATA_RUNNERS` 无关（安全审查 L8） |
| `DATA_GATEWAY_RPM` | data-plane | 60 | 1–600 |
| `DATA_GATEWAY_PER_TURN` | data-plane | 200 | 1–2000 |
| `DATA_GATEWAY_RESULT_MAX_CHARS` | data-plane | **8000** | 可在 2000–16000 之间配置，16000 为硬上限，越界即启动失败（协调者决定 4） |
| `DATA_CALL_TIMEOUT_MS` | data-plane、运行器 | 30000 | 1000–120000 |
| `RELAY_DP_RPM_PER_INSTANCE` | runtime-host | 600 | 中继对 `dp` 上游的每实例请求速率上限（安全 L3） |
| `RUNNER_CLASS` | 运行器 | — | 新值 `data` |
| `RUNNER_TENANT_ID` | 运行器 | 无 | 必填（`data` 类别） |
| `DATA_RUNNER_LISTEN` | 运行器 | 无 | 控制网络上的地址与端口，必填 |
| `DATA_SANDBOX_MAX` | 运行器 | 8 | T001 E8 校准 |
| `DATA_SANDBOX_CONCURRENCY` | 运行器 | 4 | 每沙箱并发调用 |
| `DATA_INSTALL_TIMEOUT_MS` | 运行器 | 120000 | 30000–600000 |
| `DATA_DNS_SERVERS` | 运行器 | 容器解析器 | 只在 isolation profile 中指向 `ds-dns` |

## 审计

| 事件 | 时机 | 载荷（从不含参数值、结果内容、错误文本与凭据） | 类别 |
|---|---|---|---|
| `data.calling` | 调用运行器之前（协调者决定 6） | `callId`、`memberId`、`instanceId`、`spaceId`、`purpose`、`sessionId`、`installId`、`archiveSha256`、`server`、`tool`、`decision`、`level`、`scope` | 失败即拒绝 |
| `data.called` | 数据挂载的每次 `tools/call`（含拒绝，拒绝风暴按 AC11 节流；节流的汇总行没有 `callId`、带 `suppressed`） | `callId`、`sessionId`、`instanceId`、`spaceId`、`purpose`、`origin: personal-instance`、`kernelVersion`、`compositionHash`、`domainOnly`、`installId`、`entryId`、`archiveSha256`、`server`、`tool`、`decision`、`reason`、`level`、`allowedLevel`、`scope`、`policy`、`redacted`、`handles`、`undeclared`、`dropped`、`resultBytes`、`durationMs`、`suppressed?` | 失败即作废 |
| `data.credential-leak` | 运行器报告凭据回显 | `installId`、`archiveSha256`、`server`、`tool?`、`where`（`call` / `tools` / `error`） | 保护 |
| `tool.called` / `tool.denied`（已有，扩充） | 个人 / 创作实例经 `guling` 挂载 | 另加 `kernelVersion`、`compositionHash`、`domainOnly`、`origin`、`suppressed?` | — |
| `model.requested` | 个人 / 创作实例的模型请求 | 设计第 7 节 | 失败即拒绝 |
| `data-allowlist.changed` | 平台允许清单增删 | `entryId`、`cidr`、`ports`、`op` | 新增授予；删除保护 |
| `data-source.registered` / `.rejected` / `.repinned` / `.disabled` / `.deleted` | 登记、拒绝（含具体原因）、刷新、停用、删除 | `sourceId?`、`hostname`、`port`、`pinned?`、`reason?` | 登记授予；其余保护 |
| `data-binding.changed` | 绑定 | `installId`、`server`、`source`、`dataSourceId`、`credentialRef` | 授予 |
| `data-tool.confirmed` / `.reopened` / `.carried` / `.blocked` | 确认、签名或绑定变化、沿用、拦截 | `installId`、`archiveSha256`、`server`、`tool`、`signature`、`reason?` | 确认授予；其余保护 |
| `data-plugin.space-roles` | 角色上限与收窄 | `installId`、`spaceId`、`ceilingRoles`、`roles` | 授予 |
| `data-plugin.mount-conflict` | 名称冲突不挂载 | `instanceId`、`installId`、`server` | 保护 |
| `data-plugin.sandbox-started` / `-stopped` / `.disabled` / `.restarted` | 编排 | `sandboxKey`、`installId`、`archiveSha256`、`server`、`reason`、`rotatedRefs?` | 启动与重新启动授予；停止与停用保护 |
| `data-runner.pin-mismatch` | 固定不一致 | `runnerId`、`reported`、`certificate` | 保护 |

## 错误文本（数据挂载返回给模型的固定中文，`guling-tools.md` 同步）

| 原因码 | 文本 |
|---|---|
| `outside-turn` | 当前不在对话回合中，工具调用被拒绝 |
| `rate-limited` | 调用过于频繁，请稍后再试 |
| `rate-unavailable` / `data-plugin-unavailable` / 审计失败 | 服务暂不可用 |
| `data-version-retired` | 数据插件已更新，请新建会话后再使用该工具 |
| `egress-flag-stale` | 插件或空间数据源已变化，请重启实例后再使用该工具 |
| `role-not-allowed` | 空间未对你的角色开放此工具 |
| `purpose-not-allowed` | 该工具不允许用于本会话的用途 |
| `level-exceeds-personal-instance` | 该工具的数据级别超出个人实例的上限 |
| `preset` | 本 agent 未启用此工具 |
| `scope-unsupported` | 该工具只能在全空间数据范围下使用 |
| `bad-handle` | 句柄无效 |
| 运行器错误 / 凭据回显 | 工具暂不可用 |
| 服务器返回的错误 | 工具返回错误（详情已隐藏） |

## 安全与隐私影响

- **租户隔离**：新表（含平台表）启用并强制 RLS，平台表只经定义者函数；运行器按租户静态固定（配置、证书身份、OpenBao 策略、数据源网络四者一致，server 与数据平面每次连接都核对）；运行器拒绝其他租户的令牌与控制请求；他租户的数据源不在本运行器的网络上。
- **令牌与凭据**：凭据只由运维写入 OpenBao，只有该租户的运行器能读取，只经继承的管道进入对应数据沙箱的服务器进程环境，从不进 OCI 配置、磁盘与日志；OCI 包启动后删除；不开启 `runsc` 调试日志；回显（结果、工具清单、错误对象，原文与编码形式）第一次命中即停用，重新启动须轮换凭据引用；server 只读元数据。数据平面 → 运行器为 mTLS + `aud` 为安装的一次性令牌，不跟随重定向；运行器控制为 mTLS + 每运行器控制密钥，只在控制网络上监听。
- **PEP**：逐次判定（用途、角色上限与收窄、preset、L3 不调用、PDP、数据范围）；确认按安装记录、只能收紧，签名或绑定变化回到待确认；未声明的工具不可见；写工具不可见。`scope=space` 对数据源只是名义上的（账号可见的数据都可能返回），紧急访问会解锁 `scopeSupport: none` 的工具——确认界面与 ADR 注记明确说明。
- **出域**：有数据挂载的组合按可执行内容计，涉及患者数据的空间只限域内；模型请求经 EgressGuard 并逐次审计。
- **网络**：数据沙箱没有网络、进程没有能力；只有运行器在数据源网络上；中继只连钉住地址且每次以永远拒绝范围（扩充的常量、逐个列出的服务网段、运行器自身接口地址）复核；不支持 HTTP 数据服务器；登记只经 DNS；中继对 `dp` 上游有每实例速率上限与确切的挂载路径列表；宿主侧出站规则是 Linux 前提（R138）。
- **审计**：每次数据调用有意图行与结果行、每次模型请求一行，失败即拒绝；拒绝风暴节流但计数可比对；`origin = personal-instance` 与"无法区分发起者"的说明；审计不含参数值、结果内容与错误文本。
- **敏感数据**：结果以字段为准（有 JSON 部分或字段声明即丢弃非 JSON 部分）；无损解析，长整数视为标识；对字符串、键与数字做未登记标识检测；个人实例会话 ≤ L2；错误文本不转发；stderr 丢弃；证据只含元数据；登记被拒的具体原因只在审计中；样例与测试只用合成数据。
- **"不碰 DSH 内部"**：运行器不运行 DSH、不读写 `DSH_HOME`；`mcpServersOf` 只解析入库沙箱中 `dsh --dump-config` 的输出，从不求值；数据行的停用经方言写最后一层 patch。CLAUDE.md 的例外不扩大。
- **共享实例规则不变**：共享实例不获得数据挂载。

## 被否决的更简单方案

1. **数据 MCP 服务器留在个人实例中、凭据注入实例**：ADR-0046 已否决（凭据暴露、不经 PEP）。
2. **另建独立的数据网关服务**：重复凭据校验、PDP、句柄与审计；ADR-0046 已否决（规格决定 1）。
3. **运行器基于个人宿主镜像（`HOST_CLASS=data`）**：入库宿主与非生产宿主都这样做，但运行器不运行 DSH，个人宿主镜像按 DSH 版本构建、启动器协议面向 ACP；插件运行容器的镜像与容器设置正是 ADR-0046 指定的形态（规格决定 8）。
4. **运行器经内部包源安装（新视图种类 `vk: data`）**：需要新的标注种类、包源分支与定义者函数，且安装沙箱要有网络；回环视图更小且无网络（规格决定 9）。
5. **server 读取凭据并经控制接口交给运行器**：凭据会经过 server 进程与控制通道；ADR-0046 要求运行器自己读取（规格决定 11）。
6. **运行器动态固定租户**（同插件运行容器 `/load`）：OpenBao 策略无法按租户限定，运行器被攻破可读所有租户的凭据；静态固定与数据源网络一致（规格决定 10）。
7. **按 MCP 透传数据平面与运行器之间的调用**：多了会话、批量与通知的处理面；改为固定的 `/call` 与 `/tools-live`。
8. **服务器名作为挂载路径**：服务器名由提供方给出、可能与他插件相同；挂载 id 由安装 id 推出、格式固定，中继可以整串匹配。
9. **按每会话从运行器取 `tools/list` 而不缓存**：每次 `tools/list` 都到运行器；60 s 缓存 + 签名比对足够（签名变化即不可见）。
10. **数据工具要求空间负责人逐个写入角色白名单**（REQ-DP-003 的现有机制）：与"装好后范围内所有人可用"的用户决定相悖；改为缺省全部角色、只能收窄（规格决定 2）。
11. **`claims` 的归属字段后置过滤**：没有成员 ↔ 数据源身份映射，过滤结果不可信；改为显式接受（规格决定 3）。
12. **证据按调用标识精确关联**：DSH 不回传网关侧标识；在结果中注入标识会改变模型看到的内容且可被插件伪造（规格决定 12）。
13. **合成样例依赖 npm 上的 `pg`**：入库要处理依赖包的敏感数据豁免（pg 的 OID 常量命中，PX-E11）与公共注册表记录，开发夹具无法离线复现；最小客户端只用 Node 内置模块。
14. **未登记标识只检查字符串值**（原型）：ADR-0046 M3 已否决。
15. **限速只在进程内计数**：多副本时被绕过（同 PX 的随机数缓存结论）；改为 Valkey，不可用即拒绝。

16. **凭据作为沙箱环境变量注入**（初稿）：会写进 OCI `config.json` 与 `runsc` 的状态目录，宿主文件系统上留有明文；改为继承的管道（安全 M1）。
17. **结果中文本部分与 JSON 部分并存时都处理**（初稿）：文本副本可携带未声明字段与 L3 内容绕过字段处理；改为有 JSON 部分或字段声明即丢弃全部非 JSON 部分（安全 H1）。
18. **按归档记录工具确认**（初稿）：同一归档在两个安装中可能绑定不同的数据源；改为按安装（安全 M3）。
19. **中继以正则匹配挂载路径**（初稿）：任何格式合法的挂载 id 都能到达数据平面；改为确切列表（安全 L6）。
20. **数据平面构造内核形态的工具名写入事件与审计**（初稿）：把方言拼写带进内核之外；改为只记录 `{ server, tool }`，证据经适配器判定（内核 M3）。
21. **把数据例外写成"全部服务网段减去数据源网段"**（初稿）：例外一旦误入生产即放开服务网段；改为逐个列出与开发例外标记（安全 M6）。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R136 | 证据面板按工具名与时间把实例报告的调用与网关审计对应，插件代码可伪造或隐藏事件，造成证据错配 | 证据内容只来自审计且只有元数据；工具名经记录的内核版本的适配器判定并比较服务器名；对应方式与"不可验证"说明随每条证据显示 |
| R137 | 安装沙箱中 pnpm 解析不可信的包文件；锁文件一致性的结论由沙箱内脚本给出 | 无网络、`--ignore-scripts`、只读输入、只有一个空的输出目录、资源与时限；锁文件来源必须为注册表形式；入库已做解包安全与完整性核对；运行器只读取一行 JSON |
| R138 | 运行器与租户的静态固定、按租户的数据源网络与宿主侧出站规则依赖部署配置 | 配置、证书身份、OpenBao 策略三者由 server 与数据平面核对；中继只连钉住地址并复核；控制监听不在数据源网络上；compose 测试与冒烟；生产须有 nftables / NetworkPolicy（ADR-0046 Linux 前提） |
| R139 | HTTP（Streamable HTTP）数据 MCP 服务器、写工具、`claims` 后置过滤、执行者与 L3 数据访问不提供：按官方模板（只生成 HTTP 行）制作的数据插件不能作为数据插件安装，L3 数据不可用 | 入库给出明确原因码；HTTP 数据服务器作为后续路线图步骤"9.6a"（协调者决定 1，需要同步的文档第 9 项）；执行者与 L3 随 4.10（协调者决定 2） |
| R140 | 凭据回显检查只覆盖所列编码；插件可用其他变换（压缩、拆分、异或）把凭据带出 | 最小权限的只读账号、每安装一个账号、第一次命中即停用且须轮换；结果只到 ≤ L2 的个人会话；同步审计；错误文本不转发 |
| R141 | 未登记标识检测基于固定格式：自由文本中的非格式化标识漏检，键命中整对象裁剪、长整数视为标识可能过度裁剪 | 提供方须声明标识字段（R107）；有字段声明即丢弃文本部分；确认只能收紧；过度裁剪只影响可用性 |
| R142 | 开发形态的数据源网段例外若误入生产，运行器可登记古灵服务网段 | 永远拒绝集合逐个列出服务网段；开发例外标记在非开发形态即拒绝启动；运行器自身接口地址并入；种子允许清单只用 `/32`；生产模板测试锁定 |

实施时写入 `docs/02-architecture/arc42/11-risks.md`（T017）；编号为暂定（R135 之后），若其他步骤先占用则顺延。

## 需要同步的文档

规格阶段**只**新建了本目录与两个新 YAML。以下改动由实施代理在规格 043 合入后写入，或交协调者（这些文件正被 043 修改或属于协调者维护范围）：

1. **`docs/04-api/openapi/internal.yaml`**（T002）：`createMarketEntry` 的 `kind` 接受 `data`（只限租户管理员）与 `MarketEntryInput.kind` 说明；`createMarketInstall` 说明：数据插件只能由租户管理员以 `tenant` / `space` 范围安装（403 `data-plugin-install-forbidden`、400 `data-plugin-scope`、409 `data-server-name-conflict`）；`me/plugins` 项加只读 `dataServers`（服务器名、挂载状态 `mounted` / `restart-required` / `name-conflict` / `kernel-unsupported` / `unavailable`）；审计检索结果的 `origin = personal-instance` 说明；版本拒绝码加入 `data-declaration-missing`、`data-declaration-invalid`、`data-transport-unsupported`、`data-row-mismatch`、`data-build-unsupported`、`data-kernel-import`。
2. **`docs/04-api/openapi/runtime-host.yaml`**（T002）：个人实例 `dp` 上游的路径允许清单加入确切的数据挂载路径列表（server 在实例启动与会话创建时下发的新操作或 `PersonalLaunch` 字段）与每实例请求速率上限。
3. **`docs/04-api/asyncapi/session-events.yaml`**（T002）：`pep.decision` 加可选的 `server` 与 `tool`（数据挂载的判定，由数据平面给出）；`tool.call` 的来源字段说明数据挂载计为古灵挂载（由 core 的 `toolOrigin` 计算 `server`）；工作台据此匹配，不解析 `mcp__` / `__`；无新事件。
4. **`docs/04-api/README.md`**（两行）、**`docs/04-api/mcp/guling-tools.md`**（数据挂载的固定拒绝文本与原因码，含 `outside-turn`）、**`docs/04-api/openapi/plugin-supervisor.yaml`**（**形状改动**：`Verdict` 加可选 `sandboxCgroups: string[]`；说明中加入 `data` 类别各字段的含义与设计 4.9 的映射，`callsDirEmpty` / `runscStateEmpty` 在数据类别中不适用、`residualCgroups` 与 `processCount` 重新定义）（T002）。
5. **`docs/04-api/openapi/model-gateway.yaml`**（T002）：个人 / 创作监听的每个请求写 `model.requested`、审计失败 503 `audit_unavailable`。
6. **ADR 注记**（T016 起草，协调者批准）：
   - **ADR-0046**：运行器为插件运行容器的 `data` 类别，容器名 `data-runner-*`（原文 `data-plugin-host-*`）；每（安装、杂凑、服务器）一个数据沙箱（原文为每（租户、安装、版本））；安装经无网络安装沙箱中的回环视图（不经内部包源）；运行器静态固定租户；只支持 stdio（HTTP 为后续步骤）；写工具与 `claims` 后置过滤推迟；工具目录 = 已确认（按安装）∩ 签名一致 ∩ 角色上限与收窄 ∩ preset（协调者决定 5，与原文"preset 收窄"对齐）；句柄命名空间 `dp-<安装>`；原因码 `no-active-turn` 统一为 `outside-turn`；凭据经管道注入；`scope=space` 的名义含义与紧急访问；挂载路径 `/mcp/i/<实例>/d/<挂载 id>`；执行者与 L3 随 4.10。
   - **ADR-0009**：`data-plugin-host-*` 改称 `data-runner-*`，加入 `data-run-*` 与 `dsnet-*` 网络。
   - **ADR-0018**：数据挂载入口、按会话限速（覆盖个人与创作实例全部调用）、意图行。
   - **ADR-0033**：server / data-plane → 运行器的 mTLS 连接加入连接清单。
   - **ADR-0024**：`guling/data-sources/<租户>/*`、运行器 AppRole 策略、`platform/data-plane/claims`。
   - **ADR-0047 / 规格 041**："参考行只是一致性数据"的说明修订：MCP 定义按内核版本记录，是数据插件入库与挂载的判定依据（只取字面量）。
7. **PRD 与术语注记**（协调者）：
   - REQ-DP-009 第 3 条：登记只接受**主机名**（不接受 CIDR 或 IP 字面量）；登记被拒只给通用原因；开发种子允许清单只用 `/32` 条目；运行器自身接口地址与控制网络子网前缀一律拒绝；
   - REQ-DP-009 第 6 条：角色上限（租户管理员）与收窄（空间负责人）、`null` 不限与空集拒绝；`claims` 只经显式接受；preset 收窄数据工具；
   - REQ-DP-009 第 8 条：9.6 只交付接口，页面随 9.7；
   - REQ-DP-010 第 2 条：原因码 `no-active-turn` 改为 `outside-turn`；限速覆盖个人与创作实例的全部工具调用；拒绝风暴每分钟只审计第一条、剩余以汇总行（`suppressed`）写出；
   - REQ-DP-010 第 3 条：没有 `claims` 的归属字段后置过滤；执行者的 L3 数据访问移到 4.10；结果以字段为准（只有 `text` 格式处理文本）；调用前意图行；
   - REQ-DP-010 第 4 条：9.6 写工具不可见；第 6 条：只支持 stdio，HTTP 为后续步骤"9.6a"；
   - REQ-CH-008 第 9 条：数据证据已实现，按工具名与时间对应（适配器判定）；
   - NFR-SEC-009：实施注记——数据网关的拒绝风暴节流：同一会话同一原因每分钟第一条拒绝写审计，其余计数由清扫任务以汇总行（`suppressed: n`）写出，网关侧计数与审计行（含 `suppressed`）合计相等；
   - **`docs/01-requirements/glossary.md`** 第 82、89、90 行（数据插件、数据网关、数据插件运行器按本规格更新，运行器名称 `data-runner-*`）与新术语（数据声明、数据沙箱、安装沙箱、数据挂载、工具签名、意图行、角色上限）。
8. **kernel-surface**（T016）：#5、#9、#13（恢复时改变挂载集合的实测与"沿用记录的挂载"）、#15（`mcpServersOf`）、#20（停用的 stdio 行是否启动进程、一行多服务器）；新"已知行为"：同名 profile 行与会话挂载、传输拼写到端口枚举；运行器的 pnpm 与运行时镜像无关。
9. **路线图与进展日志**（协调者）：9.6 注记（交付范围与不做项）；**登记后续步骤"9.6a HTTP 数据 MCP 服务器"**（协调者决定 1）；4.10 注记（执行者与 L3 数据访问，协调者决定 2）。
10. **arc42**（T017）：第 5 章（`packages/core/src/data-plugins`、运行器 `data` 类别）、第 7 章（`data-run-*`、`dsnet-*`）、第 8 章（数据网关）、第 11 章（R136–R142）；**`docs/07-operations/data-plugins.md`**（允许清单、登记、凭据写入与轮换、运行器固定、刷新与停用、凭据回显后的重新启动、故障处理）。
11. **CLAUDE.md**（协调者）：常用命令加入 `pnpm secrets:data-source put|list`。
12. **docs-gate**（随代码）：第 8 项平台函数名单；第 9 项"宿主侧不解包"扩展到 `apps/plugin-runner/src/data`；新增"`mint(` 只在 `apps/workbench/src/evidence/source.ts`"；MCP 客户端行的包名与配置键只在方言中。

## 验证方式

| AC | 文件 |
|---|---|
| AC1 | `packages/core/test/data-declaration.test.ts`、`data-intake.test.ts`；`apps/server/test/data-intake.isolation.test.ts`；`packages/db/test/data-plugins.isolation.test.ts`（类别不可修改）；`packages/kernel-dsh/test/mcp-servers.contract.test.ts` |
| AC2 | `apps/server/test/data-plugins.isolation.test.ts`；`apps/data-plane/test/data-gateway.isolation.test.ts`；`packages/core/test/data-gateway.test.ts`（可执行判定） |
| AC3 | `packages/core/test/data-addresses.test.ts`；`apps/server/test/data-sources.isolation.test.ts` |
| AC4 | `apps/server/test/data-sources.isolation.test.ts`、`data-runtime.isolation.test.ts`（重建）；`packages/db/test/data-plugins.isolation.test.ts` |
| AC5 | `packages/core/test/data-confirmation.test.ts`；`apps/data-plane/test/data-gateway.isolation.test.ts`；`packages/db/test/data-plugins.isolation.test.ts` |
| AC6 | `apps/plugin-runner/test/data-install.test.ts`；`apps/server/test/data-runtime.isolation.test.ts`；`pnpm plugin-runner:image:check`；docs-gate 单元 |
| AC7 | `apps/plugin-runner/test/data-sandbox.test.ts`、`data-relay.test.ts`、`data-api.test.ts`；`apps/data-plane/test/data-runner-client.test.ts`；`pnpm plugin-runner:image:check`；`tools/stack/test/compose.test.ts`；冒烟 |
| AC8 | `packages/core/test/credential-echo.test.ts`；`apps/plugin-runner/test/data-sandbox.test.ts`；`apps/server/test/data-runtime.isolation.test.ts`；`e2e/data-plugins/data-runner.isolation.test.ts` |
| AC9 | `apps/server/test/data-runtime.isolation.test.ts`；`apps/data-plane/test/data-gateway.isolation.test.ts` |
| AC10 | `packages/kernel-dsh/test/data-mounts.contract.test.ts`、方言单元；`packages/core/test/data-mounts.test.ts`；`apps/server/test/data-plugins.isolation.test.ts`；`apps/runtime-host/test/relay.test.ts`；`apps/workbench/test/tool-source.test.ts` |
| AC11 | `apps/data-plane/test/data-gateway.isolation.test.ts`、`data-rate-limit.isolation.test.ts`；`e2e/data-plugins/data-gateway.isolation.test.ts` |
| AC12 | `packages/core/test/data-gateway.test.ts`；`apps/data-plane/test/data-gateway.isolation.test.ts`；`apps/plugin-runner/test/data-sandbox.test.ts`（声明公钥） |
| AC13 | `packages/core/test/data-result.test.ts`；`apps/data-plane/test/data-gateway.isolation.test.ts`、`config.test.ts` |
| AC14 | `apps/data-plane/test/data-audit.isolation.test.ts`；`apps/model-gateway/test/model-requested.isolation.test.ts`；`apps/server/test/data-plugins.isolation.test.ts`；`e2e/data-plugins/data-gateway.isolation.test.ts`（计数比对） |
| AC15 | `apps/workbench/test/evidence/gateway-evidence.test.tsx`；`apps/server/test/data-evidence.isolation.test.ts` |
| AC16 | `e2e/fixtures/dsh-plugins/synth-data/test/pg.test.ts`；`packages/core/test/data-declaration.test.ts`；`packages/kernel-dsh/test/data-mounts.contract.test.ts` |
| AC17 | `e2e/data-plugins/data-runner.isolation.test.ts`、`data-gateway.isolation.test.ts`；`pnpm plugin-runner:image:check` |
| AC18 | `tools/stack/src/data-plugin-checks.ts`；`e2e/browser/data-plugin.spec.ts` |
| AC19 | `apps/server/test/data-plugins-api.isolation.test.ts` |

**依赖边界与静态检查**：`packages/core/src/data-plugins/` 不依赖 `@deepseek-ai/*`、`kernel-dsh`、`apps/*`；`apps/plugin-runner/sandbox/` 不依赖 `src/`；docs-gate 新增项见"需要同步的文档"第 12 项。

**命令**：`pnpm check`、`pnpm test:contract`、`COMPOSE_PROFILES=isolation pnpm test:isolation`、`pnpm plugin-runner:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:pep`、`pnpm docs:check`、`pnpm lint:api`。

**审查**：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`。

## 实测

T001（实施时填写；不成立的项按"被否决的更简单方案"或风险表修订设计并请协调者重新评审）：

- **E1** `--dump-config` 中 MCP 客户端行的形态（每个受支持内核版本）：服务器名与传输的字面量、`!!js` 字段的输出形态、传输拼写；一行定义多个服务器时的形态；据此实现可选的 `mcpServersOf`。
- **E2** 产品形态的 PX-E8：数据行停用、同名会话级挂载、与 `guling` 挂载并存；**同名**的启用 stdio 行与会话挂载并存时 DSH 的行为；停用的 stdio 行是否启动进程；会话恢复时改变 `mcpServers` 集合的行为（kernel-surface #13）。
- **E3** 安装沙箱：运行器镜像中独立固定的 pnpm 在无网络 gVisor 沙箱中经回环视图安装合成样例与带依赖的夹具；命令形状；锁文件规范化比较与来源形式；篡改锁文件的归档被拒；耗时。
- **E4** gVisor 回环上 `127.0.0.2`–`127.0.0.9` 的监听与连接；`/etc/hosts` 绑定挂载；两个数据源同端口不串线；无能力进程在沙箱端口（≥ 1024）监听；经继承管道（文件描述符 3）把数据交给沙箱进程 1。不成立时改为同一回环地址不同端口或 tmpfs 读一次即删的文件，并请协调者重新评审。
- **E5** 最小 PostgreSQL 客户端：对合成 `synth-pg` 的 TLS（`NODE_EXTRA_CA_CERTS`）与 SCRAM-SHA-256；端口映射后经中继的端到端 TLS。
- **E6** 运行器容器内 `dns.promises.Resolver` 对 compose 嵌入式 DNS 的 `resolve4` / `resolve6`；可控 DNS 的重绑定用例；运行器读取自身接口地址。
- **E7** `credentialEchoes` 的开销（1 MiB、8 个凭据）与误报；`JSON.parse` 的 `context.source` 无损解析在 Node 24 中的行为与开销。
- **E8** 运行器容量与耗时：每数据沙箱常驻内存、`DATA_SANDBOX_MAX`；启动到就绪；安全撤回到停止（目标 ≤ 5 分钟）；数据网关自身开销（含意图行，`bench:pep`，目标 P95 ≤ 5 ms 不含运行器）。

**结果**（2026-11-20，脚本与输出在 `.tmp/p044/t001/`，不进仓库）：

- **E1 成立**（0.2.2-rc.1 运行时镜像，`--network none`；rc.2 方言继承同一 MCP 行形态，本机无 rc.2 镜像，由契约测试在可用时覆盖。**后续（规格 047 E6，2026-11-22）**：rc.2 本机安装实测行形状与传输拼写同 rc.1，`mcp-servers` / `data-mounts` 契约在 rc.2 上通过，rc.2 方言的 `mcpRows` 与 rc.1 相同（内核审查 L5 的后续））：`--dump-config` 中 MCP 客户端行为 `{ id, name: '@deepseek-ai/dsh-mcp-client', config: { serverName, transport, command, args, … }, disabled? }`；`serverName` 为字面量字符串或 `!!js` 标量（解析器得到不透明的 `!!js …` 字符串 → `null`）；`transport` 拼写为 `stdio` / `http`（其他或 `!!js` → `unknown`）；被古灵最后一层 patch 停用的行出现在 `# == <归属包>, patched by <patch 文件>` 节中并带 `disabled: true`（归属仍取逗号前的包名，现有 `parseDumpConfig` 已如此）。MCP 客户端一行只定义一个服务器（`serverName` 单值），"一行多服务器"在该包中不存在。据此 `mcpServersOf` = 复用 `parseDumpConfig` 的同一 YAML 解析（不求值）+ 方言中的包名与配置键。合成样例与 `dup-mcp-name`（含一个 `!!js` 服务器名的行）的输出样本：`.tmp/p044/t001/e1-dump-sample.yml`。
- **E4 成立**（插件运行器镜像，同一能力集与 seccomp，`runsc run --pass-fd=3:3`，`--network=none --host-uds=open`）：沙箱内 `127.0.0.2`、`127.0.0.3`、`127.0.0.9` 同一端口各自监听且互不串线（`127.0.0.1` 上该端口拒绝连接）；只读绑定挂载的 `/etc/hosts` 把两个登记主机名解析到各自的回环地址；回环 → 绑定挂载的 `/run/ds/0.sock` 转发可用，未挂载的套接字 `ENOENT`、在只读 `/tmp` 创建套接字 `EROFS`、外部连接 `ENETUNREACH`；文件描述符 3 的管道在进程 1 中读出凭据 JSON（读完后再读为空，`data-init` 读一次后显式关闭）；OCI `config.json` 与 `runsc` 状态目录中哨兵凭据计数为 0。**偏差（不改设计）**：gVisor 中无能力的 uid 65534 进程也能在 `127.0.0.4:5432`（< 1024）监听——网络栈不限制特权端口。设计的"登记端口 < 1024 时沙箱端口为 10000 + 登记端口"仍保留（不依赖 gVisor 的这一行为，更保守），单元测试锁定映射。
- **E7（JSON 部分）成立**：Node v24.12.0 的 `JSON.parse` reviver 第三参数 `context.source` 给出每个数字的原文（`110105199001011234`、`1.10105199001011e17`、`0.000110105199001`、`2.50`、`-3e-2` 均保持原文）；1 MiB JSON 带 reviver 解析约 26 ms（不带约 3 ms），在结果上限 256 KiB 内可接受。`credentialEchoes` 的开销随 T004 单元测试测量。
- **E2 成立（有两项记入"已知行为"）**（本机 0.2.2-rc.1 契约测试 `packages/kernel-dsh/test/data-mounts.contract.test.ts`）：数据行停用后不启动 stdio 进程；同名会话级挂载与 `guling` 并存，模型可见名 `mcp__synth__<tool>` 与单机 DSH（数据行启用、无挂载）相同。**同名的启用 profile 行与会话挂载并存时两者的工具合并可见**（DSH 不报错、不择一）——产品侧以"冲突即不挂载"处理，合理。**恢复会话时追加的挂载会生效**——产品侧恢复只沿用记录的挂载（不追加），合理。
- **E3 成立（命令形状有偏差，待复核）**（插件运行器镜像，真实 runsc，无网络）：独立固定的 pnpm 12.11.2（`image/pnpm.lock.json`）在安装沙箱中经回环视图安装合成样例（1 包，约 0.8 s）与带依赖的 `mcp-stdio`（2 包，约 0.55 s），锁文件包集合恰等于归档包清单。**偏差 1**：归档锁文件是古灵自己的格式，不能作为 `--frozen-lockfile` 的输入；改为常量参数的 `pnpm install --ignore-scripts`（只指向回环视图）后要求生成的 pnpm 锁文件的包集合恰等于归档包清单且全部为注册表形式（`lockProblem`，单元测试锁定）。**偏差 2**：运行器容器没有 `CAP_CHOWN`，gVisor 的 gofer 不能把可写绑定挂载上新建的文件交给 uid 65534，以 uid 65534 安装一律 `EACCES`；安装沙箱的进程改为**沙箱内 uid 0、全部能力集为空、no_new_privileges**（`INSTALL_UID`），可写的只有本次任务新建的 `/out`；数据沙箱仍为 uid 65534、只读挂载安装输出。设计 4.2 的"uid 65534"由此修订。
- **E4b**（同一镜像，`SandboxManager` + 真实 runsc + `data-init.ts`）：合成样例的数据沙箱约 0.4 s 就绪，`tools/list` 四个工具；凭据哨兵只经管道，运行器文件系统中计数 0。数据源不可达时 PostgreSQL 客户端 10 s 后以 `isError` 返回（替身环境没有数据源）。
- **E5 成立**（2026-11-21，compose 全栈冒烟 `synthDataPluginChain`）：样例的最小 PostgreSQL 客户端在数据沙箱内经回环地址 → `/run/ds/<n>.sock` → 运行器中继 → 钉住地址 172.30.141.30:5432，以 TLS（开发数据源 CA，`NODE_EXTRA_CA_CERTS`，服务器名为登记主机名）与 SCRAM-SHA-256（只读 `synth_ro`）连接合成 `synth-pg` 并返回 `count_by_ward` 结果；端到端 TLS 不被中继终止。
- **E6 成立**：运行器容器内 `dns.promises.Resolver`（容器解析器 127.0.0.11）以 `resolve4` 解析 `dsnet-t1` 上的网络别名 `synth-*.example.internal`；server 以 `judgeResolution` 并入运行器接口地址与控制子网后判定、钉住。可控 DNS 的重绑定（2026-11-21 补）：isolation profile 的 `ds-dns`（覆盖记录之外转给 Docker 内置 DNS）上，主机名解析到运行器自身地址 / 控制地址、古灵服务、元数据地址、允许清单外的诱饵或混合结果时登记一律 422，解析到允许地址时登记并钉住；改指古灵服务后刷新即停用、钉住地址不变（`e2e/data-plugins/data-runner.isolation.test.ts`）。
- **E8**（2026-11-21 补全）：运行器容器含一个就绪数据沙箱约 237 MiB，四个就绪数据沙箱约 306 MiB（每个约 70 MiB）；**每个就绪数据沙箱约 50 个进程与线程**——沿用插件运行容器的 `pids_limit: 256` 时只能起四个，第五个 `runsc` 以退出码 2 失败（全栈红队实测），`data-runner-t1` 改为 `pids_limit: 768`（`DATA_SANDBOX_MAX` 缺省 8 加一个安装沙箱与运行器），监督进程的 `SUP_EXPECT_PIDS_MAX` 同步；合成样例安装约 0.4 s、数据沙箱就绪约 0.3 s；安全撤回到停止由 `RevocationListener` 即时执行（server 隔离测试）。数据网关自身开销（`pnpm bench:pep`，`BENCH_SCENARIO=data`：回合门控、限速、目录、PDP、意图行与结果行两条审计、10 个标识的句柄化，运行器在进程内应答不计时）：顺序调用 P50 6.9 ms / P95 11.9 ms，100 次/秒 P95 28 ms，500 次/秒单租户饱和（约 389 次/秒）——**未达 P95 ≤ 5 ms 的目标**，在 NFR-PERF-002 的 20 ms 之内；主要开销为两次审计写入（意图行为协调者决定 6，不省略）；详见进展日志。
- **栈上发现（2026-11-21）**：每个长驻数据沙箱的 `runsc run` 控制进程留在运行器自己的 cgroup 中（它持有沙箱的标准输入输出），数据模式监督进程的"沙箱外进程数 = 基线"改为"基线 … 基线 + 沙箱子 cgroup 数"；入库对 `kernel-import` 的提示不再计入 YAML 补丁中的行插件名。

## 修订记录

- 2026-11-19 初稿（draft）。
- 2026-11-19 按三份设计审查与协调者决定 1–6 修订（逐项见规格修订记录）：核心（声明的 `text` 限制、内核导入、逐内核版本判定与名称冲突、扩充的永远拒绝集合与运行器自身地址、开发例外标记、确认按安装与绑定重开、角色上限、挂载地址由 `toolBusUrl` 推出、结果分类与无损解析、回显覆盖工具清单与错误、preset、意图行、拒绝节流、目录代号）；内核端口改动清单与可选的 `mcpServersOf`；运行器（控制网络监听、证书身份中的租户、不跟随重定向、独立固定的 pnpm、锁文件来源、端口映射与无能力、凭据经管道、无调试日志、错误不转发、监督判定映射）；数据平面（运行器选择、限速注入创作总线、结果上限配置）；server（会话恢复沿用记录、确切的中继路径列表、声明公钥分发、意图行对账）；数据改动（平台表强制 RLS、`data_credential_refs`、`data_tools.install_id`、`data_catalog_generations`、角色上限、函数签名）；需要同步的文档补全。状态仍为 draft。
- 2026-11-19 按复审（"修后批准"）小修（逐项见规格修订记录）：拒绝节流的 `drain` 与汇总行；`effectiveRoles` 的 `null` / 空集规则；只有 `text` 格式处理文本；结果上限措辞；`data.calling` 字段与 `data_calls_unmatched`；`GULING_DEPLOYMENT` 与控制网络子网前缀；尾数有效数字；声明密钥分离与轮换重建；每个登记数据源一个中继；回显扫描原始行；`mountUrlOf` 在 core；端口改动只剩 `dataDisabledRows` 与 `mcpServersOf`；`pep.decision.server`；4.9 字段定义与 `sandboxCgroups`；`mcp_servers` 迁移；凭据只保存在运行器内存直到沙箱停止。批准（autonomous, 2026-11-19）。
- 2026-11-20 实施偏差（实施代理，待协调者复核）：
  - 4.2 / E3：归档锁文件为古灵格式，`--frozen-lockfile` 无输入可用；安装命令为常量参数的 `pnpm install --ignore-scripts`（只指向回环视图），之后生成的锁文件的包集合须恰等于归档包清单且全部为注册表形式（`sandbox/data-install.ts` `lockProblem`）。安装沙箱进程为沙箱内无能力的 uid 0（`oci.ts` `INSTALL_UID`；运行器无 `CAP_CHOWN`，gofer 不能把新建文件交给 uid 65534）；数据沙箱仍为 uid 65534。
  - 3：`InstanceComposition.dataDisabledRows` 为可选字段（缺省视为空；非空时计入组合杂凑）；准备流水线的期望行把数据行列为停用。
  - 4.1 / 4.3：调用令牌由数据平面的服务令牌密钥签名（kid `data-plane`，运行器以已分发的 `bus_public_key` 验证）；声明令牌用另一把密钥（kid `data-claims`，`platform/data-plane/claims`），因此声明令牌作为调用令牌即 401。数据沙箱与安装沙箱的 runsc 容器 id / cgroup 名由沙箱键与归档杂凑确定性推出（`dataSandboxIdOf`、`installSandboxIdOf`），server 据此判断监督进程报告的子 cgroup 是否已知。
  - 5：Valkey 计数用新的 ACL 用户 `dgate`（键 `dg:*`），不用 `MULTI`（共享连接上并发调用会交错）；拒绝节流以 `dg:f:*`（`SET NX EX 180`，值为租户与成员）判首条、`dg:d:*` 计数并登记到 `dg:idx:<分钟>`，清扫读索引后 `GETDEL`。
  - 7：`model.requested` 的 `requestSha256` 对解析后的请求体重新序列化计算（处理函数拿不到原始字节）；`purpose` 暂为 null（网关不知会话用途）。
  - 接口：`session-events.yaml` 的 `pep.decision.tool` 已是必填字段，数据挂载的判定以它承载服务器内的工具名并加 `server`，不新增 `tool` 字段。
- 2026-11-20 协调者安全复审（偏差 8 项全部接受并附修改，实施代理已落实，详见 tasks.md 实施状态）：锁文件严格解析与 `importers` 核对、根包名与版本校验；安装输出的宿主侧 `lstat` 核对与权限规范化、安装沙箱 `--host-uds=none`；令牌字段顺序与注释、`jti` 内存缓存的重启窗口；拒绝节流的清扫改为只取已关闭窗口、`SPOP` 索引、改名后待审计成功再删除（`ack`）、`EXPIRE NX`；`model.requested` 对转发的同一字符串计算杂凑、`purpose` 实例级不可得、`origin` 按实例类别；运行器 OpenBao 策略只读本租户数据源路径（不含声明私钥）；镜像 `gvisor-verified` 阶段与 pnpm 二进制杂凑复核；`data-init` 包根前缀判定；`data_runner_pin` 只在 server 系统路径（docs-gate 8b）。
- 2026-11-21 实施（第三个实施代理）中的设计偏差与修正（决策不变，详见 tasks.md 实施状态）：句柄命名空间改为 `dp-` + SHA-256(安装 id) 前 24 位十六进制（`dp-<安装 id>` 超出句柄表命名空间规则）；回合外的数据挂载调用在传输层被拒后经网关的节流审计（`ToolBusService.auditDataOutsideTurn`）；运行器 `pids_limit` 768（每个数据沙箱约 50 个进程与线程）；isolation profile 的 `ds-dns`、`ds-decoy`、`dsnet-t2`（无第二个运行器）；`guling-ops` 策略加数据源凭据的写入与列出；开发栈 `restrictGenerated` 不再收紧 `data-tls`。
- 2026-11-21 E8：数据网关开销顺序 P95 11.9 ms，未达 ≤ 5 ms 目标（NFR-PERF-002 的 20 ms 内）；见进展日志。
- 2026-11-21 按三项代码审查修正（决策不变，逐项见 tasks.md 实施状态与规格修订记录）：2.4 新会话的数据挂载按实例**正在运行**的组合（插件、内核版本、停用的数据行）计算，组合中非数据归档没有该内核版本的 `mcp_servers` 记录即视为名称不确定；恢复时记录的挂载与之求交（只减不增）；2.7 目录缓存键为（挂载 id、归档杂凑），只使用本归档的工具；需要会话声明而没有签名器即 `scope-unsupported`；2.9 入库报告另有 `bundlePatches`（每个包自己的 `dsh.bundle.patch` 文件），数据插件的内核导入豁免只认根包的这些文件，`launch.entry` 只能是 `.js` / `.mjs` / `.cjs`；审核试用只接受 `dsh` 条目的版本（0028 重新定义 `review_trial_admissible_internal`）；数据平面观察到的凭据回显以定义者 `data_report_credential_leak` 持久记录在运行时行（`leak_reported_at`），挂载随即被拒，对账停用并记录凭据引用，重新启动清除；回显遍历改为迭代（无深度上限，节点上限即 `bad-output`）；拒绝节流的计数由各副本以原子 `RENAME` 认领（`dg:c:<副本>:*`），副本之间不重复写汇总；限速与节流（`dgate`）由自己的配置建立，个人或创作监听存在时必填；登记与刷新先要求运行器可用，固定只以配置的租户写入；`DATA_ALWAYS_DENY` 在 compose-dev 以外与开发例外标记存在时必填；运行器把数据源 CA 复制为自己数据目录下 0644 的副本供沙箱只读挂载，开发 TLS 目录中只有 `*.crt` 为 0644；静态连接器名不得以 `dp-` 开头；rc.2 方言在契约测试通过前没有 `mcpRows`。
- 2026-11-21 复审小修（协调者）：`bundlePatches` 豁免只认根包自身的 YAML 补丁路径（作者在 `dsh.bundle.patch` 中列出的代码文件不再被豁免，单元用例）；入库扫描 `archive.json` 前把已校验的 `sha512-…` 完整性值替换为占位，`MRN` 拉丁关键字两侧加边界（真实杂凑偶然含 MRN 字样曾导致约 0.2%/包 的误拒 `sensitive-root`；回归用例按真实 SHA-512 搜索触发样本）。
- 2026-11-22 注记（规格 047，步骤 9.5a 实施）：rc.2 方言得到 `mcpRows`（与 rc.1 相同，含 `streamable-http` 映射与 `urlKey: 'url'`），rc.2 因而同样记录 MCP 定义并接受数据入库与挂载；kernel-surface 规格 044 复核项 3（恢复时的挂载集合）在 rc.2 上以 `data-mounts.contract.test.ts` 的 `REQ-DP-009 会话恢复时改变挂载集合的内核行为` 复核，结论相同；`server/discover` → `initialize` 的握手顺序相同（规格 047 E7(5)）。
