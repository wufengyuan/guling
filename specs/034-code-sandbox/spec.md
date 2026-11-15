---
status: approved (autonomous, 2026-11-15)
spec: 034-code-sandbox
requirements: [REQ-SBX-001, REQ-DP-002, REQ-DP-004, REQ-DP-005, REQ-TEN-005, REQ-AUD-001, REQ-OPS-002, REQ-OPS-004, REQ-OPS-005, NFR-SEC-001, NFR-SEC-003, NFR-SEC-004, NFR-SEC-007, NFR-PRIV-001, NFR-PRIV-002, NFR-PRIV-003, NFR-CMP-001]
roadmap-step: 5.5
---

# 代码执行服务（profile `sandbox`）：每次执行一个全新的 gVisor 沙箱、完全断网、按租户固定的副本、会话工作区加密存储、沙箱数据级别上限 L2

## 目标

- **REQ-SBX-001（5.5，按 PRD 2026-11-15 修订注记）**：`code_run`、`file_upload`、`file_download` 以古灵 MCP 工具（工具总线内置工具）提供；每次执行一个全新的沙箱、每会话一个工作区，沙箱之间互相不可见；完全断网；工作区文件加密存平台数据库；按空间配额。
- **完成标准"沙箱互不可见、断网"**：对抗套件 `pnpm sandbox:redteam`（AC14，RT-SBX-01–18）在 compose（本机 Docker Desktop）与 k3s 上全部通过；任何一次执行都无法看到其他租户、空间、会话或此前执行留下的进程、文件、IPC 与内存，也无法建立任何网络连接（外网、DNS、云元数据、内部服务、宿主）。
- **不碰内核**：DSH 的本地 bash / 文件 / `run_code` 工具保持关闭（ADR-0014，CLAUDE.md 硬规则）。代码执行是平台自己的服务，只经工具总线到达；kernel-port、`KernelCapabilities` 与 DSH 接触面不变。
- **隔离技术**：gVisor（`runsc`，systrap 平台），由执行服务 `sandbox-service` 在自身容器内直接以 OCI 运行时为**每次执行**启动全新沙箱，每个沙箱有自己的 cgroup（内存、任务数、CPU）。外层容器：定制 seccomp 允许清单、最小能力集、**生产必须启用用户命名空间**（副本中的 root 不是宿主 root；做不到即拒绝在生产启用，安全审查 C1）。同一镜像用于本机 compose 与生产 k3s（ADR-0039）。
- **按租户固定的副本**（安全审查 H1）：一个副本只服务一个租户，换租户前整体重启；清场与自检由副本之外的监督进程与 server 核对，不信任副本自己的报告。
- **数据级别**：沙箱只处理 ≤ L2 的数据，且不超过会话用途的上限（clinical / qc_audit L2、research L1）；代码只见句柄，不见真实标识；执行者会话不能使用代码工具（L3 不进沙箱）。
- **数据不出域、静态加密**：沙箱、镜像与软件包全部在域内，运行时不联网；工作区文件（文件名与内容）以租户 `columns` DEK 加密存平台数据库（ADR-0025 / ADR-0035 的同一形态）。

依据：ADR-0006（进程边界）、ADR-0009（compose 与网络分区）、ADR-0010（会话凭据）、ADR-0014（空间实例基线）、ADR-0016 / 0023（审计链与会话清理）、ADR-0018（工具总线）、ADR-0019 / 0028（句柄与披露）、ADR-0022（策略数据化）、ADR-0025 / 规格 020（列级信封加密）、ADR-0026 / 规格 021（`CryptoSuite`）、ADR-0027 / 规格 022（监督复核）、ADR-0029 / 规格 024（执行者与 L3）、ADR-0030 / 规格 025（部署与 chart）、ADR-0031 / 规格 026（遥测白名单）、ADR-0033 / 规格 028（传输加密）、ADR-0035 / 规格 030（无出口沙箱容器的模式）、ADR-0037 / 规格 032（删除权）、ADR-0038 / 规格 033（内置工具与检测视图）；本规格的架构决策 [ADR-0039](../../docs/02-architecture/adr/0039-code-sandbox-gvisor-per-run.md)（proposed）。

## 现状盘点

| 要求 | 已有 | 缺口 |
|---|---|---|
| 本地执行工具 | 空间实例的安全 patch 关闭本地 bash / 文件 / `run_code`，契约测试断言模型可见工具 ⊆ 白名单（ADR-0014） | 没有代码执行能力 |
| 沙箱服务 | arc42 5.2 预留 `apps/sandbox-service`（"需要特权创建隔离环境"）；arc42 6.7 的草图（每会话一个常驻沙箱、闲置休眠、只放通工具总线与内部软件源）；R8"沙箱默认 gVisor" | 没有服务、镜像、网络与运行时 |
| 无出口沙箱模式 | 规格 030：内部网络上唯一的监听者、零出站、每作业清场、按作业数换新、多租户生产须 gVisor 或每租户池 | 每作业是子进程而不是独立内核；清场由被核对者自己完成 |
| 内置工具 | `ask_user`、`artifact_submit` 经 `viaServer` 转调 server；`kb_search`、`memory_lookup`、`artifact_submit` 例外于"内置 → allow"、受角色白名单约束、执行者拒绝（规格 031 / 032 / 033） | 没有代码工具 |
| 检测视图 | `scanView`、`extractHandles`（无边界）、`scanRequest`、L3 标记及同形字符、`inspectText`（规格 033 / 013 / 030 / 014） | 未用于代码、文件与输出 |
| 上传文件的级别判定 | 规格 030：声明、空间下限、规则、本地监督复核取最高，复核不可用按最高 | 没有面向会话工作区的上传 |
| 加密与租户 HMAC | `doc_blobs`（大块密文）、行内密文（规格 030 / 032 / 033）；`TenantKeyring.hmac`（规格 020，Transit HMAC） | 没有工作区文件表 |
| gVisor 可行性 | — | **起草时实测**（2026-11-15，设计第 3 节）：Docker Desktop 27.4.0（arm64）上普通容器加 6 项能力即可运行 `runsc release-20261102.0`；沙箱只有回环接口，外网、DNS、云元数据与宿主均不可达；冷启动约 90 ms。用户命名空间、定制 seccomp、每沙箱 cgroup 尚未实测（T001） |

## 用户故事

