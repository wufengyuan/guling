---
status: approved (autonomous, 2026-11-13)
---

# 5 构件视图

## 5.1 第一层：总图

从上到下是一次请求经过的层：端侧接入、统一接入网关、控制面与运行时、数据平面、数据与知识源；审计与可观测横切所有层。

```mermaid
flowchart TB
  subgraph 端侧接入
    WB[Web 工作台] --- EMB[业务系统内嵌] --- MOB[移动端 · IM] --- API[开放 API · SDK] --- TRG[定时与事件触发] --- CON[管理控制台]
  end
  GW[统一接入网关<br/>SSO · 会话代理 · 事件流 · 待办推送 · 限流配额]
  subgraph 控制面[古灵控制面]
    direction LR
    C1[租户·空间·成员] --- C2[数据权限策略] --- C3[插件权限] --- C4[插件·连接器注册]
    C5[模型注册与路由] --- C6[知识库管理] --- C7[Agent 工厂] --- C8[评测与反馈]
    C9[产物中心] --- C10[记忆管理] --- C11[审批与人工确认] --- C12[运行时池与版本]
  end
  subgraph DSH[DSH 运行时池（内核，不修改）]
    I1[空间 A 实例] --- I2[空间 B 实例] --- I3[试跑实例]
    CP[古灵上下文插件（外挂）]
  end
  subgraph 数据平面
    BUS[MCP 工具总线 + PEP<br/>允许/裁剪/拒绝/转审批 · 输入防护 · 写操作确认]
    MG[模型网关<br/>本地：执行 · 监督 · 嵌入 · 重排]
    EG[出域网关<br/>规则 + 监督 agent]
  end
  subgraph 数据知识记忆[数据、知识与记忆]
    LAKE[数据湖 L0–L3] --- KB[知识库] --- MEMS[记忆存储] --- CONN[业务连接器] --- HDL[实体句柄] --- SBX[代码沙箱] --- INF[推理资源] --- DOC[文档解析]
  end
  CLOUD[云端大模型]
  端侧接入 --> GW
  GW -->|鉴权 · 查权限 · 待办| 控制面
  GW -->|驱动会话 · 应答审批| DSH
  控制面 -->|patch · 插件 · 记忆| DSH
  DSH -.->|事件| 控制面
  控制面 -->|下发策略| BUS
  DSH -->|MCP 调用 + 令牌| BUS
  DSH -->|OpenAI 兼容| MG
  BUS --> 数据知识记忆
  MG --> INF
  MG --> EG
  EG ==>|唯一出口| CLOUD
```

## 5.2 第二层：部署单元与代码模块

