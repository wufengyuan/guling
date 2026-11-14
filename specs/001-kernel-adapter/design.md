---
status: approved (autonomous, 2026-11-13)
spec: 001-kernel-adapter
adrs: [ADR-0002, ADR-0004, ADR-0009, ADR-0010, ADR-0011, ADR-0012, ADR-0013, ADR-0014]
---

# 内核适配层设计

## 方案

```
apps/server（组合根注册 DshAdapter）
   │ KernelAdapter.plan({ instanceId, profile }) → LaunchPlan（纯数据，kernel-dsh 编译）
   │ RuntimeHostClient.launch(plan) ──WebSocket(Bearer)──▶ apps/runtime-host（与 DSH 无关，只执行）
   │                                                       └─ @guling/runtime-launcher：写文件 · 空环境 · spawn
   │ KernelAdapter.connect(stdio, profile) → KernelDriver
   ▼
packages/core 只用 KernelDriver / HarnessEvent / KernelCapabilities
```

### 会话凭据（ADR-0010 补充决策：续签）

ACP 的请求头在 `session/new` 时固定，无法在会话中途更换。因此挂载头携带的不是自包含的短期签名令牌，而是**不透明的会话凭据**：256 位随机值，前缀 `gls_`，数据平面只存哈希，与 `sessionId`、`instanceId` 绑定。每次工具调用时，数据平面按凭据查出会话当前的租户、空间、用户、角色、用途、范围（会话代理维护），并校验会话处于活动状态、实例匹配。

- 不需要续签：权限变化立即生效；会话关闭、用户停用、管理员吊销时凭据立即失效。
- 恢复会话（`resumeSession`）时轮换新凭据并重新挂载。
- 执行者会话（ADR-0012）的凭据带 `parentSessionId`，范围不超过父会话。
- 签名式令牌仍用于平台内服务之间（阶段 2.3），不进入内核。

本规格只定义 `ToolMount.headers` 的承载方式与契约用例；凭据的签发与校验在步骤 2.3 / 3.1 实现。arc42 8.2 同步修改。

### kernel-port（只依赖 zod）

`KernelAdapter`（`descriptor`、`capabilities`、`plan`、`connect`）、`KernelDriver`（`openSession`、`prompt`、`cancel`、`setModel`、`closeSession`、`resumeSession`、`onEvent`、`shutdown`）、`KernelCapabilities`、`KernelDescriptor`、`REQUIRED_CAPABILITIES` / `missingCapabilities`、`KernelProfile`（模型网关、指令根标记；**不含工具白名单**）、`ToolMount`、`LaunchPlan`（含 `secretEnv` 名单）、`StdioChannel`、`HarnessEvent`、`KernelError`。驱动没有权限处理器：权限请求永远拒绝（AC6）。

### kernel-contract

- `runContractSuite(name, factory)`：factory 返回 `{ adapter, launch(plan) → StdioChannel, toolAllowlist }`；套件自己启动脚本化模型（`@guling/sim-model`）与测试工具服务（记录挂载头）。用例覆盖 AC3–AC7、AC10。
- `FakeKernelAdapter`：内存内核，直接实现 `KernelDriver` 语义（按会话挂载 MCP、按会话模型、调用模型网关、权限请求拒绝），不依赖 DSH；证明套件本身正确，也供 core 单测使用。

### kernel-dsh（方言字段与 kernel-surface.md 对齐）

- `dialects/v0_2_2.ts`：`versionRange`、`launch`（bin 路径、环境、`--patch` 顺序）、`modelBinding`（llm-pi-ai provider 与 acp 行）、`disabledRows`、`rowDefaults`、`instructions`（agent-instructions 行）、`toolAllowlist`、`driver.modelOption`（`model`、值编码 `["<provider>","<model>"]`）、`toolName`（`mcp__<挂载名>__<工具>`）、`normalizeEvent`。
- `compile.ts`：`KernelProfile` → 有序 patch 列表 `[provider 层, 预设层(预留), 安全层]`，安全层永远最后；行配置从 `rowDefaults` 合并（patch 整体替换行配置）。
- `driver.ts`：基于 ACP `ClientSideConnection`；权限请求一律选择 reject 选项（无 reject 选项则 cancelled），并发出事件；`kernel.unknown` 与错误中的 `headers`、`authorization`、`x-guling-*` 等字段脱敏。
- `adapter.ts`：`DshAdapter`；`connect` 握手后校验内核版本在方言范围内。

