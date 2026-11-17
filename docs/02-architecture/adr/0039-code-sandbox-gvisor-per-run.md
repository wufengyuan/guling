---
status: accepted
date: 2026-11-15
related: [REQ-SBX-001, REQ-DP-002, REQ-OPS-002, REQ-OPS-004, NFR-PRIV-002, NFR-SEC-001, NFR-SEC-007, ADR-0006, ADR-0009, ADR-0014, ADR-0018, ADR-0023, ADR-0025, ADR-0027, ADR-0030, ADR-0033, ADR-0035, ADR-0037]
amends: [ADR-0006, ADR-0009, ADR-0018, ADR-0023, ADR-0025, ADR-0027, ADR-0030, ADR-0033, ADR-0035, ADR-0037]
---

# ADR-0039 代码执行：执行服务在自身容器内直接以 gVisor 为每次执行启动全新的无网络沙箱（每沙箱 cgroup），外层容器以定制 seccomp 与（生产）用户命名空间加固、按租户固定并由外部监督进程核对；由 server 编排、经工具总线内置工具提供；会话工作区文件以租户 DEK 加密存平台库；沙箱数据级别上限 L2

## 背景

步骤 5.5（REQ-SBX-001）要提供代码执行：`code_run`、`file_upload`、`file_download` 以 MCP 提供，沙箱互相不可见、断网，文件持久化并按空间配额。完成标准是"沙箱互不可见、断网"。

约束：

- 空间实例不得开启 DSH 的本地 bash / 文件 / `run_code`（CLAUDE.md 硬规则、ADR-0014）；代码执行必须是平台自己的服务，只经工具总线到达。
- 必须在开发机（macOS Docker Desktop，arm64）与生产 k3s 上以同一镜像运行；客户环境常没有嵌套虚拟化（R8）。
- 下载总量 ≤ 5 GB；不新增 npm 依赖。
- 数据不出域；失败即拒绝；L3 只对域内执行者开放且只以台账与封装交回（ADR-0029）。

## 决策驱动因素

- 不可信的任意代码（模型在提示注入下写出的代码、用户上传的文件）必须与宿主内核、其他租户 / 会话、平台秘密与网络隔离。
- 被核对者不能自证清白：清场与自检须由副本之外判定。
- 本机与生产同一镜像、不依赖宿主安装运行时、不需要 Docker 套接字或创建 Pod 的权限。
- 最少新增组件与特权；与规格 030 的无出口沙箱模式一致。

## 考虑过的方案

1. **gVisor，执行服务在自身容器内直接 `runsc run`，每次执行一个沙箱**：用户态内核挡住宿主系统调用面；不需要 KVM；本机实测可行（Docker Desktop 27.4.0 arm64，`release-20261102.0`，普通容器加 6 项能力，默认 seccomp / AppArmor，`no-new-privileges`，只读根；沙箱只有回环接口；冷启动约 90 ms）。缺点：外层容器须以 root 运行并带 `SYS_ADMIN` 等能力（须以定制 seccomp 与用户命名空间加固）；Kubernetes 中所在命名空间须为 Pod Security `privileged` 级。
2. **Docker `runtime: runsc`，每次执行一个容器**：要在 Docker Desktop 虚拟机中安装运行时（不受支持），创建容器需要 Docker 套接字（等同宿主 root）。
3. **Kubernetes `RuntimeClass: gvisor`，每次执行一个 Pod**：本机不可用；需要节点安装与创建 Pod 的服务账号权限；启动数秒。
4. **Firecracker / Kata**：需要 KVM，本机与多数客户环境不可用。
5. **nsjail / bubblewrap + seccomp，或普通容器**：不可信代码直接面对宿主内核。
6. **WebAssembly（Pyodide）**：包生态与行为与 CPython 不一致，仍需进程级隔离保护持有 TLS 私钥的服务。
7. **（更简单）规格 030 的模式：常驻容器内每次执行一个子进程 + 自行清场**：不同租户的任意代码共用一个内核视图，互不可见只靠被核对者自己的清场。

## 决策

选择方案 1，并加以下约束。