| 部署单元 | 代码 | 职责 | 为什么独立进程 |
|---|---|---|---|
| server | `apps/server` | 接入网关、会话代理、控制面 API、运行时池管理（模块化单体） | — |
| data-plane | `apps/data-plane` | MCP 工具总线、PEP（规则 PDP，规格 010）、写操作执行；实体句柄（规格 012：结果标识换句柄、声明参数中的句柄解析、加密映射表）；输入防护规则版（规格 014：工具结果与连接器工具元数据检测，命中整串替换并审计）；句柄显示服务（规格 023，ADR-0028：披露记录、`RevealService` 与 `RevealLimiter`，内部接口 `POST /internal/v1/handles/reveal`，先审计后返回） | 权限执行点，故障域与控制面分开；MCP 端口只在 kernel 网络、内部接口只在 app 网络（ADR-0018） |
| model-gateway | `apps/model-gateway` | 模型网关 + 出域网关（规格 013：实例绑定凭据、按目录路由、规则版出域判定、全域内模式、计量） | 唯一接入 egress 网络的服务，只在 kernel 网络地址监听；依赖规则 `model-gateway-boundaries`：只依赖 core、db、crypto |
| archiver（步骤 4.5，规格 018，ADR-0023） | `apps/server/src/archiver-main.ts`（server 镜像，换启动命令） | 每轮逐租户：签名检查点（审计链头 + `session_events` 摘要）、写入 S3 对象锁归档、对账、会话保留期清理；`--once [--cutoff now]` 供冒烟与将来的 CronJob，`--probe` 只跑 WORM 探针 | 签名私钥、归档写凭据、`guling_archiver` 连接串与清理权限不进入面向用户的进程；不监听任何端口；只接 app 与 internal 网络 `archive`（ADR-0006 之外的第四类进程） |
| runtime-host | `apps/runtime-host` + DSH | 在内核网络中托管 DSH 实例进程，转发其 stdio | 第三方内核，网络隔离 |
| 非生产运行时宿主（步骤 6.4，规格 038） | `apps/runtime-host`（`HOST_CLASS=nonprod`）+ DSH | 试跑池实例（`kernel-np`）；按租户固定，`POST /host/recycle` 后由重启策略拉起 | 试跑故障不影响空间实例（ADR-0043） |
| 插件运行容器（步骤 6.4，规格 038） | `apps/plugin-runner`（`src/main.ts`） | 受信运行器：控制接口、按租户固定、令牌校验的 MCP 接口；每次调用经 `choom` 启动一个新的 `runsc --network=none` 沙箱执行插件代码，调用前后核对残留 | 插件代码不可信（gVisor 沙箱、4 项能力 + 定制 seccomp） |
| 外部监督进程（步骤 6.4，规格 038） | `apps/plugin-runner`（`src/supervisor-main.ts`，同一镜像） | 从容器外观察运行容器与非生产宿主（cgroup inode、进程数、残留 cgroup、卷、上限）并给出 `Verdict` | 失陷的运行器不能伪报重启与残留 |
| 连接器 | `apps/connectors/*` | 业务系统 / 数据湖的 MCP 服务；`synthetic-clinical`（`synth`）为只含合成数据的演示与测试连接器（规格 011）；`data-lake`（`lake`，步骤 4.8，规格 027）为数据湖服务视图上的参数化模板、分级只读角色与统计披露控制（统计型连接器，单副本） | 各自部署、各自凭据；依赖规则 `connectors-boundaries`：`src` 只依赖 mcp-kit、crypto、zod 与 Node 内置；例外 `connectors-boundaries-lake`：`data-lake` 另可依赖 `pg` 与 `@guling/secrets`（数据湖驱动、经 OpenBao 专用监听取口令）模块 |
| 前端 | `apps/workbench`（2.9 起：React 19 + Vite + antd 6 + Ant Design X，只依赖 `contracts` 的类型，依赖规则 `workbench-only-contracts`）；管理控制台（2.10 起）并入同一 Web 应用的 `src/console/`（`React.lazy` 单独成包，偏离原 `apps/console` 规划，规格 007）；9.4 起 DSH 式工作台布局（左侧栏插件 / 设置、右侧 skill / 证据 / 文件 / 待办，`src/plugins/`、`src/settings/`、`src/right/`，规格 042，只经本源 `/api/*`，不加载 DSH Web 界面）、`apps/mobile`、`apps/embed-sdk` | 用户界面 | 静态资源（edge 镜像内构建） |
| Python 服务 | `services/doc-parser`、`services/kb-ingest` | 文档解析、知识入库 | Python 生态 |
| 沙箱服务 | `apps/sandbox-service` | 每会话一个代码执行沙箱 | 需要特权创建隔离环境 |

共享包：

| 包 | 职责 | 允许依赖 |
|---|---|---|
| `packages/kernel-port` | 古灵自有内核契约：五接口类型、能力表、标准事件、错误码 | 只有 zod |
| `packages/kernel-contract` | 契约测试套件、假内核、脚本化模型 | kernel-port |
| `packages/kernel-dsh` | DSH 适配器、方言、profile 编译、上下文插件 | kernel-port、DSH |
| `packages/core` | 领域层（租户、令牌、PDP 接口、运行时池、会话代理、审批、审计、记忆…） | kernel-port、contracts、crypto（不依赖 Web 框架） |
| `packages/contracts` | 由 docs/04-api 生成的 TypeScript 类型（运行时校验直接用文档 Schema，ADR-0015） | — |
| `packages/db` | 迁移、仓储、RLS | core |
| `packages/crypto` | 签名、加密、哈希抽象（国际 / 国密）；实例模型凭据 v3（`glm3_`，Ed25519，规格 019）；规格 021：`CryptoSuite`（`intl` / `sm`，业务按能力分支）、SM2 / SM3 / SM4 原语与 `aead2`、校验方的允许集合 `Verifiers`、中继标注签名、`CryptoProvider` 端口（软件实现 `SoftSmProvider` 在 `packages/secrets`，密码机经进程外代理，适配器另立步骤）；`@noble/curves` 只在本包内 | — |
| `packages/secrets` | OpenBao 客户端（规格 019，ADR-0024）：AppRole 登录与续期、KV v2、Transit 签名与公钥集合、数据库静态角色口令、健康探测与失败即拒绝；文件后端（仅宿主机开发）；国密软件提供方 `SoftSmProvider`（规格 021）。只由应用组合根与工具引用 | core（端口）、crypto（`CryptoProvider` 端口与国密原语，规格 021），不引入第三方库 |
| `packages/mcp-kit` | 连接器开发套件：模板与声明校验、服务令牌中间件、测试桩（规格 010）；插件入口 `@guling/mcp-kit/plugin`（只导出 `defineConnector` / `ToolFailure`，只依赖 zod）、`mcp-kit/dev` 的 `tryTool`、插件模板与示例 `plugin-bmi`（规格 038） | core（声明校验与平台禁止清单）、crypto、MCP SDK、zod |
| `packages/ui` | 前端共享组件 | React |
| `tools/forensics` | 取证包离线校验工具 `src/verify.ts`：单文件，可单独复制到无古灵环境运行（规格 018） | 只有 `node:` 内置模块（依赖规则强制） |
| `e2e`（测试包） | 跨部署单元的测试：`e2e/kernel` 远程 DSH 契约与平台禁止工具覆盖各方言；`e2e/browser` 本地栈上的 Playwright 端到端（规格 008，经浏览器与 HTTP 接触系统，不 import 业务包）；`e2e/bench` PEP 性能基准（规格 010，`pnpm bench:pep`，真实数据库） | Playwright、各内核包（仅 `e2e/kernel`）；server 组合根与 bootstrap、db、core、runtime-launcher、kernel-contract、sim-model、data-plane、mcp-kit（仅 `e2e/bench`） |