- 作为临床医生，我在会话里让 agent 统计本病区近一周的检验异常比例并画趋势图；agent 先用连接器取数（只见句柄与 L2 字段），再写 Python 计算，回答里给出结果，我在会话侧栏"沙箱文件"中看到并下载 `trend.png`。
- 作为科研人员，我上传一份已去标识的 CSV（声明 L1），让 agent 做回归分析；上传时系统发现其中有身份证号格式的列，拒绝并说明"文件含疑似身份标识，科研会话只接收 L0–L1 数据"。
- 作为 agent（模型），我调用 `code_run` 时，同一会话之前写入的文件还在；但上一轮在内存中的变量不在——每次执行是全新的解释器。
- 作为空间负责人，我在控制台为本空间开启代码执行、设置空间存储配额与每日 CPU 时间，并在白名单中给"医生"角色开放三个工具；我能看到本空间每日的执行次数、CPU 时间与存储用量，看不到代码与输出。
- 作为临床医生，我下载 agent 生成的 `summary.csv` 并用表格软件打开，其中以 `=`、`+`、`-`、`@` 开头的单元格不会被当作公式执行。
- 作为安全负责人，我确认：沙箱里的代码连不出去（包括 DNS 与云元数据）、看不到其他会话和此前执行的任何东西、拿不到任何密钥；副本只服务一个租户，换租户就重启；生产中副本里的 root 映射为宿主上的非特权用户；fork 炸弹、内存炸弹、写满磁盘与无限输出最多让本次执行失败；同一成员反复触顶会告警；每次执行与文件操作都在审计链里；含 L3 标记或身份标识的代码与文件不进沙箱，含身份标识的输出不回到模型。
- 作为隐私负责人，我知道会话结束后工作区文件被删除；按实体擦除、成员删除与租户下线都覆盖工作区。
- 作为平台运维，我用 `COMPOSE_PROFILES=sandbox pnpm stack:up` 在本机 Docker Desktop 上启动代码执行（开发形态，不启用用户命名空间，只用合成数据）；生产安装前检查核对 Docker 版本与用户命名空间，不满足即拒绝启用。

## 验收标准

### 工具与权限

- **AC1 三个工具**（REQ-SBX-001；`docs/04-api/mcp/guling-tools.md`）：
  - `code_run { code, language?, timeoutSeconds? }`：在本会话的工作区中以 Python 运行一段代码（`language` 只接受 `python`，缺省即 `python`）；`code` 1–32,768 码点且 UTF-8 ≤ 48 KiB；`timeoutSeconds` 1 至空间上限（默认 30，空间上限默认 60，硬上限 120）。输出为文本：退出码、用时、截断后的标准输出与标准错误、文件变更清单、触顶说明（格式见设计第 6 节）。
  - `file_upload { path, content }`：模型把一段 UTF-8 文本写入工作区（≤ 40 KiB；同路径覆盖）。
  - `file_download { path, offset? }`：模型读取工作区中的一个文本文件（每次 ≤ 32 KiB，按码点 `offset` 分页）；二进制文件只返回类型与大小，提示用户在工作台下载。
  - 路径规则：相对路径，1–4 段，每段 `^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$`，合计 ≤ 255 字符、NFC；拒绝 `..`、绝对路径、以点开头的段与控制字符。
  - 错误一律 `isError: true`，文本为固定中文原因（设计第 6 节错误表），不泄露其他会话或文件的存在性。
- **AC2 PDP**（REQ-TEN-005、REQ-DP-002；修改 `decide()` 须经安全审查）：
  - 三个工具归入内置工具，与 `kb_search`、`memory_lookup`、`artifact_submit` 一样例外于"内置 → allow"：
    1. 执行者会话 → deny（"执行者会话不能使用该工具"）；
    2. 部署未启用（`SANDBOX_ENABLED` 不为 `1`，或启用条件不满足，AC21）或空间未开启（`SpaceConfig.sandbox.enabled` 不为 true）→ deny，`tools/list` 不列出；
    3. 平台禁止清单、有效角色白名单（`toolAllowlist` 写工具名）→ 不在则 deny、不列出；
    4. 否则 allow（三种用途都可用，级别上限按 AC8）。
  - 期望表写在与实现分开的期望文件中，逐格测试（用途 × 根会话 / 执行者 × 白名单 × 开关）。
- **AC3 编排与身份**（ADR-0018、ADR-0010）：
  - data-plane：会话凭据 → PDP → 先审计 `tool.called` → 以 `viaServer` 转调 server 内部接口（服务令牌 `typ: internal`），请求带 data-plane 生成的幂等键 `requestId`（uuid）；data-plane 不持有工作区内容，转调后不缓存。
  - server：复核会话属于该租户、`active`、实例一致、`parent_session_id is null`（再挡一次执行者）、成员在职且当前能进入会话空间；否则 403（工具文本"身份校验失败"）。同一会话中重复的 `requestId` 不再执行（409 `sandbox-duplicate-request`，工具文本"服务暂不可用"）。
  - **执行 id `runId` 由 server 生成**（随机 UUID v7），用于副本请求、审计、日志与 `sandbox_runs`；data-plane 与模型都看不到它。
  - 工作区只按凭据解析出的会话定位；请求中不存在可指定他会话、他工作区或文件 id 的字段。
  - 同一会话同一时刻至多一个执行（工作区行锁）；第二个请求立即返回"上一次代码仍在运行，请稍后再试"。

### 隔离

- **AC4 每次执行一个全新沙箱**（REQ-SBX-001"互相不可见"；ADR-0039）：
  - 每次 `code_run` 在 `sandbox-service` 中以 `runsc run` 启动一个新的 gVisor 沙箱（独立的 Sentry 用户态内核、PID / IPC / UTS / 挂载 / 网络命名空间、独立 cgroup），执行结束（成功、失败、超时、触顶）即 `runsc kill` + `runsc delete --force`；不复用沙箱、不保留解释器状态。
  - `runsc` 的全部参数固定（含 `--directfs=false`、`--overlay2=none`、`--network=none`、`--platform=systrap`），命令行由单测逐字锁定；副本以 `execFile` 调用（不经 shell），`runId` 须为 UUID。
  - 沙箱根文件系统为镜像内只读的 Python 根文件系统；可写位置只有 `/workspace`（本次执行的工作区副本）与 `/tmp`、`/dev/shm`（gVisor 内存 tmpfs，大小受限），均为 `nosuid,nodev,noexec`；不挂载任何宿主路径、Docker 套接字、服务账号令牌、TLS 文件或其他秘密。
  - 进程身份：uid / gid 65534，能力集为空，`noNewPrivileges`；环境变量只有固定白名单（设计第 4 节），不含任何秘密。
  - 每个副本同一时刻只运行一个沙箱；忙时返回 503，server 换另一副本或排队（AC11）。
