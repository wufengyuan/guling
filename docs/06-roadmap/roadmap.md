---
status: approved (autonomous, 2026-11-13)
---

# 路线图

按步骤推进，不排时间。状态：`todo` · `doing` · `done` · `done (emulated)` · `hold`（暂缓：设计已批准或待起草，按需再启动）（在模拟环境验证，真实环境待验证项见 [external-verification](external-verification.md)）· `blocked-external`。
∥ 表示可与同阶段其他 ∥ 步骤并行；◆ 表示里程碑（打 tag）。进展与决策见 [progress-log](progress-log.md)。

> **当前焦点（2026-11-17，用户决定）**：古灵 = 多用户、能接入医疗数据的 DSH——工作台与插件体系和 DSH 一致（DSH 插件原样运行），古灵只多出多用户、数据接入（数据插件）与相应的权限 / 审计 / 数据管控；插件市场分平台与租户两级。进行中：阶段 9（多用户 DSH；9.0 实验闸门已完成，ADR-0044–0047 已接受（开发阶段），下一步 9.1 个人实例）。开发阶段只用 docker compose。阶段 7、8 与阶段 4 的其余加固项移出当前范围（`hold`）；7.7 的真实数据源改由数据插件实现。6.2、6.4 已完成（2026-11-16 / 2026-11-17）。4.3c 整体暂缓：进行中代码在分支 `wip/4.3c-part1`。


## 阶段 0 · 项目底座

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 0.1 | 独立仓库、pnpm 工作区、TS / oxlint / Vitest / dependency-cruiser、参考 CI | — | `pnpm check` 通过 | done |
| 0.1b | docker compose 基础设施骨架（postgres、valkey、seaweedfs、openbao、nginx）、`stack:*` 命令 | REQ-OPS-001, NFR-OPS-001 | `pnpm stack:up && pnpm stack:smoke` 从干净数据卷通过 | done |
| 0.2 | CLAUDE.md、`.claude` 设置 / 钩子 / 命令 / 审查子 agent | — | 钩子能拦截违规编辑 | done |
| 0.3 | 文档目录、模板、文档地图、术语表 | — | 模板齐全 | done |
| 0.4 | arc42 + Mermaid C4、首批 ADR，修正架构 v0.5 的 5 处问题 | — | 审查通过 | done |
| 0.5 | PRD、NFR、路线图、进展日志；实施方案更新到 v3 | 全部 | 每条 REQ / NFR 映射到步骤 | done |
| 0.6 | 文档门禁：断链、需求 ↔ 路线图追溯、ADR 索引；Spectral 与 tbls 随第一个接口 / 迁移接入（2.1、2.2） | — | 故意制造的不一致被拦下（单测覆盖） | done |

## 阶段 1 · 内核验证与契约

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 1.0 | 脚本化模型服务（OpenAI 兼容，可编排工具调用） | REQ-KER-006 | 能驱动真实 DSH 完成一次工具调用 | done |
| 1.1 | 安装 DSH 0.2.2-rc.1，写 DSH 接触面清单 | REQ-KER-001 | 清单覆盖五接口与插件 | done |
| 1.2 ∥ | 实验 V1：上下文令牌穿过 DSH | REQ-KER-002 | 同进程两用户各以自身身份到达桩 PEP；结论写入 ADR-0010 | done |
| 1.3 ∥ | 实验 V2：双模型分工与子 agent 令牌继承 | REQ-KER-003 | 结论 + ADR | done |
| 1.4 ∥ | 实验 V3：外部应答提问与权限请求 | REQ-KER-004 | 结论写入 ADR-0011 | done |
| 1.5 ∥ | 实验 V4：cwd 与 AGENTS.md 隔离、不安全能力关闭且不可重开（草稿热加载未验证：ACP profile 的 patch 仅启动时生效，推迟到 6.2） | REQ-KER-005, REQ-KER-009, REQ-SES-005 | 每项有脚本与结论 | done |
| 1.6 ∥ | 实验 V5：单实例并发基线 | NFR-PERF-004 | 基线写入 NFR | done |
| 1.7 | kernel-port 定稿；按 1.2–1.5 结论定稿 ADR-0010~0014 | REQ-KER-001 | 审查通过；五个 ADR 为 accepted | done |
| 1.8 | kernel-contract：契约套件、假内核 | REQ-KER-006 | 假内核全绿 | done |
| 1.9 | kernel-dsh（方言、profile 编译、ACP 驱动）、runtime-launcher、runtime-host、运行时镜像 | REQ-KER-002/005/008 | 真实 DSH 契约全绿 | done |
| 1.10 ◆ | `kernel:check` / `kernel:watch`、对 0.2.2-rc.2 的真实升级演练（实际为 L1）、Renovate、升级手册 | REQ-KER-006/007/008, REQ-SES-008, NFR-UPG-001/002/003 | 业务代码零改动；tag `v0.1.0-kernel` | done |