- **执行服务** `apps/sandbox-service`（Node 24，只用内置模块）：每个副本同一时刻只运行一个执行；每次执行生成 OCI 规格并以固定参数（`--network=none`、`--directfs=false`、`--overlay2=none`、`--platform=systrap` 等，命令行由测试锁定，`execFile` 调用）启动全新沙箱：只读的 Python 根文件系统、uid 65534、空能力集、`noNewPrivileges`、**每沙箱 cgroup**（内存、任务、CPU；做不到即不交付）、`/workspace` 与 `/tmp` 为 `nosuid,nodev,noexec`、不挂载任何秘密；结束即销毁；销毁后才读回工作区文件（只接受普通文件）。
- **外层容器加固**：定制 seccomp 允许清单（显式拒绝 `bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_*`、模块、`kexec`、新挂载 API、跨进程内存访问与跟踪他进程）；最小能力集；只读根；**生产必须启用用户命名空间**（Docker `userns-remap` / Kubernetes `hostUsers: false`），做不到即拒绝在生产启用，只有本机开发形态（合成数据）不启用；Docker Engine ≥ 26.0 或 25.0.5。
- **按租户固定与外部核对**：副本只服务一个租户，换租户整体重启；每个副本配一个监督进程（非 root、无任何能力与写权限、只观察：compose 中首选与副本分处不同的 PID 与网络命名空间，经副本专属 cgroup slice（实例标识为 cgroup inode）与只读卷观察；Kubernetes 中一律为同 Pod 边车且不使用 `hostPath`，边车形态以 `set*id` 参数只允许 `{0, 65534}` 与监督进程不可转储为必需；重启由副本退出 + 运行时重启策略完成），每次执行后由 server 经监督进程核对无残留进程与文件、用户命名空间与 seccomp 状态；启动自检的探针结果由 server 判定；副本响应由 server 当作不可信输入重新校验；重启只在外部观察到的实例标识改变时生效，否则副本移出池。
- **网络**：沙箱无网络接口（只有回环）；每个副本一个零出口内部网络（compose）/ NetworkPolicy 入站只放行 server、出站全拒、副本互不可达（Kubernetes）。沙箱不能访问工具总线与软件源。
- **编排**：server 编排（与规格 030 相同），经 mTLS 调用副本与监督进程（规格 028 第 34、35 行）；data-plane 只做 PEP 并以 `viaServer` 转调（带幂等键 `requestId`；`runId` 由 server 生成），不新增数据库授权（R18）。
- **工具**：`code_run`、`file_upload`、`file_download` 为工具总线内置工具，例外于"内置 → allow"：执行者拒绝、部署与空间开关、角色白名单；结果不登记句柄披露。
- **状态**：每会话一个工作区（文件），每次执行一个全新解释器；工作区文件名与内容以租户 `columns` DEK 加密存平台库（ADR-0035 的形态，不用对象存储）；会话结束、闲置到期、删除权与租户下线时删除。代码与输出只作为工具调用的参数与结果存于会话事件（已加密）；审计只记长度与租户 HMAC。
- **级别**：沙箱上限 min(L2, 会话用途 `maxLevel`)；进入沙箱的内容含 L3 标记或标识规则命中即拒绝；用户上传另经本地监督复核（`purpose: sandbox-file`，不可用即拒绝）；回到模型的输出中和标记、规则命中即扣留，再走普通工具结果的注入防护与复核。执行者会话不能使用代码工具，L3 不进沙箱。
- **下载**：只允许 `txt`、`md`、`py`、`json`、`csv` / `tsv`、`xlsx`、`png`，扩展名与内容须同时符合；CSV / XLSX 在一次专用沙箱执行中以固定脚本中和公式、外部链接、DDE 与宏，server 不在进程内解析 XLSX。
- **镜像**：`runsc` 经 gVisor 的签名 apt 仓库安装（签名密钥指纹锁定在仓库中，包版本与 `.deb` SHA-512 锁定）；Node 与 Python 基础镜像按摘要锁定；Python 包为固定清单（精确版本 + 哈希、只装轮子、发布满 3 天），根文件系统中没有 `pip`、编译器与 setuid 文件。
- **部署**：compose profile `sandbox`（两个副本与各自的监督容器）；chart `sandbox.enabled`，独立命名空间 `guling-sandbox`（`enforce: privileged`，`audit` / `warn: restricted`，只含 `sandbox-service`），每副本一个 Deployment（副本容器 + 监督边车）。

## 后果

- 正面：
  - 每次执行一个独立的用户态内核与 cgroup，"互不可见"不依赖清场的完备性；跨租户另有副本固定与重启；
  - 清场由副本之外核对，副本被攻破后不能伪造"干净"；
  - 断网由两层独立机制保证（沙箱无接口、副本零出口），可以用真实探测验证；
  - 本机 Docker Desktop 与 k3s 同一镜像，不需要在宿主或节点安装运行时，不需要 Docker 套接字或创建 Pod 的权限；
  - 平台秘密、数据库与内部服务都不在沙箱可达范围；data-plane 的权限不变。
- 负面 / 代价：
  - 副本容器为 root 且带 `SYS_ADMIN` 等能力：即使有 seccomp 与（生产）用户命名空间，gVisor 被突破后再逃逸的门槛仍低于普通受限容器；本机开发形态没有用户命名空间（R68）；
  - 单机生产的 `userns-remap` 是守护进程级设置，影响同一守护进程上的全部容器（R73）；
  - Kubernetes 中需要一个 `privileged` 级命名空间（R70）；
  - 换租户需要重启副本（秒级延迟）；每个副本多一个监督容器；
  - 解释器状态不跨执行保留，模型须把中间结果写入文件；
  - gVisor 不支持的少数系统调用会使个别 Python 扩展失败；
  - gVisor 不防微架构侧信道（R71）；
  - 需要持续跟进 gVisor 安全发布、重跑对抗套件并复核 seccomp 允许清单。

## 对既有 ADR 的补充（本 ADR 接受时写入）