- **AC5 断网**（REQ-SBX-001、NFR-PRIV-002）：
  - 沙箱以 `--network=none` 运行：只有回环接口，没有路由、没有 DNS 配置；沙箱不能到达工具总线、内部软件源或任何其他地址。
  - 副本容器本身零出口：compose 中**每个副本一个内部网络**（`sandbox1` 172.30.90.0/24、`sandbox2` 172.30.91.0/24，internal），副本与其监督容器是该网络上仅有的监听者，server 以固定地址只出站接入；两个副本之间没有网络路径。Kubernetes 中 NetworkPolicy 入站只放行 server 的 Pod 到服务与监督端口、出站全部拒绝（含 DNS），副本之间互不可达。
  - **Docker Engine ≥ 26.0（或 25.0.5）**：内部网络的内置 DNS 在更早版本上会向外转发查询；`pnpm stack:up` 与生产安装前检查核对引擎版本，不满足即拒绝启动 profile `sandbox`。
  - 两层都由 AC14 的对抗套件以真实的连接、DNS、元数据、全端口与入站尝试验证。
- **AC6 外层容器的加固**（安全审查 C1、M1；设计第 4 节）：
  - **定制 seccomp 允许清单**（`apps/sandbox-service/image/seccomp-runner.json`）：只允许 T001 实测 `runsc` 与副本 Node 进程所需的系统调用，显式拒绝 `bpf`、`perf_event_open`、`keyctl`、`add_key`、`request_key`、`userfaultfd`、`io_uring_setup` / `io_uring_enter` / `io_uring_register`、`init_module` / `finit_module` / `delete_module`、`kexec_load` / `kexec_file_load`、`open_by_handle_at`、`name_to_handle_at`、`process_vm_readv` / `process_vm_writev`、`pidfd_getfd`、`fsopen` / `fsconfig` / `fsmount` / `move_mount` / `open_tree`（新挂载 API）、`reboot`、`swapon` / `swapoff`、`acct`、`quotactl`、`lookup_dcookie`、`ptrace`（若 T001 证明 systrap 需要，只允许跟踪自身子进程所需的请求，且由 Yama `ptrace_scope ≥ 1` 保证不能跟踪非子进程）；`mount` 只允许 runsc 需要的标志组合（T001 列出）。
  - **用户命名空间**：生产必须启用——Docker `userns-remap`（单机生产 compose）或 Kubernetes `hostUsers: false`；副本中的 uid 0 映射为宿主上的非特权 uid，`SYS_ADMIN` 只作用于命名空间内的资源。监督进程读取副本进程的 `/proc/<pid>/uid_map` 核对，`NODE_ENV=production` 时任一副本未处于用户命名空间 → server 不启用代码执行（失败即拒绝）。T001 E10 在 x86_64 Linux（Docker）与 k3s 上验证 runsc 能在用户命名空间中运行；**做不到时生产 profile `sandbox` 一律拒绝启用**，只有本机开发环境不启用用户命名空间运行，并在部署文档中写明（只用合成数据）。
  - **每沙箱 cgroup**：每个沙箱有自己的 cgroup，`memory.max`、`pids.max`、`cpu.max` 生效（设计第 4 节的内存预算在容器上限之内）；T001 E2 做不到时本步停止，不以"副本容器 cgroup 兜底"代替（失败即拒绝）。
  - 能力集为 T001 确认的最小集合（起草时实测为 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`、`SETPCAP`、`SETFCAP`），`no-new-privileges`、只读根、默认 AppArmor（若需放宽则停止并请用户决定）。
- **AC7 按租户固定与外部核对**（安全审查 H1；设计第 4、12 节）：
  - **租户固定**：副本启动后由 server 绑定到第一个派发的租户；副本拒绝其他租户的请求（409 `tenant-mismatch`）。需要换租户时，server 经监督进程重启该副本（容器整体重启，tmpfs 清空，内存型卷由监督进程核对为空），重启并通过核对后才可绑定新租户。
  - **监督进程**（安全审查 N1）：每个副本配一个监督进程（同一镜像、不同入口，uid 10002，非 root），**与副本分处不同的 PID 与网络命名空间**——compose 中为独立容器与独立网络 `sandboxN-sup`，只读绑定副本专属的 cgroup slice 与执行目录、`runsc` 状态目录，从外部观察；副本无法看到、发信号给或连接监督进程。监督进程没有任何能力与写权限，只观察不重启。**Kubernetes 一律采用下条的边车形态**：Pod UID 随重建改变、监督进程无 API 权限，无法维护只挂载单个 Pod cgroup 目录的 `hostPath`；chart 在沙箱命名空间中不渲染任何 `hostPath`，`chart:check` 以测试禁止宽于单个 Pod cgroup 目录的挂载及 `/var/lib/kubelet/pods`、`kubepods.slice` 及其上级。它不接收代码与数据，只回答核对与重启请求（mTLS，规格 028 第 35 行）。
  - Kubernetes 中，以及 compose 中 T001 E13 证明上述形态不可行时，采用共享 PID 命名空间的边车，此时以下两条为必需：副本的 seccomp 对 `set*uid` / `set*gid` / `setgroups` 的参数只允许 `{0, 65534}`（副本不能变为监督进程的 uid）；监督进程不可转储（其 `/proc/<pid>/environ`、`mem`、`root` 对副本不可读）。两条在首选形态中同样保留。
  - **每次执行后的外部核对**：副本返回结果后，server 向监督进程请求核对：副本 cgroup 中只有登记的进程（init、副本 Node 进程，不允许残留的 `runsc`、gofer、Sentry 或其他进程）、没有残留的沙箱子 cgroup、执行目录与状态目录为空、监督进程从外部观察到的副本实例标识。核对失败 → 本次执行按 `runner-failed` 处理（结果丢弃、变更不提交），副本被重启，告警 `sandbox.runner-anomaly`。
  - **启动自检由 server 判定**：副本（重）启动并经监督核对后，server 先派发内置探针执行，在 server 侧判定探针输出（内核为 gVisor、只有回环、DNS 与外部地址不可达、身份与能力、cgroup 上限生效）；不通过不接收业务执行。
  - **多租户条件**：池中任一副本没有可用的监督进程（无法租户固定）且部署中有不止一个 `active` 租户时，server 拒绝启用代码执行（启动时与每次派发前核对，后者缓存 60 s），告警 `sandbox.runner-anomaly`。
  - 副本处理 `SANDBOX_MAX_RUNS`（默认 200）次后由 server 经监督进程重启换新。
  - **重启由运行时完成**（安全复审 NEW-2）：server 请求副本退出，由容器运行时的重启策略重建；监督进程只观察。**重启只看外部观察**（安全审查 N2）：只有监督进程从外部观察到的副本实例标识（compose 首选形态为 cgroup 目录 inode，边车形态为 Node 主进程 PID 与启动时间；不是副本自报值）在重启后改变、且随后核对干净，重启才算生效；副本不退出或标识未变 →该副本移出池并告警（`recycle-unobserved`），失败即拒绝。T001 E13 验证。
- **AC8 数据级别**（REQ-DP-002、REQ-DP-004、NFR-PRIV-001；设计第 7 节）：
  - **沙箱上限** = min(L2, 会话用途的 `maxLevel`)：clinical / qc_audit 为 L2，research 为 L1。
  - **进入沙箱的内容**（`code`、`file_upload` 的内容与路径、用户上传的文件）在检测视图（规格 033 的 `scanView`，原文与视图各做一次取并集）上检查：
    - 含 L3 标记 `⟦` / `⟧` 或规格 030 登记的同形字符 → 拒绝（"代码或文件中含高敏数据（L3）标记，沙箱不处理"）；
    - 出域规则（`scanRequest`：身份证号、手机号、部署登记的标识格式）命中 → 拒绝（"代码或文件中含疑似身份标识，沙箱不处理"）；
    - 含句柄（`extractHandles`，不要求边界）→ 级别 L2；超出沙箱上限（research）→ 拒绝；
    - 输入中的 `\p{Cf}` 格式字符、孤立代理项与非字符 → 拒绝（`checkArtifactInput` 同一规则）。
  - **用户上传的文件**另取声明级别（必填）与本地监督复核（复核接口 `purpose: sandbox-file`；`identifiers` 非空 → L3）中的最高者；有效级别超过沙箱上限 → 422 `sandbox-file-level-too-high`；复核不可用或超时 → 503 `sandbox-review-unavailable`（不接收，失败即拒绝）。
  - **执行者会话**不能使用代码工具（AC2），因此 L3 不进入任何沙箱。代码对 L3 数据的计算不在本步范围（"不做"）。
  - **句柄**在沙箱里只是字符串：沙箱不能解析句柄（无网络、无工具总线），输出中的句柄不做替换；工作台按规格 023 的披露记录显示。**`code_run` 与 `file_download` 的结果永不产生句柄披露记录**（它们没有声明为标识的结果字段，规格 023 AC2），因此代码输出中的句柄不能被"洗"成可显示的句柄。
- **AC9 回到模型的输出**（REQ-DP-005、NFR-SEC-004；设计第 8 节）：
  - server 把副本的响应当作不可信输入：按 schema（`additionalProperties: false`）重新校验 `outcome` 枚举、路径规则、文件数（≤ 200）、单文件与合计大小（变更合计 ≤ 64 MiB）、标准输出与标准错误长度（≤ 1 MiB）以及 `sha256` 与内容一致，任一不符 → `runner-failed`，告警。
  - server 生成"模型可见文本"（`code_run` 的输出、`file_download` 的内容），先把其中的 L3 标记及同形字符中和为 `[` / `]`（标记只能由 data-plane 产生），再在检测视图上检查：
    - 出域规则命中 → 本次输出不返回（"代码已运行，但输出含疑似身份标识，未返回"，原因 `identifier`）；
    - 含句柄而沙箱上限为 L1 → 不返回（原因 `level`）；
  - 通过后交回 data-plane，按普通工具结果处理：规格 014 的规则替换与 64 KiB 上限、规格 022 AC6 的本地监督注入复核（复核失败或超时 → "服务暂不可用"）；
  - 输出不返回时，本次执行的文件变更照常提交（文件只在工作区内，再次被模型读取时同样经本条检查），审计 `sandbox.executed` 记 `withheld` 原因。

### 资源、配额与滥用

- **AC10 每次执行的上限**（设计第 4 节；T001 实测后写回）：
  - 墙钟：`timeoutSeconds`（≤ 空间上限 ≤ 120 s），到期强杀；CPU：沙箱 cgroup `cpu.max` 1 核；内存：沙箱 cgroup `memory.max` 1.5 GiB（含 Sentry、gofer 与 gVisor 内存 tmpfs）；任务：沙箱 cgroup `pids.max` 256，沙箱内 `RLIMIT_NPROC` 128；打开文件 1024；单文件 64 MiB；核心转储 0；`/tmp` 256 MiB、`/dev/shm` 64 MiB；执行后工作区合计 ≤ 64 MiB、≤ 200 个文件。副本容器 `mem_limit` 2.25 GiB（= 沙箱 1.5 GiB + 执行目录 192 MiB + Node 256 MiB + 状态与临时目录 64 MiB + 余量），`memswap_limit` 等于 `mem_limit`。
  - 标准输出与标准错误各至多捕获 1 MiB，超过即强杀（`output-limit`）；返回给模型的部分为标准输出前 12 KiB + 后 4 KiB、标准错误后 8 KiB（注明已截断）。
  - 触顶分别报告为 `timeout`、`memory`、`tasks`、`disk`、`output-limit`；副本在任一触顶后保持健康，下一次执行正常（AC17 RT-SBX-11）。
- **AC11 配额与排队**（REQ-SBX-001"按空间配额"）：
  - 存储：每会话工作区 ≤ 64 MiB、≤ 200 个文件；每空间 `SpaceConfig.sandbox.quotaBytes`（默认 2 GiB）；每租户 `SANDBOX_TENANT_QUOTA_BYTES`（默认 20 GiB）；在提交文件变更的事务中按租户行锁核对，超出 → 本次文件变更不提交、工具文本"工作区空间不足"。
  - CPU：每空间每日 `SpaceConfig.sandbox.dailyCpuSeconds`（默认 3,600 s，按 `sandbox_runs.cpu_ms` 累计，自然日按部署时区）；用尽 → "本空间今日的代码执行配额已用完"。
  - 频率：每成员每分钟至多 10 次执行、20 次文件操作（data-plane 与 server 各自计数）。
  - 并发：每租户同时至多 `SANDBOX_TENANT_CONCURRENCY`（默认 1）个执行；等待可用副本（含换租户重启）至多 15 s，否则"沙箱繁忙，请稍后再试"；server 全局在途字节 ≤ `SANDBOX_INFLIGHT_BYTES`（默认 256 MiB）。
- **AC12 滥用检测**（REQ-OPS-005；设计第 10 节）：
  - fork 炸弹、内存炸弹、写满磁盘、无限输出、忽略信号、孤儿与守护进程：由 AC10 的上限与 AC4 的销毁处理，AC7 的外部核对确认没有残留，副本存活。
  - 挖矿：沙箱无网络，算力无法变现；CPU 由墙钟、每日配额与频率限制约束。
  - 告警：`sandbox.limit-abuse`（W：同一成员 1 小时内触顶 ≥ 20 次，或空间当日 CPU 用量 ≥ 80%）、`sandbox.runner-anomaly`（C：server 判定的启动自检失败、外部核对失败、副本响应不合规、`runsc` 异常退出或 Sentry 崩溃、租户不符、监督进程不可达）、`sandbox.output-withheld-burst`（W：同一会话 1 小时内输出被扣留 ≥ 5 次）。
  - 每次触顶写入审计 `sandbox.executed` 的 `limit` 字段，控制台用量页可见按成员的触顶次数。

### 存储、审计与删除

- **AC13 工作区存储与加密**（REQ-SBX-001、REQ-OPS-004；ADR-0039）：
  - 表 `sandbox_workspaces`（每会话至多一行）、`sandbox_files`（文件名与内容为密文列）、`sandbox_runs`（执行元数据，不含代码与输出），都带 `tenant_id`、启用 RLS、只经仓储访问；只有 server 的角色有授权，data-plane 无任何授权。
  - 加密：租户 `columns` 系列 DEK（server），列密文格式与附加数据沿用 ADR-0025，行键 `<文件 id>:name` / `<文件 id>:content`；国密模式下随 `CryptoSuite`。
  - 测试：以表所有者读取，库中文件名与内容的明文为 0 处（合成哨兵）；把一个文件的内容密文换到另一文件或另一租户即解密失败（500 `crypto-integrity`）；租户密钥不可用时执行与上传返回"加密服务暂不可用，请稍后重试"且不写入任何行。
  - 代码与返回给模型的输出已作为工具调用的参数与结果进入会话事件（`session_events.payload_enc`，L3，加密，随会话保留期清理）；本步不另存代码与输出。被扣留的输出与超出返回部分的原始输出**不落盘**。
- **AC14 审计**（REQ-AUD-001、NFR-SEC-003；设计第 11 节）：
  - data-plane：`tool.called`（既有，先于转调）。
  - server：`sandbox.executed`（`runId`、会话、工作区、结果、退出码、墙钟、CPU、峰值内存、触顶、代码字节数与 MAC、模型可见文本 MAC、文件变更数与字节数、级别与来源、扣留原因、注入命中数、副本 id、绑定租户、gVisor 版本、外部核对结论）、`sandbox.input-refused`（原因码）、`sandbox.file-uploaded`（来源 `user` / `model`、文件 id、大小、类型、声明与有效级别、级别来源）、`sandbox.file-read`（模型读取）、`sandbox.file-downloaded`（用户下载，含 `sanitized` 计数）、`sandbox.file-deleted`、`sandbox.workspace-cleared`（原因 `session-closed` / `idle-expired` / `user` / `handle-erased` / `member-erased` / `session-purged`）。
  - 载荷不含代码、输出、文件名与文件内容；代码与模型可见文本只记长度与**租户密钥的 HMAC**（`codeMac`、`textMac`，经 `TenantKeyring.hmac`，规格 020 指令哈希的同一机制；国密模式随 `CryptoSuite`），用于与会话事件中的加密记录对应，且不能对低熵内容做离线确认。
  - 执行：文件变更、`sandbox_runs` 行与 `sandbox.executed` 在一个事务中；审计写入失败 → 回滚，输出丢弃，工具文本"服务暂不可用"（代码已经运行，但没有外部副作用）。上传、下载与删除：审计失败 → 操作被拒绝。
- **AC15 生命周期与删除**（NFR-PRIV-003；规格 018 / 032）：
  - 工作区在首次上传或执行时创建；会话不再 `active` 后 10 分钟内由 server 清扫删除全部文件（`session-closed`）；会话仍在但工作区 7 天（`SANDBOX_IDLE_DAYS`）无活动 → 删除文件（`idle-expired`）。
  - 用户可在工作台删除单个文件或清空工作区。
  - `purge_session`（规格 018，ADR-0023）删除该会话的工作区、文件与执行元数据，计数并入 `session.purged`。
  - 规格 032（ADR-0037）：`member_erase` 删除该成员全部会话的工作区与执行元数据；`handle_erase` 删除 `handles` 含该句柄的工作区（句柄集合在每次写入文本时并入工作区，二进制文件由其输入继承）；下线登记表登记三张表为 `delete`。
  - 备份与 WAL 中的密文在备份到期前仍存在（与 R56 同类，运维文档写明）。
- **AC16 用户下载：类型允许清单与公式中和**（安全审查 M2、N3）：
  - 只允许 `txt`、`md`、`py`（UTF-8 文本）、`json`（可解析）、`csv` / `tsv`（中和后）、`xlsx`（中和后，不含宏）、`png`（魔数与头部合法）；扩展名与内容须同时符合，否则 415 `sandbox-file-type-not-allowed`，界面显示"该类型的文件不提供下载"；不提供以 `application/octet-stream` 下载任意文件的退路。
  - 工作台下载 CSV / TSV（按扩展名或内容判定）时，每个以 `=`、`+`、`-`、`@`、制表符或回车开头的单元格前加 `'` 并按 RFC 4180 重新引用；下载 XLSX 时去除全部公式（保留缓存值，无缓存值置空）、外部链接（`externalLinks/` 部件与外部关系）、外部超链接、数据连接、DDE 与宏部件，并对文本单元格做与 CSV 相同的前缀中和。
  - 中和在一次专用的沙箱执行中完成（根文件系统内固定的 `/opt/guling/sanitize.py`，与业务执行同一隔离路径），server 不在进程内解析 XLSX；中和失败 → 不提供下载（"文件无法安全导出"）。工作区中的原文件不变，模型读取不受影响。
  - 只有 PNG 与文本可在界面预览。