依赖规则由 `.dependency-cruiser.cjs` 强制（ADR-0004、ADR-0006）。

## 5.3 DSH 五个接口

古灵只通过这五个接口和 DSH 打交道；DSH 升级时跑一遍这五个接口的契约测试，通过即可换版本。

| 接口 | DSH 侧 | 古灵侧 |
|---|---|---|
| 1 配置 | profile / patch：agent、子 agent、可用工具、模型选择 | Agent 工厂的 preset 按会话映射（server 合并渲染的说明文件、工具总线收窄、`openSession({ model })`），不产生 patch（规格 036，ADR-0041）；不改 DSH 自带配置 |
| 2 工具 | MCP 客户端 | 数据湖、知识库、业务系统、实体句柄、记忆、代码执行全部做成 MCP；数据权限在 MCP 侧判定 |
| 3 模型 | OpenAI 兼容 provider | 只指向古灵模型网关，DSH 不持有任何厂商密钥 |
| 4 驱动 | SDK / ACP / Web RPC | 会话代理建会话、发消息、读事件、应答审批（协议选择见 ADR-0011） |
| 5 事件 | 会话事件流：turn、step、工具调用、子 agent 收尾、交付物 | 执行时间线、审计、产物沉淀 |
| 外挂插件 | 插件管理 / DSH-BOOT | 古灵上下文插件：给每次 MCP 调用加上当前会话的上下文令牌（若 DSH 原生支持按会话请求头则不需要） |

## 5.4 业务模块落点

