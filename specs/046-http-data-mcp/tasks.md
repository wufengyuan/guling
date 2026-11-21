---
status: approved (autonomous, 2026-11-21)
spec: 046-http-data-mcp
---

# 任务

## 前置

- 规格 046 的 spec 与 design 已经两份设计审查修订并批准（autonomous, 2026-11-21）；协调者决定 1–3 已写入规格"决定"，待决问题已清空。
- 规格 044（9.6）已提交（73cd813）。9.5a 若先合入并为 rc.2 方言加入 `mcpRows`，T004 同时覆盖 rc.2；否则只改 rc.1 方言并在需要同步的文档第 5 项留给 9.5a 的说明。
- `data-plugin-runner.yaml` 与 `internal.yaml` 的改动在批准后由 T002 写入（规格阶段未修改任何 YAML）。

## 实现代理的简报

- 不读取 `deploy/compose/.env` 与 `deploy/compose/.generated/`，不递归搜索 `deploy/compose`；不打开 `packages/core/test/fixtures/injection/blind/*`。
- 不执行宿主级 Docker 清理，只操作 `guling` 项目的容器、卷与网络；临时文件与实测脚本放 `.tmp/p046/`。
- 只用合成数据与合成凭据（规格 044 的 `P0001`–`P0020`、合成数据源）；源码中不出现凭据形状或 18 位数字形状的字面量（入库扫描会判 `sensitive-root`，规格 044 T012）。
- 古灵代码不读写 `DSH_HOME`；传输拼写只写在 `packages/kernel-dsh/src/dialects/`；CLAUDE.md 的例外不扩大。
- stdio 路径不改行为：`stdio-bridge.ts` 只允许抽出与 HTTP 共用的结果映射（`toBridgedResult`），抽出前先写 AC14 的回归测试。
- HTTP 层的检查只在运行器（沙箱外）实现；`data-init` 只转发字节。
- 任何环节不确定即拒绝：解析失败、上限、重定向、会话 id 异常、协议版本不符、运行器不支持 HTTP——一律拒绝，从不降级、从不重试调用。
- 每个任务先写测试（测试名以 REQ / NFR 编号开头，名称取自规格各 AC），看到失败后再实现。

## 任务

- [ ] **T001** 实测（设计"实测"E1–E5）：脚本在 `.tmp/p046/t001/`；先建最小的 `synth-data-http` 服务器（只回 `initialize` 与 `tools/list`）与一个记录请求的测试桩；E1 决定方言的传输拼写映射（`streamable-http`、`http`、`sse` 与大小写变体；DSH 不接受 `http` 时交协调者登记规格 040 `mcp-http` 的跟踪后续，需要同步的文档第 11 项）与 URL 字面量的提取形态；E2 停用的 HTTP 行不发起连接、同名挂载的工具名；E3 gVisor 中的拨入隧道、SSE 逐块到达与关闭传播、`/run/mcp` 不能创建套接字；E4 官方 SDK 服务器（只在 `.tmp` 实验中使用）对固定请求头与"每请求一条连接"的应答；E5 隧道池在并发 4 加服务器请求应答时不耗尽、开销与进程数。结论写入设计"实测"；不成立的项按被否决方案修订设计并请协调者重新评审。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008、REQ-PLG-001；验证：脚本输出与结论记录。
- [ ] **T002** 接口：按设计"接口改动"与"需要同步的文档"第 1、2 项修改 `docs/04-api/openapi/data-plugin-runner.yaml`（`SandboxSpec.transport` / `http`、`/v1/state.transports`、说明）与 `internal.yaml`（`rejectCode` 说明）；运行 `pnpm gen:contracts`。
  - 关联：REQ-DP-009、REQ-DP-010；验证：`pnpm gen:contracts:check && pnpm lint:api && pnpm docs:check`。