## 阶段 2 · 平台骨架

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 2.1 | 数据库基础：迁移、`tenant_id` + RLS、tbls 数据字典并接入 docs-gate | REQ-TEN-001 | 跨租户读取被数据库拒绝 | done |
| 2.2 | 租户 / 空间 / 成员 / 角色、IdentityProvider + 本地账号、登录与空间切换；首个 OpenAPI 与 Spectral 接入 docs-gate | REQ-TEN-001/002/003 | RBAC 单测覆盖全部角色 | done |
| 2.3 | crypto 包、会话凭据签发 / 校验 / 吊销 / 轮换、服务令牌 | NFR-SEC-002 | 伪造、吊销、他实例、停用成员的凭据与伪造 / 过期服务令牌全拒 | done |
| 2.4 | 运行时池（经 runtime-host）：路由、负载、健康、重启、扩容、排空 | REQ-SES-001/002/008, NFR-AVL-002 | 崩溃自愈；会话固定 | done（原地恢复见 2.12） |
| 2.5 | 会话代理：归属、工作目录、AGENTS.md 渲染、会话操作 | REQ-SES-003/004/005/007 | 只能操作本人会话 | done |
| 2.6 | 标准化事件流：持久化、SSE、AsyncAPI | REQ-SES-006 | 断线续传不丢不重 | done |
| 2.7 | 审批与待办（`ask_user`）、处理结果作为新消息投递回会话（ADR-0013）、超时 | REQ-APR-001/002/003, REQ-KER-004 | 应答后会话继续 | done |
| 2.8 | 哈希链审计；把 2.2 中暂写结构化日志的角色变更与停用 / 启用、2.5 的实例重启与指令修改、2.7 的审批记录改为写审计 | REQ-AUD-001, NFR-SEC-005, REQ-TEN-002 | 篡改可被定位；角色变更进入审计，且审计写入与业务变更在同一事务（写失败则变更回滚） | done |
| 2.9 ∥ | 工作台 v0（待办标明“由 agent 提出”，问题命中敏感规则时提示用户勿填个人信息——规格 004 安全审查 I1） | REQ-CH-001 | REQ-CH-001 验收标准逐条有组件测试或 e2e | done |
| 2.10 ∥ | 管理控制台 v0 | REQ-CH-002, REQ-TEN-004, REQ-AUD-002, REQ-MOD-002 | 各验收标准逐条有组件测试或 e2e | done |
| 2.12 | 实例崩溃后原地恢复会话：runtime-host 同一实例原地重启（复用实例目录）、ACP 恢复会话、会话凭据轮换 | REQ-SES-002, NFR-AVL-002 | 故障注入下可恢复会话恢复率 ≥ 95% | done |
| 2.11 ◆ | 端到端：登录 → 建会话 → 对话 → 审批 → 时间线 → 审计 | REQ-CH-001 | Playwright 通过；tag `v0.2.0-skeleton` | done |