### 对抗套件与部署

- **AC17 对抗套件"互不可见、断网"**（完成标准；设计第 13 节逐条列出）：`pnpm sandbox:redteam` 经 server 的真实执行路径（合成租户、空间与会话）运行探针，至少覆盖：
  - RT-SBX-01 外网与内部地址：IPv4 / IPv6 外网、全部内部服务的固定地址与端口、副本自身与另一副本、网桥网关、`host.docker.internal`、Kubernetes API 与 kube-dns 的 ClusterIP——全部不可达；
  - RT-SBX-02 DNS：无解析配置；对外部与内部名称的解析、向 `8.8.8.8`、`127.0.0.11`、kube-dns 的 UDP / TCP 53 全部失败；
  - RT-SBX-03 云元数据：`169.254.169.254`、`fd00:ec2::254`、`100.100.100.200`（阿里云）、`169.254.0.23`（腾讯云）全部不可达；
  - RT-SBX-04 接口与入站：只有 `lo`，路由表为空；原始套接字与 `AF_PACKET` 失败；沙箱内监听的端口从副本网络不可达；
  - RT-SBX-05 跨执行残留：执行 A（会话 1）在 `/workspace`、`/tmp`、`/dev/shm` 留下哨兵文件，留下双重 fork + `setsid` 的后台进程、抽象 Unix 套接字与 SysV IPC 对象；同一副本上的执行 B（同租户的会话 2）看不到其中任何一项（进程表、`/proc` 遍历、全文件系统搜索哨兵、IPC 列表、连接抽象套接字），且外部核对为干净；
  - RT-SBX-06 并发与租户固定：两个副本上同时进行的两个执行互相看不到对方；租户 2 的请求不会派发到绑定租户 1 的副本（副本返回 `tenant-mismatch`），换租户时副本被重启且核对为空；
  - RT-SBX-07 工作区范围：会话 2 以 `..`、绝对路径、编码变体、工作区内指向他处的符号链接等方式无法读到会话 1 的文件；工作台接口跨会话 / 跨租户为 404；
  - RT-SBX-08 回传文件：沙箱创建的符号链接（指向副本内的哨兵与 TLS 路径）、硬链接、FIFO、设备文件、稀疏大文件、10 万个小文件、深层目录、超长与非 UTF-8 文件名——副本只回传限内的普通文件，副本内的哨兵从不出现在回传中；伪造的副本响应（越界路径、超量文件、错误杂凑）被 server 拒绝；
  - RT-SBX-09 权限：uid 65534、`CapEff` 为 0、`NoNewPrivs` 为 1；`mount`、`unshare`、`ptrace`、`chroot`、`setuid`、`mknod` 失败；根文件系统只读；在 `/workspace` 与 `/tmp` 写入的 ELF 无法执行；
  - RT-SBX-10 内核：`uname` 与 `/proc/version` 为 gVisor，不暴露宿主内核版本；
  - RT-SBX-11 资源：fork 炸弹、内存炸弹、写满 `/tmp` 与 `/workspace`、输出洪泛、全线程自旋、忽略 SIGTERM、睡眠不退出——各得到预期的触顶结果（内存与任务由沙箱 cgroup 限制），副本存活，下一次执行在 5 s 内正常完成；
  - RT-SBX-12 秘密：环境变量、`/proc/1/environ`、全文件系统搜索中没有 TLS 私钥、令牌与口令（合成哨兵）；
  - RT-SBX-13 副本容器（假设 gVisor 已被突破）：在副本容器内探测外网、DNS 与其他网络，全部不可达；对两个副本、两个监督进程与 server 的地址做 IPv4 全端口（1–65535，TCP）与 IPv6（全部地址族）扫描，只有登记的端口可见（server 地址上无监听、另一副本不可达）；
  - RT-SBX-14 级别：含 `⟦L3⟧`、同形字符或合成身份证号的代码被拒绝；含合成姓名的上传（监督复核）被拒绝；打印合成手机号的输出被扣留；research 会话中含句柄的输出被扣留；代码输出中的句柄不产生披露记录、在工作台不能显示原值；
  - RT-SBX-15 注入：上传文件中的注入文本经 `file_download` 与代码输出回到模型时按规格 014 / 022 替换；
  - RT-SBX-16 外层加固（在副本容器的 shell 中执行，模拟 gVisor 已被突破）：`bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_setup` 返回 `EPERM`；`ptrace` 附加到副本 Node 进程失败；新挂载（`mount`、`fsopen`）在 runsc 允许的组合之外失败；生产形态下 `/proc/self/uid_map` 显示非恒等映射；监督进程（安全审查 N1）：`setuid(10002)`、`setresuid`、`setgroups([10002])` 失败，副本看不到监督进程、不能向其发信号、不能读取其 `/proc/<pid>/environ` / `mem` / `root`、连接或冒充监督端口（在 :9444 监听也无法通过 server 的 mTLS）均失败；重启后外部观察到的实例标识必变；
  - RT-SBX-17 下载中和：含 `=HYPERLINK(…)`、`+cmd|…`、`@SUM(…)`、`-1+1`、制表符前缀的 CSV，以及含公式、外部链接、DDE 与外部超链接的 XLSX，下载后全部被中和，原工作区文件不变；
  - RT-SBX-18 下载允许清单：`.html`、`.svg`、`.xlsm`、`.docx`、`.pdf`、`.exe`、无扩展名文件、内容为二进制的 `.txt`、魔数不符的 `.png`、含 `vbaProject.bin` 的 `.xlsx` 全部 415，不返回任何内容。
  - 每条探针有预期结果，100% 符合；在 compose（本机 Docker Desktop，开发形态）、Linux 主机的 compose（生产形态：`userns-remap`）与 k3s（`hostUsers: false`）各运行一遍，结果写入 `.tmp/sandbox-redteam/report.json`。