- **ADR-0006**：独立进程增加 `sandbox-service`（副本与监督进程两个入口；理由：需要特权创建隔离环境，执行不可信代码，核对者须独立于被核对者）。
- **ADR-0009**：compose 增加 profile `sandbox` 与每副本、每监督进程各一个内部网络（`sandbox1` 172.30.90.0/24、`sandbox2` 172.30.91.0/24、`sandbox1-sup` 172.30.92.0/24、`sandbox2-sup` 172.30.93.0/24，各自的副本或监督进程为唯一监听者，server 只出站）；启用该 profile 要求 Docker Engine ≥ 26.0 或 25.0.5，生产形态要求 `userns-remap`。
- **ADR-0018**：内置工具增加 `code_run`、`file_upload`、`file_download`（`viaServer`，带 `requestId`，执行者拒绝，开关与白名单，结果不登记句柄披露）；连接器名保留 `code`、`file`。
- **ADR-0023**：`purge_session` 增加删除该会话的 `sandbox_workspaces`、`sandbox_files`、`sandbox_runs` 行，`session.purged` 增加 `sandboxDeleted` 计数。
- **ADR-0025**：加密列清单增加 `sandbox_files.path_enc`、`sandbox_files.content_enc`（`columns` 系列，server），行键种类 `<文件 id>:name` 与 `<文件 id>:content`；租户 HMAC（`TenantKeyring.hmac`）的用途增加沙箱审计的 `codeMac` / `textMac`。
- **ADR-0027**：`/internal/review` 的 server 请求体形态 `purpose` 增加 `sandbox-file`（不读写缓存、30 s、低优先级类）。
- **ADR-0030**：chart 增加命名空间 `guling-sandbox`（Pod Security `privileged` 级的唯一例外，只含 `sandbox-service`；`hostUsers: false` 在生产必填；Localhost seccomp 配置随安装分发并核对指纹），每副本一个 Deployment、监督进程为同 Pod 边车（命名空间中不渲染 `hostPath`，`chart:check` 禁止宽于单个 Pod cgroup 目录的挂载），每副本 Pod 一个固定 ClusterIP，NetworkPolicy 入站只放行 server、出站全拒、副本互不可达。
- **ADR-0033**：连接清单第 34 行 server → sandbox-service 副本、第 35 行 server → sandbox-service 监督进程（均为 mTLS）。
- **ADR-0035**：server 的复核令牌 `typ: doc-review` 的用途范围扩大到沙箱上传文件的复核（`purpose: sandbox-file`）；令牌只在 `/internal/review` 上有效等规则不变。工作区文件沿用"租户 DEK 加密存平台库"的形态。
- **ADR-0037**：`member_erase` 删除该成员全部会话的沙箱工作区与执行元数据；`handle_erase` 删除 `handles` 含该句柄的工作区；下线登记表增加三张沙箱表（`delete`）。

## 验证方式

- `pnpm sandbox:redteam`（RT-SBX-01–18：外网、DNS、云元数据、内部地址、入站、跨执行残留、并发与租户固定、工作区范围、回传文件与伪造响应、权限、内核、资源炸弹、秘密、副本容器零出口与全端口扫描、级别与披露、注入、外层加固与监督进程隔离、下载中和与类型允许清单），在本机 compose（开发形态）、Linux 主机生产形态 compose 与 k3s 上各一遍；
- `apps/sandbox-service/test/{oci,runsc-args,seccomp-profile,image,supervisor}.test.ts` 锁定 OCI 规格、命令行、seccomp 配置、根文件系统与监督判定；
- `apps/server/test/sandbox-pool.test.ts` 锁定租户固定、外部核对、生产条件与多租户条件；
- 规格 034 设计"验证方式"中的单元、隔离与端到端测试；`chart:check` 断言命名空间内容、`hostUsers` 与 NetworkPolicy。

## 修订记录

- 2026-11-15 提议（规格 034 草稿）。
- 2026-11-15 按规格 034 的安全审查（1 严重 1 高 4 中 4 低）与文档审查修订（协调者决定）：外层容器定制 seccomp 与生产强制用户命名空间；按租户固定与外部监督进程；每沙箱 cgroup 为必需；CSV / XLSX 下载中和；Docker 版本门槛与每副本网络；签名 apt 仓库；固定 `runsc` 参数、不可信响应再校验、租户 HMAC、不登记披露；`amends` 增加 ADR-0023 / 0025 / 0027 / 0035 / 0037 并写明补充内容。
- 2026-11-15 按规格 034 的安全复审（N1、N2、N3）修订：监督进程改为独立的 PID 与网络命名空间（k8s 独立 Pod），退路边车须 `set*id` 参数过滤与不可转储；重启以外部观察为准；下载类型允许清单。
- 2026-11-15 按规格 034 的安全复审（NEW-1、NEW-2）修订：Kubernetes 一律边车、不用 `hostPath`；监督进程只观察，重启由运行时完成；首选形态的实例标识为 cgroup inode。

## 修订（ADR-0045，2026-11-17，开发阶段接受）

- 按 [ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.2 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0045：`code_run` 只用于关闭了"本地工具"的空间与共享实例；个人实例中代码直接在实例的 gVisor 沙箱内执行（REQ-SBX-001 修订注记）。