| 业务模块 | 所在层 | DSH 已提供 | 古灵自建 | 接口 |
|---|---|---|---|---|
| 数据接入（数据湖） | 数据平面 | MCP 客户端 | 数据湖 MCP、分级视图 L0–L3、实体句柄、PEP | MCP |
| 模型接入 | 数据平面 | OpenAI 兼容 provider | 模型注册、模型网关、密钥托管、出域规则与监督 agent | provider |
| 插件管理 | 控制面 | plugin-manager、profile / patch | 插件仓库、签名与版本、按租户 / 空间分发、上下线 | patch |
| 连接器管理 | 控制面 + 数据平面 | MCP 客户端 | 业务系统只读适配器，统一注册成 MCP | MCP |
| 插件权限 | 控制面 | preset 级工具集合 | 会话的 preset 工具快照：`tools/list` 按会话收窄，PDP 之后由工具总线拒绝未启用的工具（原因 `preset`） | PEP |
| 人员权限（含数据权限） | 控制面 | 无（只有匿名安装 id） | 租户与空间、SSO、RBAC、ABAC（用途、范围、级别）、紧急访问与事后审查 | 网关、令牌、PEP |
| 知识库管理 | 数据平面 | 技能目录 | 入库、切分、向量与全文索引、版本与出处、按空间可见 | MCP |
| 应用调用 | 接入层 | Web RPC、SDK、ACP | 会话代理、应用 API、标准化事件流 | SDK / ACP |
| 端侧接入 | 接入层 | 自带 Web 客户端（不对最终用户开放） | 工作台、内嵌侧边栏、移动端、IM | 网关 API |
| 产物沉淀发布 | 控制面 | 交付物与文件变更事件 | 产物中心：入库、审核、版本、溯源、复用为模板 | 事件 |
| 多用户 / 多租户 | 接入层 + 运行时 | 会话、后台任务按会话隔离 | 租户隔离、会话归属、实例池调度、配额、上下文插件 | 驱动、插件 |
| 上下文与记忆 | 控制面 + 数据平面 | 会话存储（按工作目录分组）、上下文压缩、AGENTS.md 指令链 | 记忆服务（四个范围）、抽取与确认、MCP 记忆工具 | cwd、AGENTS.md、MCP |
| 审批与人工确认 | 控制面 | 提问工具、权限审批（需外部应答者） | 待办中心、审批流、写回确认、临时授权审批、紧急访问事后审查；处理结果作为新消息投递回会话（ADR-0013） | MCP `ask_user`（`guling` 挂载）+ 会话消息投递 |
| 评测与反馈 | 控制面 | 无 | 评测集、回归、红队、反馈，接入发布闸门与升级流水线 | 驱动、事件 |
| 用户自建 agent | 控制面 | preset、persona、skill、子 agent | Agent 工厂：草稿（作者独享）→ 试跑（试跑池，写不执行）→ 提交 → 非作者审核 → 发布不可变版本 → 停用（6.2）；闸门、双人评审与灰度属 6.3 | 会话级映射 |
| 审计 | 横切 | 会话事件日志 | 汇聚权限决策、出域判定、监督结论，哈希链 WORM | 事件 |

步骤 4.2 新增构件（规格 017，ADR-0022）：

- `packages/core/src/access-policy.ts`：版本化的声明式策略数据 `ACCESS_POLICY`（用途 × 级别 × 写规则 × 个体标识参数规则 × 可否紧急访问），加载时自检、深冻结、登记；`tool-policy.ts` 的 `rulePdp` / `createPdp` 按表求值并输出数据范围义务与策略版本。
- `SpaceGrantService`（`space-grants.ts`）：临时授权的申请、审批、收回、取代与清扫；`BreakGlassService`（`break-glass.ts`）：紧急访问的发起、结束、清扫、事后审查与报表；`TodoSignals` / `TodoNotifier`（`todo-signals.ts`）：成员级待办信号（server 进程内订阅表，`/api/me/todo-events`）。

步骤 4.5 新增构件（规格 018，ADR-0023）：

- `packages/core/src/archive/`：`checkpoint.ts`（纯函数：会话事件行哈希、段、叶子、根、检查点规范文本与严格解析、断点与累计历史）；`format.ts`（归档对象的确定性记录与分部分）；`ports.ts`（检查点存储、审计区间读取、会话事件来源、归档存储、保留期、租户锁等端口）；`ArchiveService`（`service.ts`，archiver 的一轮：增量校验 → 补齐检查点 → 归档 → 对账 → 健康时清理）；`ForensicService`（`forensic.ts`，审计范围取证包：快照读取、加密、先审计后交付）；`console.ts`（归档状态、增量 / 全量校验、保留期设置）。
- `packages/crypto`：`Ed25519CheckpointSigner`、`CheckpointKeyring`（审计签名与公钥包，拒绝与服务令牌公钥相同的密钥）；取证包封装（scrypt + AES-256-GCM）。
- `packages/db`：检查点、审计区间、会话事件、保留期与租户锁的 PostgreSQL 适配器（archiver 以 `guling_archiver` 连接）；`pnpm audit:ack`（`audit-ack-cli.ts`，所有者连接登记断点 / 会话异常 / 归档不一致的确认）；`pnpm audit:verify --deep`（`audit-cli.ts`）。
- `apps/server/src/archive/`：`config.ts`（archiver 启动配置，任一不符即拒绝启动）、`s3.ts`（以 `node:crypto` 实现 SigV4 的最小 S3 客户端，`redirect: 'error'`，不引入 AWS SDK）。
- 工作台控制台：审计页"归档"区域（`ArchivePanel`）、取证包导出对话框（浏览器生成口令）、租户设置页的会话保留期。

## 5.4a 个人实例与插件体系（ADR-0044–0047，2026-11-17 接受，阶段 9 实施）

步骤 9.1（规格 039）已实现个人实例、个人宿主与中继；其余构件的代码位置在步骤 9.2–9.7 的规格中确定。9.1 的代码位置：