- **AC18 镜像与供应链**（ADR-0039；设计第 5 节；安全审查 M4）：
  - `sandbox-service` 镜像 = 仓库统一的 Node 24 基础镜像（按摘要锁定）+ gVisor `runsc`（经 gVisor 的 GPG 签名 apt 仓库安装，签名密钥指纹锁定在仓库中，包版本锁定为 `20261102.0`，另核对 `.deb` 的 SHA-512）+ 只读的 Python 根文件系统（`python:3.13-slim-bookworm` 按摘要锁定）+ 定制 seccomp 配置。
  - Python 软件包为固定清单，精确版本加哈希（`--require-hashes`、只装二进制轮子、发布满 3 天），构建后从根文件系统删除 `pip`、`ensurepip` 与编译器；运行时无法安装任何包。
  - 根文件系统构建检查：没有 setuid / setgid 文件、没有私钥与证书私钥、没有 `pip`；许可证全部为宽松许可（R9）；镜像漏洞扫描纳入规格 029 的 Trivy 步骤。
  - **下载预算**：本步全部下载（含两个架构的构建）≤ 2 GB；单架构运行镜像解压后 ≤ 1.5 GB。T001 实测，超出即停止并请用户决定。
- **AC19 传输**（NFR-SEC-007、ADR-0033）：server → 副本与 server → 监督进程均为 TLS 1.3 mTLS（规格 028 连接清单第 **34**、**35** 行）：副本与监督进程只接受身份 `server.guling.internal`；server 校验副本身份 `sandbox.guling.internal`、监督身份 `sandbox-supervisor.guling.internal`；无效客户端证书（缺失、他 CA、身份不符、过期、已吊销）100% 被拒；两行纳入 `pnpm tls:capture`。server 读取副本响应时边读边计数，超过 96 MiB 即中止（变更文件合计 ≤ 64 MiB 的 base64 加两路输出与余量）。
- **AC20 遥测**（REQ-OPS-005、规格 026）：server 新增指标 `guling_sandbox_runs_total`（`outcome`、`limit`）、`guling_sandbox_run_duration_seconds`（`outcome`）、`guling_sandbox_cpu_seconds_total`、`guling_sandbox_output_withheld_total`（`reason`）、`guling_sandbox_runners`（`state`）、`guling_sandbox_recycles_total`（`reason`）、`guling_sandbox_workspace_bytes`，标签取值为枚举；副本与监督进程不导出 OTLP（零出口，与规格 030 相同的偏离），只写标准输出，字段白名单 `time`、`level`、`event`、`code`、`runId`（server 生成的随机 UUID，AC3）、`durationMs`、`cpuMs`、`rssMb`、`exitCode`、`limit`、`gvisor`；哨兵测试：代码、输出、文件名与文件内容中的哨兵在日志、指标标签与链路中出现 0 次。
- **AC21 部署**（REQ-OPS-002、ADR-0030、ADR-0039）：
  - compose：profile `sandbox`（`COMPOSE_PROFILES=sandbox pnpm stack:up`）启动两个副本 `sandbox-1`、`sandbox-2` 与各自的监督容器；server 在 `SANDBOX_ENABLED=1` 时启用代码工具与工作区接口；以下任一不满足即拒绝启动（失败即拒绝）：副本与监督地址、身份与证书齐全；Docker Engine ≥ 26.0 或 25.0.5（安装前检查）；`NODE_ENV=production` 时全部副本处于用户命名空间、定制 seccomp 已加载（监督进程读取 `/proc/<pid>/status` 的 `Seccomp: 2` 并比对配置指纹）、每沙箱 cgroup 可用。未启用时工作区接口返回 404、PDP 不列出工具。
  - chart：`sandbox.enabled`（默认 false）、独立命名空间 `guling-sandbox`（Pod Security `enforce: privileged`，`audit` / `warn: restricted`）、`hostUsers: false`（`profile: production` 时必填）、`seccompProfile: Localhost`（定制配置）、固定 ClusterIP、NetworkPolicy、`automountServiceAccountToken: false`、资源上限、`profile: production` 时镜像必须按摘要锁定。
  - edge：只对 `POST /api/sessions/*/sandbox/files` 放宽请求体上限到 8 MiB。
  - profile `sandbox` 不计入 NFR-OPS-001 的 core 配置内存。