- [ ] **T003** core 声明与入库判定：先写 `packages/core/test/data-declaration.test.ts` 的 AC1 用例（`REQ-DP-009 HTTP 数据服务器的声明须有端口与路径端点且不得有其他 HTTP 字段`、`REQ-DP-010 HTTP 数据服务器的端点只能是沙箱回环上的端口与路径，URL、主机名、数字式主机名、元数据与 IPv6 写法一律被拒`、`REQ-DP-009 HTTP 数据服务器不能以请求头接收凭据，声明中的请求头与凭据请求头被拒`）与 `data-intake.test.ts`（`REQ-DP-009 入库要求声明的传输与每个内核版本的行传输一致`、`REQ-DP-009 HTTP 数据行的 URL 须恰为沙箱回环上声明的端口与路径`）；确认规格 044 的 `http` 即 `data-transport-unsupported` 用例按新规则改写（`http` 无端点为 `data-declaration-invalid`；未知传输仍拒绝）；再实现 `declaration.ts`（`transport`、`http`、`httpEndpointProblem`、`decideDataIntake` 的传输与 URL 比较；`McpServerDef.url` 的类型随 T004）。
  - 关联：REQ-DP-009、REQ-DP-010；验证：`pnpm test -- packages/core`、`pnpm lint`。
- [ ] **T004** 内核端口与方言：先写 `packages/kernel-dsh/test/data-rows.test.ts` 的方言单元用例（官方模板形态的行映射为 `http` 且取出字面量 `url`；`!!js` 的 `url` 为 `null`；E1 判定不接受的拼写与大小写变体为 `unknown`）、`mcp-servers.contract.test.ts`（`REQ-DP-009 官方 MCP 模板形态的 streamable-http 行被提取为 http 传输与字面量 URL`）与 `data-mounts.contract.test.ts`（`REQ-DP-009 停用的 HTTP 数据行不发起连接`、`REQ-PLG-001 合成 HTTP 数据插件在单机 DSH 中以同样的工具名运行`；需要 T008 的样例，先以 T001 的最小样例落在夹具目录）；再实现 kernel-port `McpServerDef.url?`、`McpRowShape.urlKey`、`parseMcpServers` 取 URL 字面量、`dialects/v0_2_2.ts` 的 `mcpRows.transports` 与 `urlKey`；假内核同步。
  - 关联：REQ-DP-009、REQ-PLG-001；验证：`pnpm test -- packages/kernel-dsh`、`pnpm test:contract`。
- [ ] **T005** 运行器 HTTP 桥与隧道：先写
  - `apps/plugin-runner/test/data-tunnel.test.ts`（AC3：空闲拨入上限与多余拨入关闭、取用一次即销毁、空闲连接收到任何字节即销毁、最长空闲 60 s、拨入速率持续超限即 `onAbuse`（L3）、2 s 内取不到即 `sandbox-not-ready`、并发 4 且每个调用有服务器请求应答时不耗尽（文档审查 9）、关闭）；
  - `data-http-bridge.test.ts`（替身服务器经真实 Unix 套接字隧道，AC2、AC4–AC9 的全部用例：请求行与 `Host`、固定请求头逐字段、模块级替身 `net.createConnection` / `net.Socket.prototype.connect` / `dns.lookup` 计数为 0 与运行器回环上真实监听的连接数为 0（H1）、`TunnelAgent` 第二次 `createConnection` 即抛错、每个响应（1xx、3xx、所有状态）与尾部字段先做回显检查且带尾部字段即拒绝（L1）、升级响应与响应前关闭即 `bad-output`（L2）、错误映射为固定标签且日志中不出现错误消息与 `rawPacket`、畸形响应头中的哨兵凭据日志命中 0 次且 `credential-leak` 触发（M2）、服务器请求 id 规则与应答不超出截止时间（L4）、`tools/call` 25 s 后才发响应头时成功（L5）、取消通知只读 4 KiB 并做回显检查（L4）、3xx 五种状态与四种 `Location`、请求体上限、头部与 1xx 上限、编码与类型与 UTF-8、JSON 1 MiB 上限、批量与 id 不符、`structuredContent` 原文、SSE 的响应 / 通知 / 服务器请求应答 / 字节与事件上限 / 提前结束 / 不发 GET 与 DELETE 与 `Last-Event-ID`、会话 id 校验与只在内存中、会话改变与 404 即 `session-lost` 且 `tools/call` 计数为 1、协议版本、凭据在原始头部块 / `Mcp-Session-Id` / SSE 注释与 `id:` / 跨分块 / 404 正文中的每种编码形式、非 2xx 的 `tools/call` 为 `server-error`、头部超时 / 慢速滴漏 / 永不结束的事件流按时限拒绝并另发取消通知、拿到响应即关闭）；
  - AC14 回归：`data-sandbox.test.ts` 加 `REQ-DP-009 stdio 数据沙箱的规格与命令行与 HTTP 支持之前逐字节相同`（在改动 `oci.ts` / `sandboxes.ts` / `stdio-bridge.ts` 之前写入并通过）；
  - docs-gate 逐文件静态检查单元 `tools/docs-gate/test/http-bridge-static.test.ts`（`NFR-SEC-008 HTTP 桥不做任何名称解析，DNS 重绑定无从发生`：设计"需要同步的文档"第 10 项的每条规则各有一个违规样本与一个合规样本，含 `agent: false`、`hostname:` 键、`import('node:dns')`、`data-init` 以变量为主机调用 `connect`）；
  再实现 `src/data/tunnel.ts`（限流与空闲规则）、`src/data/http-bridge.ts`（`TunnelAgent`、`SseReader`、`HTTP_LIMITS`、`HTTP_PROTOCOL_VERSIONS`、`reasonOf`）、从 `stdio-bridge.ts` 抽出 `toBridgedResult`、`tools/docs-gate/src` 新检查与 `cli.ts` 接入。
  - 关联：REQ-DP-010、NFR-SEC-008；验证：`pnpm test -- apps/plugin-runner tools/docs-gate`、`pnpm lint`。