- 启动器 `apps/runtime-host/src/launcher/`（uid 0，6 项能力；类型化 IPC 请求、OCI 生成、tmpfs、cgroup、fsops），宿主进程 `apps/runtime-host/src/personal/`（uid 10010，无能力；控制接口、标注私钥、stdio），中继 `apps/runtime-host/src/relay/`，沙箱内转发器 `apps/runtime-host/sandbox/forwarder.ts`；启动器与中继互不依赖（`.dependency-cruiser.cjs`）。
- 纯模块 `packages/gvisor`（runsc 参数、cgroup 委派、加固自检、残留、个人实例 OCI、内核探测）与 `packages/relay-stamp`（标注、核对、Valkey 随机数存储、宿主清单、开发 CA、个人监听配置；规格 021 起标注的签名与摘要经 `@guling/crypto` 的套件，依赖 `packages/crypto`）。
- 领域：`packages/core/src/personal-instances.ts`（类别、路由键、组合哈希、患者数据判定、宿主选择、空闲规则）、`RuntimePool.acquirePersonal` 等、`SessionService` 的个人路径与回合标记、`ToolBusService` 的回合门控 / ≤ L2 / 执行者放置 / `egress-flag-stale`；数据库侧 `packages/db/src/personal.ts`。
- 上游：模型网关 `apps/model-gateway/src/personal.ts`，数据平面 `apps/data-plane/src/mcp.ts` 的 `listenMcpPersonal` 与 `GET /internal/v1/spaces/{id}/data-profile`；server `apps/server/src/personal-hosts.ts` 与 `handlers/personal.ts`。

步骤 9.2（规格 040）新增的代码位置：

- 内部包源 `apps/package-source`（只读 npm 注册表接口；按中继标注的 `vw` 视图与 `auth_pkg_instance` 授权；开发阶段只有夹具存储 `FixtureArchiveStore`）；标注的 `pkg` 目标与 `vw` / `gen` 声明在 `packages/relay-stamp`，中继的 `pkg` 上游在 `apps/runtime-host/src/relay/`。
- 启动器新操作（`prepare-setup`、`prepare`、`verify`、`rebuild`、`workspace`、`drop-generations`）与准备 / 核对 / 工作区沙箱（`packages/gvisor` 的 `auxiliaryOciSpec`）；沙箱脚本 `apps/runtime-host/sandbox/prep-runner.ts`（执行方言给出的 `dsh plugin add` / bootstrap）与 `sandbox/wsops.ts`（隔离、skill 索引、导出、重置）。
- 领域：`packages/core/src/dsh-plugins/`（归档格式与分类、有效插件集 `NoPlugins` / `FixturePluginSet`、准备规划与 `PreparationPipeline`）、`kernel-permissions.ts`（DSH 原生权限请求的自动规则与成员决定）；方言的个人层、准备命令与 `--dump-config` 解析在 `packages/kernel-dsh`；夹具与参考准备工具在 `tools/plugin-fixtures`。

步骤 9.3（规格 041）新增的代码位置：

- 市场领域 `packages/core/src/market/`（报告模式、入库判定、SBOM、冲突与取锁顺序、展示资源净化、有效插件集、`MarketService`、入库 worker、`InstallService` / `InstallPluginSet` / `UnionPluginSet`、`RevocationService`、端口 `ports.ts`），不依赖 `@deepseek-ai/*` 与 `kernel-dsh`；仓储 `packages/db/src/market.ts`、`installs.ts`（平台表只经定义者函数）。
- server：入库宿主客户端 `apps/server/src/intake-host.ts`、市场接口绑定 `market.ts`（上传以流读取、超限即 413）。
- 入库宿主：个人宿主镜像以 `HOST_CLASS=intake` 运行（`apps/runtime-host`：`sandbox/intake.ts`、`view-registry.ts`、`read-file.ts` 与启动器的 `intake-*` 操作）；包源数据库存储 `apps/package-source`（`PgArchiveStore`、`CompositeArchiveStore`）。
- 工具 `tools/plugin-archive`（域外打包、`market:import`、`market:vulndb`；夹具构建复用其归档写出）。

步骤 9.5（规格 043）新增的代码位置：