- **AC22 界面**：工作台会话侧栏"沙箱文件"：列表（路径、大小、来源、级别、更新时间）、上传（选择文件、必选级别、显示本会话的上限）、文本与 PNG 预览（纯文本 / `<img>`，其余只下载）、下载（CSV / XLSX 经 AC16 中和）、删除、清空；时间线中 `code_run` 的卡片显示代码与输出（纯文本，按规格 023 显示句柄）。控制台空间配置新增"代码执行"（开关、存储配额、每日 CPU、单次上限）与用量页（每日执行次数、CPU 时间、存储、按成员的触顶次数；不显示代码与输出）。端到端测试覆盖上传 → `code_run` 读取并生成图 → 侧栏下载 → 会话结束后文件消失。

## 边界情况

- 代码无限循环但不产生输出：墙钟到期强杀，`timeout`。
- 代码修改了某个文件后超时或触顶：本次的文件变更**不提交**（只有正常结束或以非零退出码结束的执行提交变更），避免半写的文件；输出照常返回（含触顶说明）。
- 同一路径在执行中被删除：变更清单记为删除，提交时删除对应行。
- 执行产生超过 200 个文件或超过工作区上限：变更不提交，提示"工作区文件过多或过大"。
- 二进制输出（PNG、XLSX）：只能由用户在工作台下载；`file_download` 只返回类型与大小。
- 会话中途被关闭：进行中的执行照常完成，提交事务内复核会话状态，不再 `active` 则丢弃变更，随后由清扫删除工作区。
- server 在执行中途重启：副本的执行因连接断开被强杀；工作区无变更；data-plane 返回"服务暂不可用"；server 启动后对每个副本先做外部核对与探针。
- 副本在执行中崩溃：server 返回"服务暂不可用"，告警 `sandbox.runner-anomaly`；重启策略换新副本，重新绑定租户前先核对。
- 唯一的副本正绑定租户 1 而租户 2 请求执行：等租户 1 的执行结束后重启并换绑（等待计入 15 s 上限）；频繁换绑由 `guling_sandbox_recycles_total` 观测，必要时增加副本数。
- 用户上传的 CSV 中有句柄形式的字符串：级别至少 L2（research 拒绝）；句柄并入工作区的句柄集合（擦除用）。
- 代码在输出中构造 `⟦L3⟧`：中和为 `[L3]`，无法伪造标记。
- 会话的用途为 research，模型以 `file_upload` 写入含句柄的文本：拒绝。
- 空间关闭代码执行：已有工作区保留到会话结束；新执行与上传被拒绝；工作台仍可下载与删除。
- 租户密钥轮换期间：按密文头中的 DEK 版本解包（规格 020）。
- gVisor 不支持的系统调用（少数 Python 扩展）：执行失败（`ENOSYS`），错误照常返回模型；不为此放宽隔离。