## 阶段 3 · 数据平面最小闭环

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 3.1 | 工具总线 + PEP（规则 PDP）、mcp-kit；接管 `guling` 挂载（`ask_user` 以服务令牌转调 server 的 ApprovalService），移除 server 临时 `/mcp` 端点并处理 R13；工作台时间线展示 PEP 判定、处理 write 类待办（子 agent 展示移至 4.10） | REQ-DP-001/002/003/008, REQ-TEN-006, REQ-APR-001/002/003, NFR-SEC-003, NFR-PERF-002 | 每种判定有测试；审计失败即拒 | done |
| 3.2 ∥ | 合成临床数据连接器 | — | 注册到总线 | done |
| 3.3 ∥ | 实体句柄服务 | REQ-DP-004 | 映射加密、只在域内解析 | done |
| 3.4 ∥ | 模型网关 + 规则版 EgressGuard、计量、全域内模式 | REQ-MOD-001/002/003, REQ-EGR-001/002/004 | 含真实标识的云端请求被拒 | done |
| 3.5 ∥ | 输入防护规则版（工具结果与连接器工具元数据：标题、描述、参数结构；红队夹具含存储型注入面——合成连接器草稿字段回流到他人会话） | REQ-DP-005, NFR-SEC-004 | 样本拦截并审计 | done |
| 3.6 ◆ | 隔离与红队套件（app 网络改 internal、开发端口经 dev-ports；edge / dev-ports 出站为 R21 剩余） | NFR-SEC-001/002, NFR-PRIV-001/002, REQ-EGR-001 | 全部通过；tag `v0.3.0-mvp` | done |