- 创作领域 `packages/core/src/authoring/`（`AuthoringService`：草稿字节只在内存的打包 → 扫描 → 判定、试用、提交、重置、对账与清理；`decideDraft`；工作区路径规则 `paths.ts`），不依赖 `@deepseek-ai/*`、`kernel-dsh` 与 `apps/*`；归档构建 `packages/core/src/dsh-plugins/archive-build.ts`（`tools/plugin-archive` 与打包沙箱共用）；`AuthoringPluginSet`、观察行与豁免规则在 `dsh-plugins/`；仓储 `packages/db/src/authoring.ts`（成员事务 `inMember`）。
- 非生产个人宿主：个人宿主镜像以 `HOST_CLASS=personal-nonprod` 运行，只承载创作实例（`apps/runtime-host`：`sandbox/pack-draft.ts`、`wsops.ts index-plugins`、启动器的 `authoring-pack`）；创作接口 `docs/04-api/openapi/authoring.yaml` 由 `apps/server/src/handlers/authoring.ts` 绑定；工作台 `apps/workbench/src/authoring/`。

| 构件 | 所在部署单元 | 职责 | 依据 |
|---|---|---|---|
| 个人实例 / 创作实例 | 个人运行时宿主 `runtime-dsh-p-*` / `runtime-dsh-pn-*`（运行时宿主的新类别） | 每（租户、成员、空间、用途）一个 DSH 进程，在容器内 `runsc --network=none --host-uds=open` 长驻沙箱中运行，加载成员的有效插件集；创作实例（`authoring`）在非生产宿主 | ADR-0044、ADR-0045 |
| 中继 | 运行时宿主内、沙箱外 | 按实例每上游一个 Unix 套接字；受信 HTTP/1.1 解析、头清理、方法与路径允许清单、逐请求签名标注、到上游 mTLS | ADR-0044 |
| 准备沙箱 | 运行时宿主内 | 一次性 gVisor 沙箱：`dsh plugin --profile acp add\|remove`、无网络的 `dsh --dump-config` 一致性检查、草稿打包、skill 索引、工作区隔离；只经中继到包源视图 | ADR-0045 |
| 执行者池 | 共享运行时宿主（今天的 `runtime-dsh`） | 只运行执行者会话的共享实例：ADR-0014 基线、从不加载第三方插件、只用域内执行模型；L3 只在这里 | ADR-0044、ADR-0029 |
| 数据网关 | data-plane（工具总线的扩展） | 按会话以同名 MCP 挂载数据插件；核对中继标注、回合门控、限速、PEP、句柄、未登记标识检测、同步审计；转调数据插件运行器 | ADR-0046 |
| 数据插件运行器 | `data-runner-*`（插件运行容器镜像的 `data` 类别，规格 044） | 按租户静态固定；每（安装、归档杂凑、服务器）一个长驻 gVisor 沙箱托管 stdio 数据 MCP 服务器，凭据以自己的 AppRole 读取并只经管道进沙箱，只经沙箱外中继连到钉住地址；无网络的一次性安装沙箱从回环视图安装 | ADR-0046 |
| 内部包源 | `package-source` | 只读 npm 注册表接口，按中继标注中的归档杂凑限定视图，没有上游与写接口 | ADR-0047 |
| 插件市场 | server（控制面）+ 管理控制台 | 归档入库检查（解包安全、敏感数据扫描、静态可执行分类、参考准备）、审核、发布、撤回、安装范围与有效插件集 | ADR-0047 |

### 数据插件与数据网关（规格 044，步骤 9.6）

- 领域：`packages/core/src/data-plugins/`（声明解析、地址判定与永远拒绝集合、确认与角色上限、凭据回显、结果处理与无损解析、挂载与沙箱键、数据网关判定、监督判定、`DataPluginService` 管理与编排）；`ToolBusService` 的数据挂载入口 `visibleDataTools` / `callData`、按会话限速与拒绝节流；`SessionService` 的同名会话级挂载与 `session_data_mounts`。
- 数据库：迁移 0028（数据源、绑定与凭据引用归属、按安装的工具确认、目录代号、角色上限、运行时状态、会话挂载，平台表 `platform_data_allowlist`、`data_runner_pins`；定义者函数 `auth_data_mount`、`data_tool_catalog`、`data_called_for_session`、`data_calls_unmatched`、`data_install_archive`）；`packages/db/src/data-plugins.ts`。
- 应用：server `handlers/data-plugins.ts`（`data-gateway.yaml`）、`data-runners.ts`（控制客户端）；data-plane `mcp.ts` 个人监听的 `/mcp/i/<实例>/d/<挂载 id>`、`data-runner-client.ts`、`rate-limit.ts`；运行器 `apps/plugin-runner/src/data/`、`sandbox/data-init.ts`、`sandbox/data-install.ts`；运行时宿主中继的确切数据挂载路径列表与每实例限速；工作台 `evidence/source.ts` 的 `gatewayEvidence`。