- [ ] **T006** 运行器沙箱、`data-init` 与镜像：先写 `data-sandbox.test.ts` 的 AC2 / AC3 / AC7 / AC11 用例（`REQ-DP-010 运行器以严格模式复核沙箱规格，未知键与非法端点即拒绝`、`REQ-DP-009 HTTP 数据沙箱只比 stdio 多一个只读的隧道挂载，其余 OCI 规格相同`、会话失效即 `exited`（`exitCode -2`）并拆除且随后的进程退出不覆盖第一个终止原因（L7）、`tunnel-abuse` 即 `exited`（L3）、沙箱视图带 `transport`（L8）、`REQ-DP-009 运行器只保留有限条空闲隧道，多出的拨入被关闭`）、`data-api.test.ts`（`REQ-DP-009 运行器报告支持的传输`）与 `data-init-http.test.ts`（`REQ-DP-009 data-init 在 HTTP 模式下丢弃服务器的标准输出与标准错误，等端口可连后才拨入隧道`：宿主上以替身路径运行，含 15 s 未就绪退出码 72 与补拨；`REQ-DP-009 data-init 只把 GULING_CLAIMS_KEYS 交给服务器，未知模式与非法端口即退出`（L6：未知 `mode` 与端口越界退出码 64，stdio 的 `GULING_LAUNCH` 无 `mode` 键））；再实现 `SandboxSpec` 字段与严格复核、`SandboxManager` 按传输选择桥与建立隧道、`oci.ts` 的 `tunnelDir`、`data-init.ts` 的 HTTP 模式、`/v1/state.transports`、`image/build-data-sandbox.ts` 的 `run/mcp` 挂载点；镜像检查 `test/image/data.test.ts` 加 `REQ-DP-009 合成 HTTP 样例在真实 runsc 中经隧道就绪并列出工具`（含哨兵凭据扫描为 0、重定向被拒）。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008；验证：`pnpm test -- apps/plugin-runner`、`pnpm plugin-runner:image:check`。
- [ ] **T007** server：先写 `apps/server/test/data-intake.isolation.test.ts` 的 `REQ-DP-009 HTTP 数据插件经入库与参考准备被接受，stdio 数据插件的判定不变` 与 `data-runtime.isolation.test.ts` 的 `REQ-DP-009 server 只把 HTTP 数据沙箱下发给支持 HTTP 的运行器`（替身运行器不报告 `transports`：不下发、`failures` 不增、`last_failure_code`、挂载不可用、告警）、`REQ-DP-009 运行器回报的沙箱传输与下发的不一致即停止`（L8：每次 HTTP `PUT` 之前重新读取 `/v1/state`，含两次读取之间运行器被换成旧版本）、`REQ-DP-009 HTTP 沙箱因会话失效退出后按退避重启`、stdio 安装的规格摘要不变（不触发重建）；再实现 `reconcile` 的规格字段与运行器能力判断、`apps/server/test/data-stack.ts` 替身运行器的 `transports`。
  - 关联：REQ-DP-009；验证：`pnpm test:isolation -- apps/server/test/data-`、规格 044 的 server 隔离测试回归。