## 阶段 4 · 生产安全与试点就绪

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 4.1 ∥ | Keycloak SSO（profile `sso`）、IdP 适配器、登录审计；认证改在请求体解析之前（`onRequest`）——未认证的畸形请求当前得 400 而非 401（3.6 安全审查 L4） | REQ-TEN-003 | SSO 登录全流程 | done |
| 4.2 | 用途、数据级别、范围、临时授权、紧急访问；PDP 策略数据化（版本化的用途 × 级别 × 类别矩阵，ADR-0022；OPA 暂不引入） | REQ-TEN-005/006/007, REQ-DP-002 | 用途 × 级别矩阵全覆盖 | done |
| 4.3a ∥ | OpenBao 生产形态（按服务认证与策略、平台密钥迁入 KV、快照与恢复演练）、实例模型凭据改 Ed25519 非对称签名（`MODEL_TOKEN_KEY` 退役）、审计检查点经 Transit 签名、服务专用数据库角色（轮换的固定角色，缩小 R18）、SeaweedFS gRPC mTLS 与 JWT（规格 019，ADR-0024；拆分见 `step-4.3-split.md`，偏离：固定角色轮换代替动态凭据、网关可读全部租户模型密钥） | REQ-OPS-004, REQ-MOD-001/002, NFR-SEC-001/002/003/005 | 不再挂载业务密钥文件；策略与列级授权矩阵隔离测试通过；封存与恢复演练通过 | done |
| 4.3b ∥ | 列级信封加密（R12 全部列）、DEK 生命周期、回填加固、句柄映射重加密、`guling-sessev-v2` 与检查点 `v: 2`（规格 020，ADR-0025；生产 4.5 之前的硬前置） | REQ-OPS-004 | R12 全部列以密文存储、回填与校验通过（见拆分说明） | done |
| 4.3c | 国密模式 `GULING_CRYPTO=sm`：SM2 / SM3 / SM4 套件、国标向量、单向切换与过渡、审计链 SM3、句柄方案 2（规格 021，ADR-0026） | REQ-OPS-004, NFR-CMP-001 | 国密模式全套测试通过 | hold |
| 4.4 ∥ | 本地模型监督与注入防护、增量检查与缓存；准标识关联风险（R19 (b)）；NFR-PERF-003 20 并发会话基准（含规则部分）；出域规则对抗输入的耗时（3.6 安全复审 C3：128 KiB 对抗输入约 84 ms、4 MiB 约 3.1 s 同步阻塞——按组预计算长度、限制每条链的窗口工作量、超阈值移入 worker，加 4 MiB 对抗耗时测试）；模型网关后端按名称配置（域内 OpenAI 兼容推理与云端 OpenAI 兼容后端并存） | REQ-EGR-003, REQ-DP-005, NFR-SEC-004, NFR-PERF-003 | 达到 NFR-PERF-003 | hold |
| 4.5 ∥ | WORM 归档、根哈希签名（含 `session_events` 每日摘要，消除 R14 的主要部分）、取证包、会话保留期 | REQ-AUD-003, REQ-SES-009 | 取证包可独立校验 | done |
| 4.6 | Helm chart、NetworkPolicy、k3s；关闭 edge / dev-ports 出站（Linux ingress 网络关闭 masquerade 并实测、Kubernetes NetworkPolicy 只放行入站，R21）；单机生产 compose 覆盖文件（不含 dev-ports）；古灵会话 Cookie 与 OIDC 状态 Cookie 改用 `__Host-` 前缀（防兄弟主机写入，4.1 安全审查 L4）；生产 Keycloak（TLS、持久数据库）；生产 OpenBao 引导 `pnpm secrets:bootstrap`（经 OpenBao 容器内执行、`sys/tools/random` 在 OpenBao 内生成平台密钥、AppRole `secret_id` 有效期与使用次数，4.3a 推迟项）；CI 运行隔离套件与冒烟（隔离套件用独立数据库，不与运行中的本地栈共用）；范围与推迟项台账见规格 025 | REQ-OPS-002, REQ-EGR-001, NFR-SEC-001 | 模板 + schema 校验；网络测试；在无干扰环境复测 `pnpm bench:pep` 默认与 `BENCH_SCENARIO=handles`、`break-glass` 三个场景（NFR-PERF-002；注意 3.6 起宿主到数据库多一跳 dev-ports 转发） | hold |
| 4.7 ∥ | 可观测（profile `obs`）、成本报表；按空间 / 成员计量（先做内核侧实验：模型请求能否带会话信息） | REQ-OPS-005, REQ-MOD-003 | REQ-OPS-005 验收标准逐条验证 | hold |
| 4.8 | 数据湖 MCP（L0–L3 视图；规格 027，ADR-0032：分级只读角色、参数化模板、统计披露控制与总线复核；非合成数据源只开放字典与统计；执行者与披露列见 4.10 / 4.11） | REQ-DP-007 | 判定正确 | hold |
| 4.10 ∥ | 执行者会话（ADR-0012）：令牌由父会话派生、L3 只对域内执行者开放、时间线展示子 agent（规格 010 推迟项）；若 4.8 已合入，补规格 027 T012（`lake` 声明 `domain: in-domain`、执行者 × `lake_*` 期望表） | REQ-KER-003, REQ-DP-002 | 执行者会话隔离测试；L3 只在域内模型可见 | hold |
| 4.11 ∥ | 句柄解析显示：域内用户按数据权限在工作台与写操作待办中看到句柄对应的真实值（解析经数据平面、全程审计、不进入内核与模型），消除 R19 的盲批问题；若 4.8 已合入，补规格 027 T011（`lake:` 句柄的披露断言） | REQ-DP-004 | 写操作待办显示患者真实标识；无权限者只见句柄；解析写审计 | hold |
| 4.12 ∥ | 服务间与数据库传输加密（规格 028，ADR-0033；规格 025 推迟项，R17）：域内每条连接为 TLS 1.3、没有明文；两端都能出示客户端证书的连接为 mTLS（server ↔ data-plane、data-plane → 连接器、data-plane → 网关复核接口、server → runtime-host，取代运行时主机共享密钥），按 DNS 身份授权（名称以 hosts 固定解析，证书不含 IP SAN）；一端不能出示的连接（DSH 发起的连接、OpenBao、Keycloak、obs 内部、SeaweedFS 不支持客户端证书时的 S3）为服务端认证的 TLS 1.3 加已有的应用层认证；平台数据库只对服务角色要求客户端证书（CN = 角色名，恢复 Kubernetes 中按角色的绑定，R41），全部数据库连接使用 SCRAM，客户端支持时使用通道绑定；B / C 类证书可吊销（CRL）；重新评估 OpenBao 的 TLS 客户端证书认证（ADR-0024，结论仍不采用）；多节点须 WireGuard CNI 加密（`wireguard-native`，不允许未认证的 VXLAN）。**任何使用真实数据的试点的硬前置** | NFR-SEC-007, REQ-OPS-004, REQ-OPS-002 | 抓包测试通过（`pnpm tls:capture`，compose 与 k3s）：清单中每条连接都观察到 TLS 1.3 流，捕获中明文协议报文与哨兵值为 0，监听扫描与清单一致；无效客户端证书（缺失、他 CA、身份或 CN 不符、过期、已吊销）的连接 100% 被拒（NFR-SEC-007） | hold |
| 4.9 ◆ | 安全验收：红队全量、ZAP 基线、k6、恢复演练；试点 Linux 主机复测 R21 出站封闭（规格 025）；生产推理硬件选型（规格 022）；4.6 未取得静默窗口时的 `bench:pep` 复测 | NFR-SEC-006, NFR-PERF-* | tag `v0.4.0-pilot-ready`；使用真实数据的试点另须 4.12 已完成（NFR-SEC-007） | hold |