### runtime-launcher 与 runtime-host

- `@guling/runtime-launcher`：`launchLocal(plan, { rootDir, secrets, allowedCommands, allowedEnv })`。子进程环境 = `PATH` + 白名单内的计划变量 + 按名字注入的宿主密钥；不继承宿主环境。
- `apps/runtime-host`：`POST /instances`、`DELETE /instances/:id`、`GET /instances/:id/stdio`（WebSocket，二进制帧）、`GET /healthz`；Bearer 认证（`RUNTIME_HOST_SECRET`）；可执行程序白名单 = 镜像内 Node；环境变量白名单 = 通用项 + 由宿主配置追加的内核变量（`DSH_HOME`、`DSH_AGENTS_HOME`、`DSH_TELEMETRY_DISABLED`）；模型网关凭据 `GULING_MODEL_KEY` 由宿主从自身密钥（compose `.env` → 容器环境，阶段 4 改 OpenBao）按名注入。
- 帧内容含会话凭据：不记录帧；kernel 网络为内部网络；阶段 4 改 mTLS。
- 运行时镜像 `runtime/dsh-0.2.2-rc.1/Dockerfile`：Node 24 + runtime-host + 锁定版本 DSH，非 root，只读根文件系统 + 实例数据卷。

## 接口改动
runtime-host 内部接口写入 `docs/04-api/openapi/runtime-host.yaml`（步骤 1.9 T007）。

## 数据改动
无。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 内核隔离 | 只有 kernel-dsh 引用 DSH；新增依赖规则禁止 runtime-host 引用 kernel-dsh / DSH | `pnpm lint` |
| 会话凭据 | 只在 `ToolMount.headers`；驱动与事件脱敏；运行后全量扫描 | AC10 |
| 安全基线 | 编译器保证安全层最后；工具白名单归方言 | AC5 |
| 权限请求 | 永远拒绝 | AC6 |
| runtime-host | Bearer、命令白名单、环境白名单、空环境、路径防护、非 root、kernel 网络、不记录帧 | AC8、AC11 |

## 被否决的更简单方案
- server 直接 spawn DSH：无法把 DSH 放进无出口网络（ADR-0009）。
- 不做 kernel-port、直接用 ACP SDK：升级影响面不可控（ADR-0004）。
- 自包含签名令牌放进挂载头：无法续签与即时吊销。

## 验证方式

测试名以 REQ 编号开头。
- `pnpm test`：`packages/kernel-port/test/kernel-port.test.ts`、`packages/runtime-launcher/test/launcher.test.ts`、`packages/kernel-dsh/test/compile.test.ts`、`packages/kernel-dsh/test/driver.test.ts`、`apps/runtime-host/test/host.test.ts`。
- `pnpm test:contract`：`packages/kernel-contract/test/fake.contract.test.ts`、`packages/kernel-dsh/test/dsh.contract.test.ts`。
- `pnpm lint`：依赖规则。
- `pnpm stack:up && pnpm stack:smoke`：运行时镜像健康检查与网络隔离检查（AC11）。

## 修订记录

- 2026-11-14（规格 013，ADR-0020）：启动计划不再是"不含任何密钥"——新增 `instanceSecrets`（实例绑定的模型网关凭据），名称须在 `secretEnv` 中且须在宿主允许的实例密钥名单内；适配器的 `plan()` 返回不含该字段的计划，由平台经 `withInstanceSecrets` 加入。