### 管理控制台（规格 045，步骤 9.7）

- 界面：工作台同一应用的 `apps/workbench/src/console`：分组菜单（成员与权限、插件、数据、实例、其他与只对平台管理员显示的平台区）与子路由 `console/route.ts`（页面名白名单、来源枚举、id 为 uuid，路由从不触发写操作）；市场审核（`console/market/*`：队列、审核页、文件查看器、上传与改派审核人、撤回、晋升、平台市场开放）、已安装插件、数据插件与数据源、个人实例与名额、平台区（租户、平台市场审核、兜底审核、包决定、撤回请求、允许清单、运行器）、权限说明（`@guling/contracts` 的 `permission-matrix.ts`，与服务端授权测试共用）；第三方文本一律经 `text/invisible.ts` 的共享不可见字符处理。
- 接口：既有写接口（只有 `submitTenantMarketVersion` / `assignTenantMarketReviewer` 的审核人参数改为 `ReviewerRef`，接受不透明的 `platform-fallback`）；新只读接口 `admin-console.yaml`（`listTenantInstalls`、`getDataPluginSpaces`、`listSpaceDataPlugins`，server `handlers/admin-console.ts`）；`internal.yaml` 增补 `searchAudit.category`、`listPackageDecisions`、`MarketVersionMeta.origin` 与版本内容的包清单。
- 领域：`packages/core/src/market/installs-admin.ts`（授权先于查找、可见范围谓词、严格游标、使用中实例数）、`audit/categories.ts`（审计类别固定表）、`MarketService` 的 `toTenantVersionMeta`（兜底审核人标识只对其本人）与列表上限 + 1 → 503、`DataPluginService.spacesOf / forSpace`。
- 数据库：迁移 0029（`platform_market_decisions_list` 与只供列表的 `market_decision_effective`、`market_assign_reviewer` 收紧、三个平台列表读取 501 行）。

## 5.5 基础设施与横切构件

| 构件 | 组件 | 用途 | 部署 |
|---|---|---|---|
| 密钥管理 KMS | OpenBao（生产形态：raft、TLS、Shamir；规格 019） | KV v2 两个挂载（`platform/` 平台密钥、`kv/` 租户模型密钥）；Transit（实例模型凭据与检查点签名、租户 KEK）；PKI（OpenBao 自身证书与 SeaweedFS gRPC 证书，独立签发者）；数据库引擎（四个服务角色的静态口令轮换）；按服务 AppRole（地址绑定） | compose `openbao` / Helm |
| 关系库 | PostgreSQL 17 | 业务数据、RLS、任务队列（pg-boss） | compose `postgres` / 主从 |
| 向量库 | pgvector（同库） | 知识库与记忆检索 | 同上 |
| 对象存储 | SeaweedFS（S3 API），或客户已有 S3 兼容存储 | 附件、产物、沙箱文件；审计归档（步骤 4.5 起：对象锁 COMPLIANCE + 版本控制的归档桶 `guling-audit-archive`，只有 archiver 的限定身份可写） | compose `seaweedfs`（`chrislusf/seaweedfs:4.53` 按摘要锁定，只接 internal 网络 `archive`） |
| 缓存与发布订阅 | Valkey | SSE 多副本扇出、限流 | compose `valkey` |
| 消息与任务 | pg-boss（PostgreSQL 内）；规模大时 NATS JetStream | 定时任务、入库任务；审批超时与会话清扫在单副本阶段为 server 进程内每分钟清扫（不新增组件），多副本（7.1）时迁到 pg-boss 或数据库咨询锁 | 随 server |
| 高可用与灾备 | PostgreSQL 主从 + 时间点恢复；对象存储多副本 | RPO / RTO（NFR-AVL-003） | 生产形态 |
| 多环境 | dev / test / staging / prod | 见 [部署视图 7.5](07-deployment.md) | — |
| 审计与可观测（横切） | 审计哈希链（`packages/core` 审计模块 + PostgreSQL 只追加表 + WORM 归档）；OpenTelemetry → VictoriaMetrics / VictoriaLogs / Jaeger / Grafana | 防篡改审计、取证包、监控面板、成本计量 | 审计随 server / data-plane；签名检查点与归档在 archiver（步骤 4.5）；可观测为 compose profile `obs` |

## 列级信封加密（步骤 4.3b，规格 020）