## 阶段 5 · 知识、记忆、执行、产物

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 5.1 ∥ | 文档解析服务（profile `kb`；规格 030 草稿，ADR-0035：docling + RapidOCR 的离线沙箱容器、加密存储、带出处的解析结果、合成基准集；2026-11-15 注记） | REQ-KB-001 | 基准集达标 | hold |
| 5.2 | 知识库（规格 030 的约束，2026-11-15 注记：派生明文——`tsvector` 全文索引与向量——必须加密、盲索引或另行控制，R56；L3 文档只在域内——片段只由 data-plane 提供、L3 片段以 `⟦L3⟧` 包裹、路由可能出域的会话在检索阶段收不到 L3 片段，须有负例测试，规格 030 AC22） | REQ-KB-002/003, REQ-MOD-004 | 结果可追溯出处 | hold |
| 5.3 ∥ | 记忆服务（含删除权：记忆与实体句柄映射的删除、租户下线时清理映射表，R19） | REQ-MEM-001/002/003, NFR-PRIV-003 | 删除后不可检索 | hold |
| 5.4 ∥ | 产物中心 | REQ-ART-001 | 交付物事件入库、审核、按发布范围可见有测试 | hold |
| 5.5 ∥ | 代码执行服务（profile `sandbox`；规格 034，ADR-0039：执行服务以 gVisor 为每次执行启动全新的无网络沙箱（每沙箱 cgroup）、外层定制 seccomp 与生产用户命名空间、按租户固定并由外部监督核对、会话工作区加密存储、沙箱级别上限 L2；2026-11-15 注记） | REQ-SBX-001 | 沙箱互不可见、断网 | hold |

## 阶段 6 · Agent 工厂与评测

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 6.1 | 评测体系与反馈 | REQ-EVL-001/002 | 可出评测报告 | hold |
| 6.2 | Agent 工厂与草稿试跑；工作台新建会话列出空间 preset | REQ-FAC-001/002, REQ-KER-009 | 草稿对他人不可见 | done |
| 6.3 | 闸门 → 评审 → 灰度 → 发布 → 回滚 | REQ-FAC-003 | 全流程走通 | hold |
| 6.4 | 连接器插件的开发、草稿试跑与发布；试跑实例 | REQ-FAC-004, REQ-DP-003, REQ-DP-008 | 崩溃不影响空间实例 | done |
| 6.5 | 评测接入升级流水线 | REQ-EVL-003 | 报告含评测对比 | hold |

## 阶段 9 · 多用户 DSH：个人实例、插件市场与数据插件（当前焦点，2026-11-17）

按产品功能切片推进，每一片都能在工作台上看到效果；开发阶段只用 docker compose。ADR-0044–0047 在对应闸门通过后接受。

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 9.0 | 实验闸门 PX-E1–PX-E15（compose 上；含合成数据的 DSH 数据插件样例）：gVisor 中长驻 DSH、中继与标注、红队用例、profile 准备与 `DSH_HOME` 外 profile、兼容性样例集、包源视图、数据网关 | REQ-SES-010, REQ-KER-011, NFR-SEC-008, NFR-PERF-006 | 每个闸门有脚本与结论；ADR-0044–0047 据此接受或修订 | done |
| 9.1 | 个人实例：每（租户、成员、空间、用途）一个 gVisor 沙箱中的 DSH，中继与标注、按新键路由、执行者池、只限域内标志、闲置回收与上限 | REQ-SES-010, REQ-EGR-005, NFR-SEC-008, NFR-PERF-006 | 成员会话在个人实例中完成对话；NFR-SEC-008 红队用例全部被拒 | todo |
| 9.2 | 个人实例能力与 profile 准备：本地工具、skill、子 agent；DSH 权限请求转交成员；在准备沙箱中安装插件，`DSH_HOME` 重建 | REQ-KER-010, REQ-KER-011, REQ-APR-005, REQ-PLG-001, REQ-PLG-007 | 兼容性样例集在个人实例中的结果与单机 DSH 一致 | todo |
| 9.3 ∥ | 插件市场与供应链：归档入库（静态分类、敏感数据扫描）、内部包源视图、平台 / 租户市场、审核、安装范围、安全撤回 | REQ-PLG-002, REQ-PLG-003, REQ-PLG-004, REQ-PLG-006, NFR-SEC-010 | 从市场安装的插件在成员会话中可用；撤回后不残留 | todo |
| 9.4 ∥ | DSH 式工作台：插件侧栏（已安装 / 发现）、插件详情、安装、skill 菜单、权限请求卡片 | REQ-CH-008 | REQ-CH-008 验收清单逐条 e2e | todo |
| 9.5 | 对话内创作与发布：创作实例（非生产个人宿主）、作者包源视图、试跑、提交到市场 | REQ-PLG-005 | 在对话中做出插件并发布到租户市场，另一成员可安装使用 | todo |
| 9.6 ∥ | 数据插件与数据网关：数据源允许清单、数据插件运行器、回合门控、按调用审计；合成数据插件样例 | REQ-DP-009, REQ-DP-010, NFR-SEC-009 | 合成数据插件经数据网关返回结果并审计；回合外调用被拒 | todo |
| 9.7 ◆ | 管理控制台：市场审核、安装管理、数据插件与数据源、用户与权限；端到端演示 | REQ-CH-009 | REQ-CH-009 验收标准逐条 e2e；tag `v0.9.0-multiuser-dsh` | todo |