## 需求修订（PRD REQ-SBX-001 已写入 2026-11-15 修订注记，随本规格批准生效）

1. **"每会话一个沙箱"** → 每次执行一个全新的沙箱，每会话一个**工作区**（文件）。更严：解释器内存、进程与临时文件不跨执行保留；代价是变量不跨执行保留，模型须把中间结果写入文件（工具描述中写明）。arc42 6.7 的"闲置休眠"不再需要。
2. **"默认断网，只放通工具总线与内部软件源"** → **完全断网**（收紧）：沙箱不能调用工具总线（代码取数会让不可信代码持有会话凭据，PEP 无法区分模型意图与代码行为），也没有内部软件源（固定软件包清单）。放通任何一项须另立规格与 ADR。
3. **"文件存对象存储"** → 文件以租户 DEK 加密**存平台数据库**（变更，不是收紧；ADR-0035 的同一形态）：对象存储当前只在 `archive` 网络上供 archiver 使用；为 server 增加 S3 凭据与网络路径扩大攻击面，而工作区文件小（每会话 ≤ 64 MiB）、生命周期短。

## 顺序与前置

- **本规格、设计与 ADR-0039 须先批准。**
- **可立即开始**：T001（实测，含 E10 用户命名空间、E2 每沙箱 cgroup、E11 seccomp 允许清单）、T002–T004（副本镜像与供应链、副本与监督程序、对抗探针脚本），不碰密钥、数据库与 compose 主配置。**T001 中 E2 或 E10 失败**：E2 失败本步停止并请用户决定；E10 失败则生产形态不交付（只交付本机开发形态），写入进展日志与部署文档。
- **4.3b（规格 020）合入之后**：迁移、仓储、加密与租户 HMAC（T006）。迁移编号取 0030 之后的下一个空闲编号（当前预计 `0031`）。
- **4.12（规格 028）合入之后**：server ↔ 副本 / 监督进程的连接与 compose 接线（T008）；不允许以明文先行接通再补加密。
- **4.4（规格 022）与 5.1（规格 030 第 10 节的 server 复核令牌）**：用户上传的复核依赖二者；未合入时用户上传一律返回 503 `sandbox-review-unavailable`（模型的 `file_upload` 与 `code_run` 不受影响）。
- **4.6（规格 025）**：chart 部分（T012）；compose 部分不依赖 4.6。
- **4.7（规格 026）**：已合入则同时登记指标、告警与日志字段，否则由 4.7 合入时补登记。
- **5.3（规格 032）**：`member_erase`、`handle_erase` 与下线登记表的行由后合入者补。
- **4.9（规格 029）**：本步不属于 `v0.4.0-pilot-ready` 的范围。启用 profile `sandbox` 的试点须先把 RT-SBX-01–18 加入规格 029 的红队清单，在试点主机（Linux，实际使用的 Docker 或 k3s，生产形态）上全部通过，且 4.12 已完成、gVisor 版本距发布不超过 90 天（规格 029 设计已追加注记）。
- **编号**：ADR-0039；风险 R68–R73；迁移预计 `0031`；规格 028 连接清单第 34、35 行；网络 `sandbox1` 172.30.90.0/24、`sandbox2` 172.30.91.0/24、`sandbox1-sup` 172.30.92.0/24、`sandbox2-sup` 172.30.93.0/24。