- `packages/crypto/src/column-cipher.ts`：列密文格式、HKDF 派生（KCV、按租户、按会话、句柄映射）、附加数据；纯函数，只用 `node:crypto`。`legacy-handles.ts`（旧句柄方案的解密）只允许被 data-plane 的回填子命令引用（dependency-cruiser 规则 `legacy-handle-opener-only-in-backfill`；4.3c 删除）。
- `packages/core/src/envelope/`：列注册表 `columns.ts`（唯一来源）、`TenantKeyring`（每进程每系列一个：`prepare` 租约在业务事务之外、事务内同步 `seal`、`open` 校验 KCV 与 GCM）、维护任务、`BackfillService` 与句柄回填；端口 `DekStore`、`DekWrapper`、`TenantHmac`。
- 适配器：`packages/db/src/envelope.ts`（`PgDekStore`、`ColumnCrypto`，`legacy` / `sealed` 模式）、`packages/db/src/backfill.ts`；`packages/secrets/src/transit-data-keys.ts`（Transit `datakey` / `decrypt` / `hmac`，返回值校验）与文件后端（只在宿主机开发与测试运行器）。
- archiver：`DekLedger`（列级只读 `tenant_data_keys`、DEK 审计）供检查点 v2 的 DEK 核对；校验工具兼容 v1 / v2。

## 模型网关的监督复核构件（步骤 4.4，规格 022，ADR-0027）

- **监督客户端**（`packages/core/src/review-supervisor.ts`，HTTP 实现 `apps/model-gateway/src/supervisor-client.ts`）：每个网关一个；按租户公平排队、份额与预估即拒；每批一个现场生成的哨兵（`review-canaries.ts`，模板 + OpenBao 中的部署种子）；严格输出。
- **复核单元与缓存**（`review-units.ts`、`review-cache.ts`）：数据平面与出域复核按同一规则切单元；规则判定、监督判定与提供方来源三类缓存按（租户, 空间）/（租户, 实例）/（租户, 实例, 后端）作用域，只存套件杂凑。
- **出域管线**（`ModelGatewayService.checkEgress`）：规则（未命中缓存超过 64 Ki 字符时交 `scan-pool.ts` 的 worker）→ 监督复核 → 句柄别名与出站复查（`egress-alias.ts`）→ 审计 → 转发；响应还原后交给内核。
- **内部复核接口**（`apps/model-gateway/src/internal.ts`）：只在 app 网络地址监听；工具结果、元数据与 preset（`review.ts` 的 `pr1`）三种形态。
- **后端按名称**（`model-backends.ts`、`backend-address.ts`）：`MODEL_BACKENDS_FILE`，域内地址校验与连接时钉住。

## 执行者（步骤 4.10a，规格 024 批次 A，ADR-0029 / ADR-0044）

- **server**：`ExecutorService`（`packages/core/src/executors.ts`）——读库判定根会话、父会话实例类别（创作 / 试跑不提供）、回合来源与每人工回合委派上限、限额（成员级事务咨询锁）、执行者池取名额、子会话行与 `executor_tasks`、派生凭据（到期 = 截止时间）、在执行者池实例上开会话（`task` 为第一条用户消息）、结束（吊销、关会话、释放名额、删工作目录、`executor.ended`）、向父会话投递（`origin: executor`，开回合）、截止清扫、路由变化即结束、启动收尾；内部接口 `createExecutor`；子会话的判定改写到父会话事件流。
- **运行时池**：`RuntimePool.acquireExecutor`（池键：租户、空间、内核版本、执行模型路由，评测另加 `eval:<runId>`），只在按租户固定的执行者宿主上启动；`prepareExecutorWork` / `purgeExecutorWork`。
- **data-plane**：工具总线的执行者 PEP（`auth_tool_context` 的执行者闸门、纪元、取数上限 48 KiB、L3 标记与台账 `ExecutorLedger`、参数核对、`markServed` 与审计同事务）、`delegate_executor` 内置工具（中和、输入防护与监督复核）、封装 `ExecutorSealService`（内部接口 `sealExecutorResult` / `dropExecutorLedger`）。台账只在数据平面进程内存中（每执行者 4096 值 / 512 KiB，全局 64 MiB，30 分钟无访问即清除）。
- **runtime-host**：类别 `executor`（`runtime-dsh-exec`），`/executor-work/*`（固定 AGENTS.md、lstat 遍历的清理）。
- **模型网关**：出域规则 `l3-marker`。
- **工作台**：父会话时间线中的"古灵执行者 #n"卡片（只由 server 事件构造），控制台空间配置页的执行者状态。