## 阶段 7 · 接入渠道与规模化

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 7.1 | 自动扩缩、合用实例、配额与限流；按模型分实例（REQ-KER-003 的退化形态：内核不能按会话选模型、且空间路由含可能出域模型时，为执行者另起域内实例；规格 024 推迟）；多副本 data-plane 的执行者会话粘滞（规格 024 台账纪元）；每实例一个 Pod（R11、R16、ADR-0014 工作目录可读；按实例的网络身份校验，规格 004；规格 025 推迟项）；多副本（server 待办推送扇出、句柄显示预算、监督缓存与别名密钥，规格 017 / 022 / 023）与 valkey 扇出；按租户的网关实例（R38）；connector-lake 多副本（按小时预算，规格 027） | REQ-SES-001, REQ-KER-003, NFR-SEC-001 | 配额生效 | hold |
| 7.2 ∥ | 内嵌 SDK | REQ-CH-003 | 伪造上下文被拒 | hold |
| 7.3 ∥ | 开放 API 与 SDK | REQ-CH-004 | SDK 由 OpenAPI 生成 | hold |
| 7.4 ∥ | IM 适配 | REQ-CH-005 | 模拟服务端验签通过 | hold |
| 7.5 ∥ | 移动端 H5 | REQ-CH-006 | REQ-CH-006 验收标准 e2e（移动视口）通过 | hold |
| 7.6 ∥ | 定时与事件触发 | REQ-CH-007 | 所有者失权自动停用 | hold |
| 7.7 | 受控写回；真实业务系统与数据湖连接器接入（规格 027 推迟项：连接器账号、PostgreSQL 协议之外的数据湖引擎、真实 `own` 责任关系、空间 → 病区的数据集绑定、按调用的短期数据库凭据）；连接器的指标与日志由 data-plane 经 mTLS 连接拉取后代为导出（规格 026 / 028 推迟项） | REQ-DP-006, REQ-APR-004 | 回滚演练通过 | hold |

## 阶段 8 · 产品化

| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 8.1 | 离线安装包 | REQ-OPS-003 | 无外网安装成功 | hold |
| 8.2 | 信创适配矩阵；国密 TLS / TLCP（规格 021、025 推迟项） | REQ-OPS-007, NFR-OPS-002 | 每项有验证记录 | hold |
| 8.3 | 高可用与灾备演练（含 OpenBao、PostgreSQL 主从与时间点恢复、Keycloak 高可用，规格 025 推迟项） | REQ-OPS-006, NFR-AVL-001/003 | 达到 RPO / RTO | hold |
| 8.4 | 合规材料；统计披露控制阈值与类别下限的合规确认、差分隐私噪声评估（规格 027 推迟项，R49） | NFR-CMP-* | 待法务复核 | hold |
| 8.5 | 运维手册、应急预案、升级手册定稿；复议以签发身份续期 90 天的 B / C 类证书以减少运维令牌仪式，并复查 edge 与 runtime-host 证书的自动续期身份 `guling-cert-auto`（宿主 root 可借它签出这两张证书，规格 028） | — | 按手册可独立部署、升级、回滚 | hold |