- [ ] **T008** 合成样例与红队夹具：完成 `e2e/fixtures/dsh-plugins/synth-data-http/`（`REQ-DP-009 合成 HTTP 样例的服务器以 JSON 与 SSE 两种方式应答`，样例单元；行的 `url` 恰为 `http://127.0.0.1:3000/mcp`；静态分类单元测试锁定其为可执行，原因含 `mcp-transport-unknown`）与 `redteam-data-http/`（设计第 6 节的全部行为，单元测试以本机替身逐项确认行为可触发）；`synth-data` 的 PostgreSQL / HTTPS 客户端复制进样例；`core` 声明用例加入两个夹具（`REQ-DP-009 合成 HTTP 样例的声明通过入库校验`，从 T003 移来）；运行 `pnpm plugin-fixtures:build --write`。
  - 关联：REQ-DP-009、REQ-PLG-001、NFR-SEC-008；验证：`pnpm test -- e2e/fixtures/dsh-plugins/synth-data-http e2e/fixtures/dsh-plugins/redteam-data-http`、`pnpm plugin-fixtures:build --check`。
- [ ] **T009** 冒烟与全栈隔离：先写冒烟 `REQ-DP-009 synthHttpDataPluginChain`（`tools/stack/src/data-plugin-checks.ts`，专用冒烟空间、空间范围安装、独立凭据引用）、`e2e/data-plugins/data-gateway-http.isolation.test.ts`（AC10 五项：回合外被拒并审计、按会话限速、意图行与结果行、句柄化与裁剪、证据接口）与 `e2e/data-plugins/data-runner-http.isolation.test.ts`（AC13 第 1–7 项，每项一条 `NFR-SEC-008` 测试；AC2 的沙箱内连接尝试；AC3 的 `/run/mcp` 套接字创建；AC8 的第一次回显即停用）；再补齐所需的种子与辅助（`e2e/data-plugins/harness.ts`）。
  - 关联：REQ-DP-009、REQ-DP-010、NFR-SEC-008、NFR-SEC-009、REQ-CH-008；验证：`pnpm stack:up && pnpm stack:smoke`、`COMPOSE_PROFILES=isolation pnpm test:isolation -- e2e/data-plugins`。
- [ ] **T010** 文档同步与审查：按设计"需要同步的文档"第 5、6、8 项写入 kernel-surface、arc42（第 8 章、第 11 章 R148–R150）、`docs/07-operations/data-plugins.md`、规格 044 修订记录；起草第 3、4、7、9、11 项（ADR-0046 第 41、61、104、130、152 行的注记、PRD 注记、R139 拆分、路线图 9.6a 的关联需求与"URL 约束"注记、`mcp-http` 跟踪后续）交协调者批准；`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer` 三项实现审查，意见逐项修订并记入规格与设计的修订记录。
  - 关联：全部；验证：三份审查通过、`pnpm docs:check`。
- [ ] **T011** 完成的定义：`pnpm stack:reset` 后从全新栈运行 `pnpm check`、`pnpm test:contract`、`COMPOSE_PROFILES=isolation pnpm test:isolation`（全量，含规格 044 的全部用例，证明 stdio 不变）、`pnpm plugin-runner:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`（回归）、`pnpm docs:check`、`pnpm lint:api`、`pnpm gen:contracts:check`；跳过的检查在提交说明中写明原因与风险；交协调者更新路线图 9.6a 状态与进展日志。
  - 关联：全部；验证：上述命令全部通过。

## 实施状态（实施代理维护，中断后从这里接续）

- 2026-11-21 规格、设计与任务起草（draft）。规格阶段只新建 `specs/046-http-data-mcp/`；没有修改任何 YAML、ADR、PRD 或路线图——全部列入设计"需要同步的文档"。起草时核对代码发现：方言 `v0_2_2.ts` 的 `mcpRows.transports` 只登记了 `http`，官方模板的 `streamable-http` 行现被提取为 `unknown`（T001 E1 确认后在 T004 修正）。风险编号 R148–R150 为暂定。
- 2026-11-21 按两份设计审查（安全：H1、M1、M2、L1–L9；文档 / 内核：1–9）与协调者决定 1–3 修订 spec / design / tasks（逐项见规格修订记录）；待决问题清空；spec、design、tasks 批准（autonomous, 2026-11-21）。`pnpm docs:check` 与 `pnpm lint:api` 通过。共享文件仍未修改，全部在设计"需要同步的文档"（第 1–12 项）。
- 下一步：从 T001 开始。