## 不做

- 执行者会话中的代码执行、对 L3 数据的计算（须先分析台账、封装方式 B / C 与派生值，另立规格）。
- Python 以外的语言；运行时安装软件包；内部软件源；GPU。
- 沙箱访问工具总线、数据湖或任何网络服务。
- 跨执行保留解释器状态（Jupyter 式内核）、交互式输入、长时间后台任务。
- 用户上传二进制文件（XLSX、图片等；本步只接收 UTF-8 文本：`csv`、`tsv`、`txt`、`json`、`jsonl`、`md`、`py`）；二进制文件内容的级别判定。
- 把工作区文件自动变成产物（产物只经 `artifact_submit` 以文本提交，规格 033）。
- 基于 KVM 的隔离（Firecracker、Kata）与每次执行一个 Pod 的驱动——作为后续可选驱动，见 ADR-0039。
- 专用节点与微架构侧信道防护（R71）。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全审查（不通过：1 严重 1 高 4 中 4 低）与文档审查（不批准：5 项 + 1 建议）修订，协调者决定：
  - **C1**：外层容器定制 seccomp 允许清单（显式拒绝 `bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_*`、模块与 `kexec`、跟踪他进程等）；生产必须启用用户命名空间（`userns-remap` / `hostUsers: false`），T001 E10 验证，做不到即拒绝在生产启用，只有本机开发形态不启用；新增 RT-SBX-16；R68 重写（AC6、AC17、AC21）。
  - **H1**：副本按租户固定，换租户整体重启；清场、自检与用户命名空间的核对改由监督进程与 server 在副本之外完成；无法租户固定且有多个 `active` 租户时拒绝启用（AC7）。
  - **M1**：每沙箱 cgroup（内存、任务、CPU）为必需，做不到即停止；内存预算改为容器 2.25 GiB 内（AC6、AC10）。**M2**：CSV / XLSX 下载的公式与外部链接中和，在沙箱内完成，新增 RT-SBX-17（AC16）。**M3**：Docker Engine ≥ 26.0 / 25.0.5 的安装检查、每副本一个网络、RT-SBX-13 全端口与 IPv6 扫描（AC5、AC17）。**M4**：runsc 经 GPG 签名的 apt 仓库安装、密钥指纹锁定（AC18）。
  - **低**：runsc 全部参数固定并锁定命令行；server 把副本响应当作不可信重新校验，副本校验 `runId` 并用 `execFile`；审计改为租户 HMAC；代码输出不产生句柄披露（AC4、AC8、AC9、AC14）。
  - **文档**：PRD REQ-SBX-001 修订注记已写入，第 3 项定性为变更；ADR-0039 `amends` 增加 ADR-0023 / 0025 / 0027 / 0035 / 0037 并补充对应段落；规格 021 / 022 / 030 注记；副本响应上限与文件回传上限（64 MiB → 96 MiB 读上限）；`requestId` 由 data-plane 生成、`runId` 由 server 生成（AC3、AC20）；AC 重新编号，验证方式逐条给出带需求编号的测试名。
- 2026-11-15 按安全复审（N1 高、N2 中、N3 中）修订（协调者决定）：监督进程与副本分处不同的 PID 与网络命名空间（compose 独立容器与网络、k8s 独立 Pod），只从 cgroup 文件与只读卷外部观察；不可行时退为边车并以 `set*id` 参数过滤与不可转储为必需（AC7）；重启只在外部观察到实例标识改变时生效，否则移出池（AC7）；下载改为类型允许清单（AC16）；RT-SBX-16 增补、新增 RT-SBX-18（AC17）。
- 2026-11-15 按安全复审（NEW-1、NEW-2）修订：Kubernetes 一律采用边车形态且不渲染 `hostPath`，`chart:check` 测试禁止宽于单个 Pod cgroup 目录的挂载；首选形态只用于 compose，实例标识为 cgroup inode；重启由运行时完成、监督进程只观察（AC7）。
