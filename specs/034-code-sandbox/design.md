---
status: approved (autonomous, 2026-11-15)
spec: 034-code-sandbox
adrs: [ADR-0039, ADR-0006, ADR-0009, ADR-0010, ADR-0014, ADR-0016, ADR-0018, ADR-0019, ADR-0022, ADR-0023, ADR-0025, ADR-0026, ADR-0027, ADR-0029, ADR-0030, ADR-0031, ADR-0033, ADR-0035, ADR-0037, ADR-0038]
---

# 代码执行服务 设计

## 方案

### 1. 总览

```
会话（根会话，空间实例；DSH 本地 bash / 文件 / run_code 保持关闭，ADR-0014）
  └─ 模型调用 mcp__guling__code_run { code, timeoutSeconds? }
       → data-plane 工具总线：会话凭据 → PDP（开关、白名单、执行者拒绝）→ 审计 tool.called
            → viaServer：server POST /internal/v1/sandbox/runs { requestId, … }（服务令牌 typ: internal）
                 复核会话 → requestId 去重 → 生成 runId → 工作区行锁 → 输入检查 → 配额
                 → 解密工作区文件 → SandboxPool：取绑定本租户的空闲副本
                      （没有则取未绑定副本；再没有则经监督进程重启一个空闲副本并换绑；等待 ≤ 15 s）
                 → mTLS POST https://sandbox-N.guling.internal:9443/v1/runs（规格 028 第 34 行）
                      副本容器（userns、定制 seccomp、6 项能力、零出口网络 sandboxN、只服务一个租户）
                        租户核对 → 写入 /run/sbx/<runId>/{workspace,code} → 生成 OCI config.json + 每沙箱 cgroup
                        → execFile runsc（固定参数）run（全新 gVisor 沙箱，uid 65534，只读根）
                        → 收集 stdout / stderr（各 ≤ 1 MiB）→ kill + delete → 读回变更文件（lstat，只普通文件）
                        → 删除执行目录 ← RunResult
                 → 把 RunResult 当作不可信输入重新校验
                 → mTLS GET https://sandbox-N-sup.guling.internal:9444/v1/verify?runId=…（第 35 行）
                      监督进程（非 root、与副本分处不同的 PID 与网络命名空间，从 cgroup 文件与只读卷外部观察）
                        → 进程清单、目录为空、uid_map、seccomp 状态、启动时间与计数 ← Verdict
                    不干净 → runner-failed，经监督进程重启副本，告警
                 → 生成模型可见文本 → 中和标记 → 标识规则 / 级别检查
                 → 事务：文件变更（加密）+ sandbox_runs + 句柄集合 + 审计 sandbox.executed（租户 HMAC）
            ← { text | withheld }
       → data-plane：规格 014 规则替换与 64 KiB 上限 → 规格 022 AC6 监督注入复核 → 返回内核
工作台：会话侧栏"沙箱文件"（上传 → 级别判定与监督复核；下载 → CSV / XLSX 在沙箱中中和；删除）
server 清扫：会话非 active → 删除工作区；工作区 7 天无活动 → 删除文件
```

关键选择（ADR-0039）：

| 问题 | 选择 |
|---|---|
| 隔离技术 | gVisor `runsc`（systrap），由副本在自身容器内直接调用，每次执行一个新沙箱、一个 cgroup |
| 外层容器 | 定制 seccomp 允许清单 + 最小能力 + 只读根；**生产必须启用用户命名空间** |
| 跨租户 | 副本按租户固定，换租户整体重启 |
| 核对 | 清场、自检、用户命名空间与 seccomp 状态由副本之外的监督进程与 server 判定 |
| 网络 | 沙箱 `--network=none`；每个副本一个零出口内部网络，server 是唯一客户端 |
| 编排 | server（与规格 030 相同）；data-plane 只做 PEP 与转调，不新增数据库授权（R18） |
| 状态 | 每会话一个工作区（文件，加密存平台库）；解释器状态不跨执行 |
| 级别 | 沙箱上限 min(L2, 用途 `maxLevel`)；执行者不可用；输入拒绝 L3 标记与标识规则命中 |
| 语言 | 只有 Python（固定软件包清单） |

### 2. 组件与代码位置

| 组件 | 位置 | 职责 |
|---|---|---|
| 内置工具 | `apps/data-plane/src/builtin/sandbox.ts` | 三个工具的输入 Schema、PDP 例外、生成 `requestId`、`viaServer` 转调、结果交给既有的结果管线 |
| PDP | `packages/core/src/tool-policy.ts` | 内置工具例外清单增加三个工具；`sandboxEnabled` 输入 |
| 领域逻辑 | `packages/core/src/sandbox/` | `checkSandboxInput`、`sandboxCeiling`、`fileLevel`、`modelVisibleText`、`withholdReason`、`validatePath`、`validateRunResult`、`diffWorkspace`、`formatRunOutput`、`judgeProbe`（纯函数） |
| 编排 | `apps/server/src/sandbox/`（`service.ts`、`pool.ts`、`client.ts`、`supervisor-client.ts`、`sanitize.ts`、`sweeper.ts`） | 内部接口、副本池（租户固定、换绑、外部核对、探针）、mTLS 客户端（边读边计数）、下载中和、清扫 |
| 仓储 | `packages/db/src/repos-sandbox.ts` | 三张表的读写，加密与 HMAC 经 `TenantKeyring` |
| 执行服务 | `apps/sandbox-service/src/`（`main.ts`、`run.ts`、`oci.ts`、`runsc-args.ts`、`collect.ts`） | 副本：mTLS 监听、租户固定、单执行、OCI 规格与 cgroup、`execFile` 调用 `runsc`、输出捕获、文件回收、执行目录清理 |
| 监督进程 | `apps/sandbox-service/src/supervisor.ts`（同一镜像、另一入口） | 外部核对（进程、目录、`uid_map`、`Seccomp`、启动时间）与重启副本 |
| 镜像 | `apps/sandbox-service/image/`（`Dockerfile`、`gvisor.lock.json`、`requirements.lock`、`seccomp-runner.json`、`sanitize.py`、`probe.py`） | 供应链与沙箱内的固定脚本 |
| 对抗套件 | `apps/sandbox-service/redteam/` | RT-SBX-01–18 |
| 工作台 | `apps/workbench/src/session/SandboxFiles.tsx`；控制台 `apps/workbench/src/console/SpaceSandbox.tsx` | 侧栏与控制台页 |

`apps/sandbox-service` 只用 Node 内置模块（`node:https`、`node:child_process`、`node:fs`），不新增 npm 依赖；依赖规则 `sandbox-service-isolated` 禁止它引用 `packages/db`、`packages/core` 与任何密钥模块，只允许 `packages/contracts` 的生成类型。

### 3. 隔离技术选择与实测

**候选**（详见 ADR-0039）：

| 方案 | 隔离边界 | macOS Docker Desktop | 生产 k3s | 结论 |
|---|---|---|---|---|
| A gVisor，副本容器内直接 `runsc run`（每次执行一个沙箱） | 用户态内核（Sentry）+ 外层容器（userns + seccomp） | 可行（实测） | 同一镜像；命名空间需 `privileged` 级 | **选定** |
| B Docker `runtime: runsc`，每次执行一个容器 | 同上 | 需把 `runsc` 装进 Docker Desktop 虚拟机（不受支持、升级即丢失）；创建容器需要 Docker 套接字（等同宿主 root） | 需在节点安装 | 否决 |
| C Kubernetes `RuntimeClass: gvisor`，每次执行一个 Pod | 同上 | 不可用 | 需节点安装、需创建 Pod 的服务账号权限、启动数秒 | 否决（后续可选驱动） |
| D Firecracker / Kata（e2b 自托管等） | 硬件虚拟化 | 无 `/dev/kvm` | 客户环境常无嵌套虚拟化（R8） | 否决（后续可选驱动） |
| E nsjail / bubblewrap + seccomp | 宿主内核 + 命名空间 | 可行 | 可行 | 否决：不可信代码直接面对宿主内核的全部系统调用面 |
| F 普通容器 + seccomp，每次执行一个容器 | 宿主内核 | 需 Docker 套接字 | 需创建 Pod | 否决 |
| G WebAssembly（Pyodide） | V8 / Wasm | 可行 | 可行 | 否决：与 CPython 行为及原生包不一致，内存与线程模型受限，且仍需进程级隔离来保护持有 TLS 私钥的服务 |

**起草时实测**（2026-11-15，本机 Docker Desktop 27.4.0，aarch64，LinuxKit 6.10.14，cgroup v2；脚本与下载物只在 `.tmp/sbx-probe/`）：

- gVisor 发布物形态已改为每个架构一个 `gvisor.tar.bz2`（含 `runsc`、`containerd-shim-runsc-v1` 与 `gvisor-bin/`），`releases/release/latest/<arch>/runsc` 旧路径返回 404；`release-20261102.0` aarch64 包 69 MB，同一存储桶中的 SHA-512 为 `574b5775b4417618f63c8506e6bb237e370df85722832a5d0c3831382155e55e59d4cfa993a1e9bbe1b1cf04346ffd48b20aaa879c6ed9a52c680f762fd19980`，校验通过（只证明下载完整，不证明来源；生产安装改用签名 apt 仓库，第 5 节）。
- 在 `alpine:3.22` 容器中运行 `runsc --network=none --ignore-cgroups do`：
  - `--privileged`：可行，`uname` 为 `4.19.0-gvisor`；
  - `--cap-drop=ALL --cap-add=SYS_ADMIN,SETUID,SETGID,SYS_CHROOT,SETPCAP,SETFCAP` + 默认 seccomp + 默认 AppArmor + `no-new-privileges` + `--read-only --tmpfs /tmp`：**可行**；
  - 少了 `SETFCAP`（或 `SETPCAP`）：失败（`cannot create gofer process: … operation not permitted`）；`DAC_OVERRIDE`、`SYS_PTRACE` 不需要。
- 沙箱内：接口只有 `lo`；HTTP 到 `1.1.1.1`、DNS 解析 `example.com`、`169.254.169.254`、`host.docker.internal` 全部失败；进程表只有沙箱自己的进程。
- 5 次连续 `runsc do true` 合计 0.44 s（单次约 90 ms，不含 Python 导入）。
- 本机未启用用户命名空间（Docker Desktop 不提供 `userns-remap` 的常规配置）；起草时的探测全部以容器 root = 虚拟机 root 进行。

### 4. 副本、监督进程与沙箱

#### 4.1 副本容器

- **身份**：容器内 root（`runsc run` 需要；`--rootless` 只支持 `do`）。**生产必须启用用户命名空间**：
  - 单机生产 compose：Docker 守护进程 `userns-remap`（守护进程级设置，影响同一守护进程上的全部容器，R73）；
  - Kubernetes：Pod `hostUsers: false`（需要节点内核与容器运行时支持，T001 E10 在规格 025 锁定的 k3s 版本上确认）；
  - 副本中的 uid 0 映射为宿主上的非特权 uid 范围，`SYS_ADMIN` 等能力只作用于该用户命名空间拥有的资源。
  - T001 E10 验证 runsc（gofer 的 `chroot`、挂载、systrap）在用户命名空间中可用；**不可用时生产 profile `sandbox` 一律拒绝启用**（server 在 `NODE_ENV=production` 时以监督进程读取的 `uid_map` 核对，非恒等映射才放行），只有本机开发形态不启用，部署文档与 `pnpm stack:up` 的启动提示写明"开发形态：副本 root 即虚拟机 root，只用合成数据"。
- **能力**：`cap_drop: [ALL]`，`cap_add` 为 T001 确认的最小集合（起草实测：`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`、`SETPCAP`、`SETFCAP`）；`no-new-privileges:true`；默认 AppArmor（Linux 主机上若需放宽则停止并请用户决定）。
- **定制 seccomp**（`image/seccomp-runner.json`；compose `security_opt: [seccomp=…]`，k8s `seccompProfile: { type: Localhost }`）：
  - 默认动作 `SCMP_ACT_ERRNO(EPERM)`；允许清单由 T001 E11 在 Linux 主机上以 `SCMP_ACT_LOG` 模式运行完整对抗套件与基准执行后取得（runsc、gofer、Sentry 启动阶段、Node 副本进程的全部系统调用），逐条登记理由；
  - **显式拒绝**（即使出现在日志中也不允许，若 runsc 必需则停止并请用户决定）：`bpf`、`perf_event_open`、`keyctl`、`add_key`、`request_key`、`userfaultfd`、`io_uring_setup` / `io_uring_enter` / `io_uring_register`、`init_module` / `finit_module` / `delete_module`、`kexec_load` / `kexec_file_load`、`open_by_handle_at`、`name_to_handle_at`、`process_vm_readv` / `process_vm_writev`、`pidfd_getfd`、`fsopen` / `fsconfig` / `fsmount` / `move_mount` / `open_tree` / `mount_setattr`、`reboot`、`swapon` / `swapoff`、`acct`、`quotactl`、`lookup_dcookie`、`setns` 到非子命名空间（按参数无法区分时整体拒绝，除非 runsc 必需）；
  - `ptrace`：整体拒绝；若 E11 证明 systrap 需要，只允许所需的请求类型（参数过滤），并要求宿主 Yama `ptrace_scope ≥ 1`（安装前检查），使其只能跟踪自身子进程；
  - `mount` / `umount2` / `pivot_root` / `unshare` / `clone` 的命名空间标志：只允许 runsc 实际使用的组合（参数过滤，E11 列出）。
  - **身份切换的参数过滤**（安全审查 N1）：`set*uid` / `set*gid` / `setgroups` 的 uid / gid 参数只允许 `{0, 65534}`（第 4.2 节）。
  - 配置文件的 SHA-256 写入镜像清单；安装前检查核对部署配置引用的是该文件；形态 B 中监督进程另核对副本进程 `/proc/<pid>/status` 的 `Seccomp: 2`。
- **文件系统**：`read_only: true`；内存型卷（compose 为 `driver_opts: { type: tmpfs }` 的命名卷，以便 compose 中的监督进程只读挂载；k8s 为 `emptyDir: { medium: Memory }`，监督进程以同 Pod 边车只读挂载，**不使用 `hostPath`**）：`/run/sbx`（192 MiB，`mode=0700,nosuid,nodev,noexec`）、`/run/runsc`（32 MiB）；`/tmp`（32 MiB，`noexec`，私有 tmpfs）。k8s 的 `emptyDir` 在容器重启后保留，因此副本启动时清空并由监督进程核对为空后才算就绪。
- **挂载**：只有自身 TLS 证书与私钥、内部 CA 与 CRL（`/run/tls`，只读）与上述卷。不挂载 Docker 套接字、服务账号令牌（`automountServiceAccountToken: false`）与其他秘密。
- **资源**：`mem_limit: 2.25g`、`memswap_limit: 2.25g`；`cpus: 1.5`（沙箱 1 核 + Node 与 gofer 余量）；`pids_limit: 1024`；`init: true`；`restart: always`；Node 以 `--max-old-space-size=192` 运行。
- **监听**：`:9443`（TLS 1.3，mTLS，只接受 `server.guling.internal`）与 `127.0.0.1:8099`（健康检查，规格 028 第 30 行方式）。
- **租户固定**：启动后未绑定；第一个请求的 `tenantId` 成为绑定租户（记在内存中并在健康接口报告）；此后任何其他 `tenantId` → 409 `tenant-mismatch`（server 侧同时记账，这一条只是纵深）。
- 同一时刻只运行一个执行；忙时 503 `{ code: busy }`。

#### 4.2 监督进程（安全审查 N1：与副本分处不同的 PID 与网络命名空间）

- 同一镜像、入口 `supervisor.ts`；uid 10002，`cap_drop: [ALL]`（两种形态都不加任何能力：监督进程**只观察，不重启**），`no-new-privileges`，只读根，默认 seccomp；无业务数据、无代码、无副本的 TLS 私钥（自有身份 `sandbox-supervisor.guling.internal`）。
- **各环境采用的形态**（安全复审 NEW-1）：compose（本机与单机生产）首选形态 A，T001 E13 不可行时改用形态 B；**Kubernetes 一律采用形态 B**——形态 A 需要以 `hostPath` 挂载副本 Pod 自己的 cgroup 目录，而 Pod UID 在 Pod 重建时改变、监督进程又没有 Kubernetes API 权限，无法持续维护"只挂载这一个 Pod 的目录"，任何更宽的挂载都不可接受。
- **`hostPath` 规则**（NEW-1）：任何 `hostPath` 都不得宽于单个 Pod 自己的 cgroup 目录；永远不得挂载 `/var/lib/kubelet/pods`、`kubepods.slice` 及其上级、`/sys/fs/cgroup` 根或任何容器运行时目录。由于 Kubernetes 采用形态 B，chart 在命名空间 `guling-sandbox` 中不渲染任何 `hostPath`；`chart:check` 以测试强制上述规则（发现违反即失败）。
- **形态 A（compose 首选）：独立的 PID 与网络命名空间，只从外部观察**：
  - 独立容器 `sandbox-N-sup`（**不**设 `pid: "service:…"`），只接自己的内部网络 `sandboxN-sup`（server 只出站接入，副本不在该网络上）。
  - 观察方式（不进入副本的 PID 命名空间）：副本的 `cgroup_parent` 固定为只属于该副本的 `guling-sbx-N.slice`，监督容器只读绑定这一个 slice（不绑定其上级）：`cgroup.procs` 的**行数**作为进程数（跨 PID 命名空间读取时 PID 显示为 0，只用行数，不用 PID）、子 cgroup 列表（每沙箱 cgroup `/guling-sbx/<runId>` 必须已删除）、`cgroup.events`；只读挂载副本的 `/run/sbx` 与 `/run/runsc` 卷（卷不是命名空间），核对目录为空。
  - `clean` = 副本 cgroup 中只有登记数量的进程（init 与副本 Node 主进程，判定方式由 T001 E13 实测确定），没有残留的子 cgroup，两个目录为空。
  - 实例标识：副本容器 cgroup 目录的 **inode 号**（容器重启后由运行时重建该目录，inode 必变——E13 验证；不使用 PID）。
  - 用户命名空间与 seccomp 状态在形态 A 中不从副本内部读取：由安装前检查核对部署配置（compose `security_opt` 与守护进程 `userns-remap`；Pod 规格的 `hostUsers: false` 与 Localhost seccomp），并由 RT-SBX-16 在实际环境中证明生效。
- **形态 B（退路，只在 T001 E13 证明形态 A 不可行时采用）**：边车共享副本 PID 命名空间（compose `pid: "service:sandbox-N"`；k8s 同 Pod `shareProcessNamespace: true`），监督进程没有任何能力，直接读 `/proc` 判定进程、`uid_map` 与 `Seccomp`；实例标识为副本 Node 主进程的 PID 与 `/proc/<pid>/stat` 的启动时间（同一 PID 命名空间内可见，由监督进程读取，不取副本自报值）。采用形态 B 时以下两条为必需（形态 A 中同样保留，作为纵深）：
  - **seccomp 参数过滤**：副本的定制 seccomp 对 `setuid` / `setgid` / `setreuid` / `setregid` / `setresuid` / `setresgid` / `setfsuid` / `setfsgid` / `setgroups` 的 uid / gid 参数只允许 `{0, 65534}`（各调用表示"不变"的 `-1` 按语义一并允许，E11 列出），副本因而无法变为监督进程的 uid 10002；
  - **监督进程不可转储**：以 T001 E13 选定的方式（不带读权限的可执行文件使内核置 `dumpable = 0`，或极小的启动器调用 `prctl(PR_SET_DUMPABLE, 0)` 后再 `exec`）使其 `/proc/<pid>/environ`、`mem`、`root`、`fd` 对副本不可访问；
  - 形态 B 中副本与监督进程处于同一网络命名空间（k8s 同 Pod），副本可以在监督进程崩溃后绑定 :9444，但没有监督进程的 TLS 私钥，server 的 mTLS 按名称校验身份即拒绝（规格 028 第 35 行）；server 连续 2 次连接监督失败即把副本移出池并告警。
- 接口（mTLS `:9444`，只接受 `server.guling.internal`）：
  - `GET /v1/verify?runId=`：返回 `Verdict { clean, form: A | B, processCount, residualCgroups, runDirEmpty, runscStateEmpty, replicaInstance, observedStartAt }`；形态 B 另含 `uidMapIdentity`、`seccompMode`。`replicaInstance` 是监督进程**从外部观察到的**副本实例标识（形态 A：cgroup 目录 inode；形态 B：Node 主进程 PID 与启动时间），不采用副本自己报告的任何值。
  - `GET /healthz`。
- **重启由运行时完成，监督进程只观察**（安全复审 NEW-2）：`recycle` = server 调用副本的 `POST /v1/exit`（副本立即退出），由容器运行时的重启策略（compose `restart: always`、k8s `restartPolicy: Always`）重建；监督进程没有写 `cgroup.kill` 或发信号的权限。
- **重启是否生效只看外部观察**（安全审查 N2）：server 在 `exit` 前后各取一次 `verify`，只在 `replicaInstance` 改变、且新实例 `clean` 时，才认为重启生效；副本不退出（例如已被攻破）或实例标识未变 →该副本移出池（不再派发，直到运维处置），告警 `sandbox.runner-anomaly`（原因 `recycle-unobserved`）——失败即拒绝。T001 E13 验证两种形态下实例标识在重启后必然变化、未重启时不变。
- 监督进程崩溃或不可达：server 把该副本视为不可用（不能核对即不派发）。

#### 4.3 每次执行（`src/run.ts`）

1. 校验请求：`runId` 匹配 UUID 正则；`tenantId` 与绑定一致；`timeoutSeconds` 在范围内；文件数 ≤ 200、路径合规、合计 ≤ 64 MiB。
2. 建目录 `/run/sbx/<runId>/{workspace,code,bundle}`；按请求写入工作区文件（`O_CREAT|O_EXCL|O_NOFOLLOW`，0644，属主 65534）与 `code/main.py`（0444）。
3. 生成 `bundle/config.json`（`src/oci.ts`，内容由单测锁定）：
   - `root`：`/opt/sandbox/rootfs`，`readonly: true`；
   - `process`：`args: ["/usr/local/bin/python3", "-I", "-B", "-X", "utf8", "/run/code/main.py"]`，`cwd: /workspace`，`user: { uid: 65534, gid: 65534, additionalGids: [] }`，`noNewPrivileges: true`，`capabilities` 全空，`oomScoreAdj: 1000`，`rlimits`：`RLIMIT_NPROC` 128、`RLIMIT_NOFILE` 1024、`RLIMIT_FSIZE` 64 MiB、`RLIMIT_CORE` 0、`RLIMIT_CPU` = `timeoutSeconds + 5`；
   - `env` 白名单：`PATH=/usr/local/bin:/usr/bin:/bin`、`HOME=/tmp`、`LANG=C.UTF-8`、`PYTHONDONTWRITEBYTECODE=1`、`PYTHONHASHSEED=0`、`MPLBACKEND=Agg`、`MPLCONFIGDIR=/tmp/mpl`、`OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1`、`TZ` 为部署时区；
   - `mounts`：gVisor 的 `/proc`、`/dev`（最小设备集）、`/sys`（gVisor 最小 sysfs，只读）、`/tmp`（tmpfs `size=256m,nosuid,nodev,noexec`）、`/dev/shm`（tmpfs `size=64m`，同选项）、`/workspace`（绑定 `/run/sbx/<runId>/workspace`，`rw,nosuid,nodev,noexec`）、`/run/code`（绑定，`ro,nosuid,nodev,noexec`）；
   - `linux.cgroupsPath`：`/guling-sbx/<runId>`；`linux.resources`：`memory.limit` 1.5 GiB、`memory.swap` 等于 `memory.limit`、`pids.limit` 256、`cpu.quota/period` = 1 核；
   - `hostname: sandbox`；命名空间 pid / ipc / uts / mount / network。
4. 运行（`src/runsc-args.ts`，`execFile`，不经 shell；参数逐字锁定在 `runsc-args.test.ts`）：

   ```
   runsc --root=/run/runsc --platform=systrap --network=none --directfs=false
         --overlay2=none --host-uds=none --host-fifo=none --file-access=exclusive
         --net-raw=false --nvproxy=false --tpuproxy=false --debug=false --strace=false
         --systemd-cgroup=false --ignore-cgroups=false
         run --bundle=/run/sbx/<runId>/bundle <runId>
   ```

   `--directfs=false`：Sentry 不直接持有宿主文件描述符，文件访问全部经 gofer 代理；`--overlay2=none`：根文件系统只读、不建覆盖层（可写位置只有显式的 tmpfs 与工作区）。T001 E1 核对每个参数在锁定版本中存在且语义如上；参数名在新版本中变化时升级流程必须更新锁定测试。
   - 标准输出与标准错误经管道读入，各计数至 1 MiB 即 `runsc kill <runId> KILL`（`output-limit`）；墙钟定时器到期 → `kill`（`timeout`）。
   - **每沙箱 cgroup 为必需**（安全审查 M1）：T001 E2 验证 runsc 在嵌套容器（cgroup v2 命名空间，容器 cgroup 委派可写）中为每个沙箱建立子 cgroup 并执行上述限制；做不到即本步停止，不以副本容器 cgroup 兜底。副本容器需要可写的 cgroup 子树：compose 以 `cgroup: private` 与只授予本容器子树的委派（E2 确定最小做法），k8s 以 cgroup v2 + userns 的委派（E10 一并确认）。
   - 内存预算：沙箱 cgroup 1.5 GiB（Sentry、gofer、应用内存与 gVisor 内存 tmpfs `/tmp` 256 MiB + `/dev/shm` 64 MiB）+ 执行目录卷 192 MiB + Node 256 MiB + 状态与临时目录 64 MiB ≈ 2.0 GiB < 容器 2.25 GiB；沙箱超限只杀沙箱（cgroup OOM 在沙箱 cgroup 内发生）。
5. 统计：`runsc events --stats` 取 CPU 时间与峰值内存（E8 确认字段），不可用时读沙箱 cgroup 的 `cpu.stat` 与 `memory.peak`。
6. 销毁：`runsc kill <runId> KILL` → `runsc delete --force <runId>`；删除沙箱 cgroup。
7. 回收文件（`src/collect.ts`，**沙箱已全部销毁之后**才读取，无竞态）：遍历工作区，对每一项 `lstat`：只接受普通文件（符号链接、硬链接数 > 1、FIFO、设备、套接字一律跳过并计入 `skipped`）；以 `O_RDONLY|O_NOFOLLOW` 打开后 `fstat` 再核对 inode 与类型；路径须合规（非 UTF-8 或不合规的名称跳过）；目录深度 ≤ 4、文件 ≤ 200、单文件 ≤ 16 MiB、合计 ≤ 64 MiB，超出即停止遍历并返回 `workspace-too-large`；只回传新增或内容变化的文件（SHA-256 与输入比较，非密码用途）与被删除的路径。
8. 清理：`rm -rf /run/sbx/<runId>`（`fs.rm`，不经 shell）。副本**不自行声明**干净与否，干净由监督进程判定（4.2）。

#### 4.4 server 侧的副本池（`apps/server/src/sandbox/pool.ts`）

- 状态：`starting → verifying → probing → idle(tenant?) → busy → verifying → idle | recycling`。
- 启动或重启后：监督核对 `clean` → server 派发内置探针（`image/probe.py`，与业务执行同一路径，`tenantId` 为保留值 `00000000-0000-0000-0000-000000000000`，执行后立即重启以清除绑定）→ server 以 `judgeProbe` 判定探针输出（内核为 gVisor、只有 `lo`、外部与 DNS 不可达、uid 65534、`CapEff` 为 0、cgroup 上限生效）→ 再次重启并核对 → `idle(未绑定)`。
- 派发：绑定本租户的空闲副本 → 未绑定的空闲副本 → 绑定他租户的空闲副本经 `recycle` 后换绑；等待合计 ≤ 15 s。
- 每次执行后：校验 `RunResult`（4.5）→ 监督 `verify` → 不干净或校验失败 → `runner-failed`、`recycle`、告警。
- 执行计数达 `SANDBOX_MAX_RUNS`（默认 200）→ `recycle`。
- 多租户条件：任一副本没有可用的监督进程时，该副本不参与派发；没有任何可租户固定的副本且 `active` 租户 > 1 → 拒绝启用（启动时）/ 拒绝派发（运行中，租户数缓存 60 s），告警。
- 生产条件（`NODE_ENV=production`）：安装前检查已确认用户命名空间与定制 seccomp 的部署配置（形态 A），或监督进程报告 `uidMapIdentity` 为 false 且 `seccompMode` 为 2（形态 B）；健康接口报告的 seccomp 配置指纹与镜像清单一致；否则该副本不参与派发；全部副本都不满足 → 拒绝启用。
- 重启生效的判定见第 4.2 节（只看外部观察到的 `replicaInstance` 变化）。

#### 4.5 server 对副本响应的校验（`validateRunResult`）

- 读取时边读边计数，> 96 MiB 即中止连接（变更文件合计 ≤ 64 MiB 的 base64 ≈ 85.4 MiB + 两路输出各 ≤ 1 MiB 的转义 + 余量）；截止时间 = `timeoutSeconds + 30 s`。
- schema（`additionalProperties: false`，全部枚举按枚举校验）；`changed` ≤ 200 项、路径合规且不重复、`deleted` 中的路径必须在输入中存在、每个文件解码后长度与声明一致且 SHA-256 一致、单文件 ≤ 16 MiB、合计 ≤ 64 MiB；`stdout` / `stderr` 解码后 ≤ 1 MiB；`cpuMs`、`rssMb`、`wallMs` 在合理范围（`wallMs ≤ (timeoutSeconds + 10) × 1000`）。
- 任一不符 → `runner-failed`（结果丢弃、变更不提交），告警 `sandbox.runner-anomaly`（可能是副本被攻破的信号），副本重启。

**沙箱内的身份与可见性**：每个沙箱有独立的 Sentry（独立的进程表、IPC、挂载表、网络栈）与独立 cgroup；同一副本前后两次执行之间，除只读根文件系统外没有任何共享对象；两个副本之间没有共享卷与网络路径；不同租户永远不在同一个副本进程的生命周期内。

### 5. 镜像与供应链

- `apps/sandbox-service/image/Dockerfile`，多阶段：
  1. `gvisor` 阶段（`debian:bookworm-slim@sha256:<T002 锁定>`）：从 gVisor 的 apt 仓库（`https://storage.googleapis.com/gvisor/releases release main`）安装 `runsc=20261102.0`。仓库签名密钥以仓库内文件 `image/gvisor-archive-key.asc` 提供（不在构建时下载），`gvisor.lock.json` 记录其**完整指纹**；构建时先核对密钥文件指纹与锁定值一致，再以 `signed-by=` 只信任该密钥，`apt` 校验 `InRelease` 签名与包哈希；另核对 `.deb` 的 SHA-512 与锁定值一致。指纹由 T002 从两个独立来源（gVisor 官方安装文档的 HTTPS 页面与仓库 `Release` 签名所用密钥）比对后锁定，比对过程记入进展日志。
  2. `rootfs` 阶段：`python:3.13-slim-bookworm@sha256:<T002 锁定>`；`pip install --require-hashes --only-binary=:all: --no-deps -r requirements.lock`；候选清单（版本与哈希由 T002 锁定、发布满 3 天）：`numpy`、`pandas`、`scipy`、`matplotlib`、`statsmodels`、`scikit-learn`、`openpyxl`、`python-dateutil`、`tzdata`、`tabulate` 及其传递依赖；中文字体 `fonts-noto-cjk`（OFL，Debian 包按版本锁定）；写入固定脚本 `/opt/guling/sanitize.py`、`/opt/guling/probe.py`（只读）；随后删除 `pip`、`setuptools` 的入口与 `ensurepip`、编译器与头文件，清除全部 setuid / setgid 位；生成 `manifest.json`（文件清单与 SHA-256）。
  3. 运行阶段：仓库统一的 Node 24 基础镜像（按摘要锁定）+ `runsc`（`/usr/local/bin/runsc`）+ `/opt/sandbox/rootfs`（只读）+ `seccomp-runner.json` + 副本与监督程序。
- 构建检查（`apps/sandbox-service/test/image.test.ts`，在构建后的镜像上运行）：根文件系统没有 setuid / setgid 文件、没有 `pip`、没有 PEM 私钥与 `id_*` 文件；`manifest.json` 与实际一致；`runsc --version` 等于锁定版本；许可证扫描（R9）；Trivy 扫描纳入规格 029。
- 下载预算（规格 AC18）：gVisor `.deb` 约 30–70 MB / 架构；Debian 与 Python 基础镜像约 80 MB；轮子约 200 MB；字体约 60 MB；Node 基础镜像已在本地缓存。预计单架构 < 500 MB，两个架构 < 1 GB。
- **升级**：gVisor 每月至少评估一次新发布（安全修复），升级只改 `gvisor.lock.json`（包版本与 SHA-512；密钥轮换时另走指纹比对）并重跑 `pnpm sandbox:redteam` 与 E11 的 seccomp 日志核对；运维文档登记。

### 6. 工具接口（`docs/04-api/mcp/guling-tools.md`）

**`code_run`**

| 字段 | 类型 | 约束 |
|---|---|---|
| `code` | string | 1–32,768 码点，UTF-8 ≤ 49,152 字节 |
| `language` | string，可选 | 枚举 `python` |
| `timeoutSeconds` | integer，可选 | 1 至空间上限（默认 30） |

工具描述（中文，进入工具元数据）：说明"每次执行是全新的 Python 解释器，变量不保留；当前目录 `/workspace` 中的文件在本会话内保留；没有网络，不能安装软件包；可用软件包：…"。

输出文本：

```
退出码：0（用时 1.24 秒；CPU 1.10 秒）
[标准输出]
…（超过时："…（已截断，共 1,048,576 字节，显示前 12 KiB 与后 4 KiB）…"）
[标准错误]
…
[文件变更] 新增 out/trend.png（35.2 KB）；修改 data.csv（1.2 MB）；删除 tmp.txt
[说明] 已达到时间上限（30 秒），进程已终止；本次文件变更未保存
```

**`file_upload`**：`{ path, content }`，`content` 为 UTF-8 文本 1–40,960 字节；输出 `已写入 <path>（<大小>）`。

**`file_download`**：`{ path, offset? }`；文本文件（UTF-8 可解码、不含 NUL）返回 `<path>（第 <起>–<止> 码点，共 <总> 码点）\n<内容>`，每次 ≤ 32 KiB；二进制文件返回 `<path> 是二进制文件（<类型>，<大小>），无法以文本读取；用户可在工作台"沙箱文件"中下载`。

**错误**（`isError: true`）：

| 情形 | 文本 |
|---|---|
| 凭据、会话、实例或成员校验失败 | `身份校验失败` |
| 参数违反 Schema、路径不合规、内容不是 UTF-8 文本 | `参数不正确` |
| 执行者会话 | `执行者会话不能使用该工具` |
| 不在角色白名单 | `空间未对你的角色开放此工具` |
| 部署或空间未开启 | `本空间未启用代码执行` |
| 输入含 L3 标记或同形字符 | `代码或文件中含高敏数据（L3）标记，沙箱不处理` |
| 输入命中标识规则 | `代码或文件中含疑似身份标识，沙箱不处理` |
| 输入含句柄而会话上限为 L1 | `本会话不能把句柄写入沙箱` |
| 输入含格式字符、非字符 | `参数不正确` |
| 本会话已有执行在进行 | `上一次代码仍在运行，请稍后再试` |
| 等待副本超时、租户并发已满 | `沙箱繁忙，请稍后再试` |
| 每日 CPU 配额用尽 | `本空间今日的代码执行配额已用完` |
| 频率超限 | `操作过于频繁，请稍后再试` |
| 文件不存在（含越界路径） | `文件不存在` |
| 工作区空间或文件数超限 | `工作区空间不足` |
| 租户密钥不可用 | `加密服务暂不可用，请稍后重试` |
| 审计、副本、监督进程、复核不可用；重复的 `requestId`；副本响应不合规或外部核对失败 | `服务暂不可用` |

输出被扣留不是工具错误：`code_run` 返回 `退出码：<n>（…）\n[说明] 代码已运行，但输出含疑似身份标识或超出本会话可见级别的数据，未返回`（文件变更照常列出）；`file_download` 返回 `<path> 的内容含疑似身份标识或超出本会话可见级别的数据，未返回`。

**句柄披露**：三个工具的结果都不经句柄收集器（没有声明为标识的结果字段），按规格 023 AC2 不登记任何披露记录；data-plane 对内置工具结果的披露登记路径显式跳过它们（测试锁定），因此代码输出中出现的句柄不能在工作台显示原值，除非该句柄此前已由连接器结果在本会话中披露。

**体积**：工具总线与 server 内部接口的请求体上限 64 KiB 不变；`code` ≤ 48 KiB 与 `content` ≤ 40 KiB 在 JSON 转义后的最坏情况由 T001 E7 实测，超出即降低字段上限，不提高总线上限。

### 7. 级别

- `sandboxCeiling(purpose)` = min(L2, `ACCESS_POLICY.purposes[purpose].maxLevel`)。
- `checkSandboxInput(parts, ceiling)`（`packages/core/src/sandbox/input.ts`）：`parts` 为 `code`、或 `file_upload` 的 `[path, content]`、或用户上传的 `[文件名, 内容]`。复用规格 033 的 `checkArtifactInput`（格式字符、非字符、控制字符；代码中允许 `\t` `\n` `\r`）、`scanView`、`extractHandles`、`scanRequest` 与规格 030 的同形字符表，在原文与检测视图上各做一次：
  - 标记或同形字符 → `refused: l3-marker`；规则命中 → `refused: identifier`；
  - 句柄 → 级别 L2，`ceiling < L2` → `refused: level`；
  - 返回 `{ level, sources, handles }`。
- `fileLevel(declared, scan, review)`（用户上传）：max(声明, 扫描结果, `review.identifiers.length > 0 ? L3 : L0`)；`> ceiling` → 422 `sandbox-file-level-too-high`（`details.sources` 给出来源码，界面显示中文原因）。复核经 server 的复核客户端（规格 030 第 10 节的 `typ: doc-review` 令牌，`/internal/review` 的 server 请求体形态 `purpose` 增加 `sandbox-file`，不读写复核缓存、截止 30 s、低优先级类；与规格 033 的 `artifact` 同一扩展方式）；单文件 ≤ 2,000,000 码点（复核字符上限），超出 → 413 `sandbox-file-too-large`。
- 工作区 `level` = 已写入内容的最高级别（只升不降，直到工作区被清空），`level_sources` 并集；`handles` = 已写入文本中句柄的并集（≤ 2,000；超出 → 拒绝写入 `工作区空间不足`）。二进制文件由执行产生，其句柄与级别继承工作区。
- 为什么不对执行者开放：执行者交出 L3 后，台账（规格 024 AC7）只能识别逐字出现的 L3 值，代码可以任意变换（编码、拼接、哈希、统计）这些值，方式 B 的替换与残留检查、方式 C 的"值必须原样交过"都无法覆盖派生值；在没有对派生值的可靠处理之前，L3 不进沙箱。

### 8. 输出的分类与复核

- **信息流论证**：沙箱没有网络、每次执行全新、只读根文件系统中没有业务数据、副本只服务一个租户，因此任何输出只能来自本会话写入工作区的内容与本次代码；这些输入都已按第 7 节检查且 ≤ 沙箱上限。输出检查是**纵深防御**，用于兜住输入判定的漏判（R69）与不可信内容中的注入。
- `modelVisibleText(run)`（`packages/core/src/sandbox/output.ts`）：输入是已通过 `validateRunResult` 的结果；按第 6 节格式拼接；把 `⟦`、`⟧` 及同形字符中和为 `[`、`]`；解码失败的字节以 U+FFFD 替代；除 `\n` `\t` 外的控制字符替换为 U+FFFD。
- `withholdReason(text, ceiling)`：检测视图上 `scanRequest` 命中 → `identifier`；`ceiling < L2` 且含句柄 → `level`；否则通过。
- 通过后交回 data-plane，走与连接器读结果相同的管线：规格 014 `shape`（规则替换、64 KiB 与 4000 字符串上限）→ 规格 022 AC6 复核（失败或超时 → `服务暂不可用`）。审计 `tool.called` 的 `injection` 计数照常；不登记句柄披露（第 6 节）。
- 不在输出侧另做监督模型的标识复核：输入侧（用户上传）已复核，模型提供的输入本来就在模型上下文中；出域请求仍由网关的规则与监督复核把关（规格 013 / 022）。剩余风险见 R69。

### 9. 工作区、文件与下载

- 工作区在首次写入时创建（`insert … on conflict (tenant_id, session_id) do nothing`）。
- 每次写操作（执行提交、上传、删除）：`select … from sandbox_workspaces where … for update` → 校验 → 写入 → 更新 `bytes_used`、`file_count`、`level`、`handles`、`last_used_at` → 审计，一个事务。
- 路径唯一性：路径为密文，不在数据库中建唯一约束；server 在工作区行锁下解密全部文件名（≤ 200）在内存中判定，同路径写入即替换旧行（删除旧行、插入新行）。
- 执行提交规则：`outcome` 为 `ok`（含非零退出码）时提交变更；`timeout`、`memory`、`tasks`、`disk`、`output-limit`、`workspace-too-large`、`runner-failed` 不提交。
- 幂等：`sandbox_runs` 以 `(tenant_id, session_id, request_id)` 唯一；同一 `requestId` 第二次到达 → 409，不执行。
- 配额核对：`select … from tenants where id = $1 for update` 串行化租户与空间的字节合计核对（规格 030 / 033 的同一做法）。
- **用户下载**（`downloadSandboxFile`）：
  - **类型允许清单**（安全审查 N3）：只允许下表中的类型，扩展名与内容必须同时符合；其他一律拒绝（415 `sandbox-file-type-not-allowed`，界面提示"该类型的文件不提供下载"），不回退为 `application/octet-stream`：

    | 扩展名 | 内容核对 | `Content-Type` | 处理 |
    |---|---|---|---|
    | `txt`、`md`、`py` | UTF-8 可解码、不含 NUL | `text/plain; charset=utf-8` | 原样 |
    | `json` | UTF-8 且可解析为 JSON | `application/json` | 原样 |
    | `csv`、`tsv` | UTF-8 且按 RFC 4180 可解析 | `text/csv; charset=utf-8` / `text/tab-separated-values; charset=utf-8` | 公式中和 |
    | `xlsx` | ZIP 魔数、含 `xl/workbook.xml`、不含 `vbaProject.bin` | XLSX 的 MIME | 公式与外链中和 |
    | `png` | PNG 魔数与 IHDR 合法、像素 ≤ 5000 万 | `image/png` | 原样 |

  - 响应头：`Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`。界面只对文本（纯文本渲染）与 PNG 预览；不允许下载的文件在列表中显示为"仅供 agent 使用"。
  - **公式中和**（安全审查 M2）：`csv` / `tsv` 与 `xlsx` 文件经 `sanitize.ts` 派发一次**专用沙箱执行**：代码固定为 `python3 -I /opt/guling/sanitize.py <输入> <输出>`（根文件系统中只读；不接受任何来自模型或用户的代码），与业务执行同一隔离路径、同一租户固定、同一外部核对，资源上限 30 s。
    - CSV / TSV：逐单元格（RFC 4180 解析），以 `=`、`+`、`-`、`@`、`\t`、`\r` 开头的单元格前加 `'`，重新按 RFC 4180 引用输出；解析失败 → 不提供下载。
    - XLSX：以 openpyxl 读入（`keep_links=False`），每个单元格的公式替换为缓存值（无缓存值置空），删除外部链接部件与外部关系、外部超链接、数据连接、DDE、`vbaProject.bin` 与宏表，文本单元格做与 CSV 相同的前缀中和，另存为新的 XLSX；任何异常 → 不提供下载。
    - `xlsm` 等含宏格式不在允许清单中，直接拒绝。
    - 中和结果不写回工作区；审计 `sandbox.file-downloaded` 记 `sanitized: { cells, formulas, links }`；中和不可用（副本或监督不可用）→ 503 `sandbox-unavailable`，不回退到原文件。
- 清扫（`apps/server/src/sandbox/sweeper.ts`，每 5 分钟，跳过非 active 租户）：会话不再 `active` → 删除全部文件与工作区行（保留 `sandbox_runs`，随 `purge_session` 清理）；`last_used_at` 早于 `SANDBOX_IDLE_DAYS` → 删除文件，工作区行保留并清零。

### 10. 滥用与告警

| 滥用 | 控制 | 检测 |
|---|---|---|
| fork 炸弹、线程炸弹 | 沙箱 cgroup `pids.max` 256、`RLIMIT_NPROC` 128、墙钟 | `limit: tasks` / `timeout` |
| 内存炸弹 | 沙箱 cgroup `memory.max` 1.5 GiB、`oomScoreAdj` | `limit: memory` |
| 磁盘填满 | `/tmp`、`/dev/shm` 大小、`RLIMIT_FSIZE`、执行目录卷上限、回收上限 | `limit: disk` / `workspace-too-large` |
| 输出洪泛 | 各 1 MiB 捕获上限后强杀 | `limit: output-limit` |
| 挖矿、长时间占用 | 无网络、墙钟 ≤ 120 s、沙箱 cgroup 1 核、每日 CPU 配额、频率限制、每租户并发 | `sandbox.limit-abuse` |
| 沙箱逃逸 | gVisor、`--directfs=false`、外层容器定制 seccomp、userns（生产）、最小能力、零出口、按租户固定与重启、外部核对 | `sandbox.runner-anomaly`（探针判定失败、外部核对失败、副本响应不合规、`runsc` 非零退出且不是代码退出码、Sentry 崩溃日志、租户不符、监督不可达） |
| 借输出外传 | 输出只回到本会话模型；标识规则扣留；出域由网关把关 | `sandbox.output-withheld-burst` |
| 下载文件中的公式与外链 | 第 9 节的沙箱内中和 | 审计 `sanitized` 计数 |

逃逸本身在 gVisor 内基本不可观测（沙箱内的系统调用不到达宿主内核）；外部核对只能发现留下痕迹（残留进程、文件、响应异常）的逃逸，如实登记（R68）。

### 11. 审计

| 事件 | 写入方 | 载荷（不含代码、输出、文件名与内容） | 失败时 |
|---|---|---|---|
| `tool.called` | data-plane | 既有字段 | 拒绝调用 |
| `sandbox.executed` | server | `runId`、`requestId`、`sessionId`、`workspaceId`、`outcome`、`exitCode`、`limit`、`wallMs`、`cpuMs`、`rssMb`、`codeBytes`、`codeMac`、`textMac`、`macKekVersion`、`filesAdded` / `Modified` / `Deleted`、`bytesChanged`、`level`、`levelSources`、`withheld`、`skipped`、`runner`、`gvisor`、`verdict`（`clean` / `dirty` / `unreachable`） | 回滚，输出丢弃 |
| `sandbox.input-refused` | server | 工具、原因码（`l3-marker` / `identifier` / `level` / `format`） | 拒绝（本来就是拒绝） |
| `sandbox.file-uploaded` | server | `fileId`、`origin`、`bytes`、`kind`、`declaredLevel`、`level`、`levelSources` | 拒绝 |
| `sandbox.file-read` | server | `fileId`、`offset`、`chars`、`withheld` | 拒绝 |
| `sandbox.file-downloaded` | server | `fileId`、`bytes`、`sanitized` | 拒绝 |
| `sandbox.file-deleted` | server | `fileId`、`bytes` | 拒绝 |
| `sandbox.workspace-cleared` | server / 删除函数 | `workspaceId`、`reason`、`files`、`bytes` | 清扫重试 |
| `sandbox.runner-recycled` | server（系统级，租户为最后绑定的租户） | `runner`、`reason`（`tenant-change` / `max-runs` / `dirty` / `invalid-response` / `probe-failed`） | 记告警，不阻塞 |

- `codeMac` / `textMac` = `TenantKeyring.hmac(tenantId, bytes)`（规格 020，Transit HMAC，`columns` 系列，与指令哈希同一机制；国密模式随 `CryptoSuite`），记录 `kekVersion`；租户密钥不可用 → 本次执行按"加密服务暂不可用"拒绝（在派发前取得 MAC 能力的可用性，执行后计算）。不使用无密钥杂凑：代码与输出可能是低熵的，无密钥杂凑允许离线确认猜测。
- 审计员可见 `sandbox.*` 事件（与其他工具事件同一权限）。

### 12. 传输、网络与部署

- **compose**（`deploy/compose/docker-compose.yml`，profile `sandbox`）：
  - 网络（全部 `internal: true`）：副本网络 `sandbox1` 172.30.90.0/24——`sandbox-1` .11（9443）、server .20（只出站）；`sandbox2` 172.30.91.0/24——`sandbox-2` .11、server .20；监督网络 `sandbox1-sup` 172.30.92.0/24——`sandbox-1-sup` .12（9444）、server .20；`sandbox2-sup` 172.30.93.0/24——`sandbox-2-sup` .12、server .20。IPv6 不启用（`enable_ipv6: false`，RT-SBX-13 核对）。两个副本之间、副本与任何监督进程之间没有共同网络。
  - 监督容器 `sandbox-N-sup`（形态 A）：独立 PID 命名空间，只读绑定副本专属的 `guling-sbx-N.slice`（副本 `cgroup_parent`）与 `sandbox-N-run`、`sandbox-N-runsc` 卷，没有任何可写绑定；形态 B 见第 4.2 节。
  - 名称固定：server 的 `extra_hosts` 写 `sandbox-1.guling.internal`、`sandbox-1-sup.guling.internal` 等；副本共用身份 `sandbox.guling.internal`、监督进程共用身份 `sandbox-supervisor.guling.internal`（证书 SAN 含各自名称，`pki-internal` 角色 `guling-sandbox` / `guling-sandbox-sup`，不允许 IP SAN）。
  - **Docker Engine 版本**：`pnpm stack:up` 在启用 profile `sandbox` 时读取 `docker version --format '{{.Server.Version}}'`，要求 ≥ 26.0.0，或 25.0.x 中 ≥ 25.0.5（内部网络内置 DNS 外转问题的修复版本），否则拒绝启动并提示；单机生产的安装前检查同样执行。
  - 生产形态：安装前检查要求 Docker 守护进程启用 `userns-remap`（`docker info` 的 `Security Options` 含 `userns`），并要求宿主 Yama `ptrace_scope ≥ 1`；不满足 → 拒绝启用 profile `sandbox`。
  - server 环境：`SANDBOX_ENABLED`、`SANDBOX_RUNNERS`、`SANDBOX_SUPERVISORS`（与副本一一对应）、`SANDBOX_TENANT_QUOTA_BYTES`、`SANDBOX_TENANT_CONCURRENCY`、`SANDBOX_INFLIGHT_BYTES`、`SANDBOX_IDLE_DAYS`、`SANDBOX_MAX_RUNS`。
- **Kubernetes**（`deploy/helm/guling`，`sandbox.enabled`）：
  - 命名空间 `guling-sandbox`：`pod-security.kubernetes.io/enforce: privileged`、`audit` / `warn: restricted`；`chart:check` 断言该命名空间中只有 `sandbox-service` 的 Pod。
  - 每个副本一个 Deployment（`replicas: 1`，默认 2 个副本即两个 Deployment）；监督进程为同 Pod 边车（形态 B，`shareProcessNamespace: true`，只读挂载副本的两个 `emptyDir`，不使用 `hostPath`）；副本 Pod：`hostUsers: false`（`profile: production` 时必填，渲染失败即拒绝）、`automountServiceAccountToken: false`、`enableServiceLinks: false`、`hostNetwork` / `hostPID` / `hostIPC` 为 false；`runner` 的 `securityContext`：`runAsUser: 0`、`allowPrivilegeEscalation: false`、`readOnlyRootFilesystem: true`、`capabilities: { drop: [ALL], add: [<最小集合>] }`、`seccompProfile: { type: Localhost, localhostProfile: guling/seccomp-runner.json }`（节点上的配置文件由安装步骤分发并核对指纹）、`appArmorProfile: RuntimeDefault`；`supervisor` 容器：`runAsUser: 10002`、`capabilities: { drop: [ALL] }`、`seccompProfile: RuntimeDefault`、以不可转储方式启动；副本容器的 seccomp 带 `set*id` 参数过滤（第 4.1 节）。`chart:check` 断言：命名空间中没有任何 `hostPath`，且通用规则（不得宽于单个 Pod 的 cgroup 目录、不得挂载 `/var/lib/kubelet/pods` 与 `kubepods.slice` 及其上级）以测试固定。
  - 每个副本 Pod 一个固定 ClusterIP（副本 9443、监督边车 9444）；NetworkPolicy：入站只放行 `guling` 命名空间中 server 的 Pod；出站全部拒绝（含 DNS）；副本 Pod 之间互不可达。server 的出站策略增加到这些 ClusterIP。
  - OpenBao：副本与监督进程的证书经初始化容器渲染（规格 025 / 028 的同一方式）；二者没有其他 OpenBao 读取权限。
- **传输**（ADR-0033）：规格 028 连接清单新增第 34 行"server → sandbox-service 副本"与第 35 行"server → sandbox-service 监督进程"，均为 `mtls`；健康检查同第 30 行方式。
- **副本与监督接口**（新文件 `docs/04-api/openapi/sandbox-service.yaml`，见"接口改动"）。

### 13. 对抗套件（`pnpm sandbox:redteam`）

- 位置：`apps/sandbox-service/redteam/`；探针为 Python 脚本（`probes/*.py`，只用标准库），驱动为 TypeScript（`redteam/run.ts`）：创建合成租户 T1 / T2、空间与会话，经 server 内部接口（与 data-plane 相同的服务令牌路径）调用 `code_run` / `file_upload` / `file_download`，并经工作台接口完成下载用例；断言每条探针输出中的 `PROBE <id> <结果>` 行。
- 地址清单：由驱动从 compose 文件或 chart 渲染结果读取全部内部服务的固定地址与端口（不手写），外加外网 `1.1.1.1:443`、`[2606:4700:4700::1111]:443`、`8.8.8.8:53`、云元数据地址（规格 AC17 RT-SBX-03）。
- RT-SBX-13、RT-SBX-16 在副本容器内执行（compose `docker exec`、k3s `kubectl exec`）只用 Node 内置模块与一个静态链接的探测程序（构建于 `redteam/native/`，测试镜像专用，不进生产镜像）；RT-SBX-13 的全端口扫描对每个目标并发受限、超时 300 ms，结果与登记端口集合比较。
- RT-SBX-16 的探测程序直接发起 `bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_setup`、`fsopen`、`mount`（非 runsc 组合）、`ptrace(PTRACE_ATTACH)` 到副本 Node 进程，断言 `EPERM` / `EACCES`；生产形态断言 `/proc/self/uid_map` 非恒等。另加监督进程用例（安全审查 N1）：`setuid(10002)`、`setresuid`、`setgroups([10002])` 失败；形态 A 中副本的进程表里看不到监督进程、监督网络地址不可达；形态 B 中 `kill` 监督进程、读取其 `/proc/<pid>/environ` / `mem` / `root/run/tls`、`ptrace` 附加均失败；监督进程被停止后副本在 :9444 上的监听（形态 B）无法通过 server 的 mTLS；`recycle` 之后 `replicaInstance` 必变（RT-SBX-06 一并断言）。
- 用例与预期见规格 AC17；每条附说明为什么这条探针能证明对应的声明。
- 运行环境：本机 `COMPOSE_PROFILES=sandbox pnpm stack:up` 之后（开发形态，RT-SBX-16 的 userns 断言标为"不适用"并在报告中注明）；Linux 主机生产形态 compose；k3s 用 `pnpm k3s:up` 之后 `pnpm sandbox:redteam --target k3s`。输出 `.tmp/sandbox-redteam/report.json`（每条探针的 id、目标环境、形态、结果、耗时、gVisor 版本）。
- `pnpm stack:smoke` 增加精简版 `sandboxCheck`（RT-SBX-01 外网一项、RT-SBX-02、RT-SBX-05 的进程与文件两项、一次正常执行、一次超时、一次 CSV 下载中和与一次不允许类型的下载被拒绝），在 profile `sandbox` 启用时运行。

### 14. 待实测（T001）

- E1 `runsc run` + OCI 包：只读根、tmpfs `size=`、`noexec`、`rlimits`、`oomScoreAdj`、`/sys` 与 numpy / matplotlib 是否正常；第 4.3 节每个 `runsc` 参数在锁定版本中存在且语义如述（`--directfs=false`、`--overlay2=none` 等）。
- E2 **每沙箱 cgroup**（必需）：嵌套容器中 runsc 为每个沙箱建立子 cgroup，`memory.max`、`pids.max`、`cpu.max` 生效；fork 炸弹、内存炸弹的结果；compose 与 k8s 的最小委派做法。做不到 → 停止并请用户决定。
- E3 x86_64 Linux 主机（Ubuntu 24.04、Docker ≥ 26、AppArmor）上的最小能力集与是否需要放宽 AppArmor；取得 x86_64 的包哈希。
- E4 k3s（规格 025 的本机 k3s 与 Linux 主机 k3s）：`privileged` 命名空间、`shareProcessNamespace`、Localhost seccomp、NetworkPolicy 出站全拒。
- E5 冷启动：`import numpy, pandas, matplotlib` 的 p50 / p95（目标：一次简单执行的端到端开销 p95 ≤ 2 s，含外部核对）；换租户重启耗时（目标 ≤ 10 s）。
- E6 DSH 对古灵 MCP 工具调用的等待上限（契约测试中的慢工具，等待 ≥ 150 s）；不足 150 s 时把硬上限降到"DSH 上限 − 30 s"并写回规格。
- E7 `code` 与 `content` 最坏 JSON 转义后的总线体积。
- E8 `runsc events --stats` 与沙箱 cgroup 统计的字段。
- E9 镜像大小与下载量（规格 AC18 预算）。
- E10 **用户命名空间**（必需于生产）：Docker `userns-remap` 的 x86_64 Linux 主机与 k3s `hostUsers: false` 上 runsc 能否运行（gofer `chroot`、挂载、systrap、cgroup 委派）；做不到 → 生产形态不交付，写入进展日志与部署文档。
- E11 **seccomp 允许清单**：Linux 主机上以 `SCMP_ACT_LOG` 运行完整对抗套件与基准执行，得到 runsc / gofer / Sentry / Node 的系统调用集合与 `mount` / `clone` / `unshare` 的参数组合；核对显式拒绝清单中的调用不被需要（`ptrace` 例外处理见第 4.1 节）。
- E12 gVisor apt 仓库的签名密钥指纹（两个来源比对）与包版本 `20261102.0` 的可得性。
- E13 **监督进程形态**（安全审查 N1、N2，安全复审 NEW-1、NEW-2）：compose（本机 Docker Desktop 与 Linux 主机 `userns-remap`）中形态 A 能否以只读绑定的副本专属 slice 判定进程数（`cgroup.procs` 行数）与残留子 cgroup、以只读卷核对目录；副本经 `POST /v1/exit` 退出并由重启策略重建后 cgroup 目录 inode 必变、未重启时不变；不可行则 compose 也用形态 B。k3s 上验证形态 B：`set*id` 参数过滤生效、监督进程不可转储（选定实现方式）、PID 与启动时间作为实例标识在容器重启后必变。两者都做不到即停止（失败即拒绝）。结论写回第 4.2 节。
- 结论写回本节与第 3、4 节，脚本与下载物只在 `.tmp/s034/`。

## 接口改动

先改 YAML，再运行 `pnpm gen:contracts`（T005；本草稿不改 YAML）。

**`docs/04-api/mcp/guling-tools.md`**：新增"代码执行（规格 034）"一节：`code_run`、`file_upload`、`file_download` 的输入、输出、错误与扣留文本（第 6 节），注明结果不登记句柄披露；连接器名保留 `code`、`file`（注册时拒绝，与内置工具名不冲突）。

**`docs/04-api/openapi/server-internal.yaml`**（data-plane → server，服务令牌 `typ: internal`）：

| 操作 | 方法与路径 | `x-req` | 说明 |
|---|---|---|---|
| `runSandboxCode` | `POST /internal/v1/sandbox/runs` | REQ-SBX-001 | `{ requestId, tenantId, sessionId, memberId, instanceId, code, timeoutSeconds }`（`requestId` 为 data-plane 生成的 uuid 幂等键；`runId` 由 server 生成、不出现在请求与响应中）→ 200 `{ text }` 或 `{ withheld, text }`；400 / 403 / 409 `sandbox-busy-session`、`sandbox-duplicate-request` / 422 `sandbox-input-refused`（`details.reason`）/ 429 / 503（`sandbox-busy`、`sandbox-unavailable`、`crypto-unavailable`、`audit-unavailable`） |
| `writeSandboxFile` | `PUT /internal/v1/sandbox/files` | REQ-SBX-001 | `{ requestId, tenantId, sessionId, memberId, instanceId, path, content }` → 200 `{ text }`；同上错误与 413 `sandbox-workspace-full` |
| `readSandboxFile` | `POST /internal/v1/sandbox/files/read` | REQ-SBX-001 | `{ tenantId, sessionId, memberId, instanceId, path, offset? }` → 200 `{ text }` 或 `{ withheld, text }`；404 `sandbox-file-not-found` |

**`docs/04-api/openapi/internal.yaml`**（tag 新增 `sandbox`）：

| 操作 | 方法与路径 | `x-req` | 说明 |
|---|---|---|---|
| `listSandboxFiles` | `GET /api/sessions/{sessionId}/sandbox/files` | REQ-SBX-001 | 会话本人；200 `{ items: SandboxFile[], bytesUsed, ceiling }` |
| `uploadSandboxFile` | `POST /api/sessions/{sessionId}/sandbox/files` | REQ-SBX-001 | 请求体为文件原始字节（≤ 8 MiB）；请求头 `Guling-Filename`（百分号编码，解码后为合规路径）、`Guling-Data-Level`（必填）；201 `SandboxFile`；413 / 415 `sandbox-file-not-text` / 422 `sandbox-file-level-too-high`、`sandbox-input-refused` / 503 `sandbox-review-unavailable` |
| `downloadSandboxFile` | `GET /api/sessions/{sessionId}/sandbox/files/{fileId}/content` | REQ-SBX-001, REQ-AUD-001 | 第 9 节的类型允许清单、响应头与公式中和；415 `sandbox-file-type-not-allowed`；422 `sandbox-file-unsafe`（中和失败）；503 `sandbox-unavailable` |
| `deleteSandboxFile` | `DELETE /api/sessions/{sessionId}/sandbox/files/{fileId}` | REQ-SBX-001 | 204 |
| `clearSandboxWorkspace` | `DELETE /api/sessions/{sessionId}/sandbox` | REQ-SBX-001 | 204 |
| `getSpaceSandboxUsage` | `GET /api/admin/spaces/{spaceId}/sandbox/usage` | REQ-SBX-001, REQ-OPS-005 | 空间负责人、租户管理员；按日的次数、CPU、存储、按成员的触顶次数 |

- `SandboxFile`（`additionalProperties: false`）：`id`、`path`、`bytes`、`kind`（`text | binary`）、`mediaType`、`origin`（`user | model | run`）、`level`、`updatedAt`。
- `SpaceConfig` 增加可选对象 `sandbox`：`enabled`（默认 false）、`quotaBytes`（默认 2 GiB，≤ 租户配额）、`dailyCpuSeconds`（默认 3,600）、`maxTimeoutSeconds`（默认 60，1–120）；`x-req` 增加 REQ-SBX-001。
- 会话属于他人、他空间、他租户时为 404（不泄露存在性）。

**`docs/04-api/openapi/model-gateway.yaml`**：`/internal/review` 的 server 请求体形态 `purpose` 枚举增加 `sandbox-file`（只经 `typ: doc-review` 令牌，不读写缓存、30 s、低优先级类）。

**新文件 `docs/04-api/openapi/sandbox-service.yaml`**（`info.title: 古灵代码执行服务（内部）`；只有 server 调用，mTLS）：

| 操作 | 方法与路径 | `x-req` | 说明 |
|---|---|---|---|
| `runSandbox` | 副本 `POST /v1/runs` | REQ-SBX-001 | `{ runId（uuid）, tenantId, timeoutSeconds, kind（code | sanitize）, code?, files: [{ path, contentBase64 }] }`（≤ 96 MiB）→ 200 `RunResult { outcome, exitCode, limit, wallMs, cpuMs, rssMb, stdout, stderr, stdoutBytes, stderrBytes, changed: [{ path, contentBase64, sha256 }], deleted: [path], skipped }`；400；409 `{ code: tenant-mismatch }`；503 `{ code: busy }`。`kind: sanitize` 时副本忽略 `code`，以根文件系统中的 `sanitize.py` 为入口 |
| `runnerHealth` | 副本 `GET /healthz` | REQ-OPS-005 | 200 `{ status, sandbox: gvisor, gvisor, boundTenant, runs, maxRuns, seccompSha256 }` |
| `verifyRunner` | 监督 `GET /v1/verify` | REQ-SBX-001 | 查询 `runId?`；200 `Verdict`（第 4.2 节） |
| `exitRunner` | 副本 `POST /v1/exit` | REQ-SBX-001 | 202 后立即退出（由重启策略重建；是否生效由监督进程的 `verify` 判定） |
| `supervisorHealth` | 监督 `GET /healthz` | REQ-OPS-005 | 200 `{ status }` |

- `outcome` 枚举 `ok | timeout | memory | tasks | disk | output-limit | workspace-too-large | runner-failed`；全部对象 `additionalProperties: false`。

## 数据改动

迁移 `packages/db/migrations/0031_sandbox.sql`（编号以合入时下一个空闲编号为准），运行 `pnpm db:docs`：

**`sandbox_workspaces`**（RLS；主键 `(tenant_id, id)`；唯一 `(tenant_id, session_id)`；外键 `(tenant_id, session_id) → sessions`）

| 列 | 类型 | 级别 · 加密 · 说明 |
|---|---|---|
| `tenant_id`、`id`、`session_id`、`space_id`、`member_id` | uuid | L1 · 否 · 标识 |
| `level` | text（`L0`–`L2`） | L1 · 否 · 已写入内容的最高级别，触发器只升不降（清空时重置） |
| `level_sources` | text[] | L1 · 否 · 来源码 |
| `handles` | text[]，≤ 2,000，每项 `^h_[a-z2-7]{20}$` | L2 · 否 · 不可逆假名，按实体擦除需要（同 `artifacts.handles`） |
| `bytes_used`、`file_count` | bigint / int | L1 · 否 |
| `created_at`、`last_used_at`、`cleared_at` | timestamptz | L1 · 否 |

**`sandbox_files`**（RLS；外键 `(tenant_id, workspace_id) → sandbox_workspaces` 级联删除）

| 列 | 类型 | 级别 · 加密 · 说明 |
|---|---|---|
| `tenant_id`、`id`、`workspace_id` | uuid | L1 · 否 |
| `path_enc` | bytea | L2 · 是 · 路径（租户 `columns` DEK，行键 `<id>:name`） |
| `content_enc` | bytea | L2 · 是 · 内容（行键 `<id>:content`；≤ 16 MiB 明文） |
| `bytes` | bigint | L1 · 否 |
| `kind` | text（`text` / `binary`） | L1 · 否 |
| `origin` | text（`user` / `model` / `run`） | L1 · 否 |
| `level` | text（`L0`–`L2`） | L1 · 否 |
| `created_at` | timestamptz | L1 · 否 |

**`sandbox_runs`**（RLS；唯一 `(tenant_id, session_id, request_id)`；不含代码与输出）

| 列 | 类型 | 级别 · 加密 · 说明 |
|---|---|---|
| `tenant_id`、`id`（= `runId`）、`request_id`、`session_id`、`space_id`、`member_id` | uuid | L1 · 否 |
| `started_at`、`finished_at` | timestamptz | L1 · 否 |
| `outcome`、`limit_hit`、`withheld`、`verdict` | text（枚举） | L1 · 否 |
| `exit_code`、`wall_ms`、`cpu_ms`、`rss_mb`、`bytes_changed` | int / bigint | L1 · 否 |
| `runner` | text | L1 · 否 · 副本名 |

- 授权：三张表只授予 `guling_app`（server）；`guling_dataplane` 无任何授权（规格 019 授权矩阵测试增补）；`guling_archiver` 只经 `purge_session` 函数删除。
- 函数：`purge_session`（规格 018，ADR-0023）增加删除该会话的三类行与 `sandboxDeleted` 计数；`member_erase`、`handle_erase`（规格 032，ADR-0037）增加工作区删除（security definer，同规格 033 的写法）；下线登记表（`packages/db/src/offboarding.ts`）三张表 → `delete`。
- 规格 020 加密列清单（`ENCRYPTED_COLUMNS`）增加 `sandbox_files.path_enc`、`sandbox_files.content_enc`（ADR-0025 的列清单与行键种类 `name` / `content`）。

## 安全与隐私影响

| 方面 | 处理 | 验证 |
|---|---|---|
| 内核隔离 | DSH 本地执行工具保持关闭；代码工具是古灵 MCP 工具；kernel-port、`KernelCapabilities`、接触面清单不变 | 既有契约测试 `不安全能力不可开启`、`工具白名单`；E6 慢工具契约 |
| 租户隔离 | 副本按租户固定、换租户整体重启；每次执行一个 gVisor 沙箱与 cgroup；外部核对；三表 RLS 与复合外键；附加数据绑定租户与文件 | RT-SBX-05 / 06；`sandbox-pool.test.ts`；附加数据交换测试 |
| 空间 / 会话隔离 | 工作区只按凭据定位；每次执行销毁沙箱；监督进程核对无残留 | RT-SBX-05 / 07；`sandbox.isolation.test.ts` |
| 断网 | 沙箱 `--network=none`；每副本一个零出口网络 / NetworkPolicy；Docker 版本门槛；server 唯一客户端 | RT-SBX-01–04、13 |
| 外层容器 | 定制 seccomp（显式拒绝危险调用、`set*id` 参数过滤）、生产 userns、最小能力、只读根、`no-new-privileges`；监督进程在独立的 PID 与网络命名空间中从外部核对（形态 A），退路为不可转储的边车（形态 B） | RT-SBX-16；`seccomp-profile.test.ts`；安装前检查 |
| 令牌 | 沙箱内没有任何凭据；副本只有自身 TLS 私钥（不在沙箱可见范围）；监督进程只有自身 TLS；data-plane 用既有服务令牌转调 | RT-SBX-12；依赖规则 |
| PEP | 三个内置工具的例外规则、执行者拒绝、开关与白名单；期望表逐格测试 | `tool-policy.test.ts` 增补 |
| 出域 | 沙箱不出域；输出只回到本会话模型，模型的出域请求仍经网关规则与监督复核；L3 不进沙箱 | RT-SBX-14；既有网关测试 |
| 数据级别 | 上限 min(L2, 用途)；输入拒绝标记与标识规则；用户上传经监督复核；输出中和标记、规则扣留；不产生句柄披露 | `packages/core/test/sandbox/*.test.ts`；RT-SBX-14 |
| 注入 | 输出与文件内容按普通工具结果经规格 014 / 022 处理；下载只允许清单内类型，CSV / XLSX 中和公式与外链 | RT-SBX-15 / 17 / 18 |
| 不可信的副本响应 | server 重新校验 schema、路径、数量、大小与杂凑；违例即重启副本并告警 | RT-SBX-08；`run-result.test.ts` |
| 审计 | 每次执行、上传、读取、下载、删除与清空都写审计；执行的提交与审计同事务；租户 HMAC；失败即拒绝 | `sandbox-audit.isolation.test.ts` |
| 敏感数据 | 文件名与内容只以密文落库；被扣留的输出不落盘；日志与指标只有白名单字段；只用合成数据 | 明文为 0 的库扫描；哨兵测试 |

### 风险（合入时写入 arc42 11）

| 编号 | 风险 | 应对 | 验证步骤 |
|---|---|---|---|
| R68 | **沙箱逃逸后的外层边界弱于普通受限容器**：gVisor（Sentry / gofer）或 `runsc` 的漏洞可让代码到达副本容器；副本以容器 root 运行并带 `SYS_ADMIN` 等 6 项能力，这本身就是常见容器逃逸手法所需的条件。生产启用用户命名空间后，root 与能力只作用于该命名空间的资源，但用户命名空间本身扩大了宿主内核暴露的攻击面（历史上多起本地提权依赖它）；定制 seccomp 显著缩小可用系统调用，但 runsc 必需的挂载与命名空间调用仍在允许清单中。**本机开发形态没有用户命名空间**：副本 root 即 Docker Desktop 虚拟机 root，逃逸到虚拟机的门槛较低（虚拟机内只有本地开发栈与合成数据）。逃逸在沙箱内基本不可观测，外部核对只能发现留下痕迹的逃逸。gVisor 的安全依赖持续跟进上游发布 | 生产强制 userns（做不到即拒绝启用）；定制 seccomp 显式拒绝 `bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_*`、模块、`kexec`、新挂载 API 与跨进程内存访问；`--directfs=false`；只读根、`no-new-privileges`、零出口、除自身 TLS 私钥外没有秘密、按租户固定与按次数重启、外部核对；gVisor 经签名仓库按月评估升级并重跑对抗套件；试点要求 gVisor 距发布 ≤ 90 天 | 5.5（RT-SBX-13 / 16、E10 / E11）、4.9 注记 |
| R69 | 输入判定漏判：用户上传文本中规则与监督模型都没识别的直接标识（姓名、地址等，R55 / R67 同类）进入沙箱，经代码输出回到可能出域的模型 | 上传时监督复核且复核不可用即拒绝；输出侧标识规则扣留；出域请求由网关规则与监督复核；研究会话上限 L1 | 5.5（RT-SBX-14）；NFR-SEC-004 基准 |
| R70 | Kubernetes 中副本所在命名空间须为 Pod Security `privileged` 级：准入控制在该命名空间中失去作用，误部署的其他工作负载可获得特权 | 独立命名空间 `guling-sandbox` 只放 `sandbox-service`；chart 渲染的 `securityContext` 除所需能力外与 `restricted` 一致、`hostUsers: false` 必填；`chart:check` 与安装前检查断言命名空间内容；`audit` / `warn: restricted` 记录偏离 | 5.5（E4、`chart:check`） |
| R71 | 共享宿主上的不同租户沙箱之间的微架构侧信道与资源争用（gVisor 与按租户固定的副本都不防 Spectre 类攻击） | 试点为一套部署一个租户（ADR-0014 补充）；多租户高保证部署须另立"专用节点"规格；每租户并发上限 | 7.1 前评估 |
| R72 | 副本以 root 读取沙箱产生的文件与输出：文件回收逻辑的缺陷（符号链接、特殊文件、巨量条目）可能被利用来读取副本内的文件或拖垮副本 | 沙箱销毁后才读取（无竞态）；`lstat` + `O_NOFOLLOW` + `fstat` 复核、只接受普通文件与合规路径、数量与大小上限；只转为字节与 base64，不解析内容；server 把响应当作不可信再校验 | 5.5（RT-SBX-08） |
| R73 | 单机生产的 `userns-remap` 是 Docker 守护进程级设置：同一守护进程上的全部古灵容器都在重映射下运行，卷的属主随之改变，迁移需要停机与属主调整；部分镜像的固定 uid 假设可能失效 | 安装前检查与运维手册给出迁移步骤；E10 在 Linux 主机上用完整栈（不只沙箱）验证；不可接受时可用独立的 Docker 守护进程或独立主机承载 profile `sandbox`（运维选项，另行记录） | 5.5（E10） |

## 被否决的更简单方案

- **开启 DSH 自带的 `run_code` / bash**：违反 CLAUDE.md 硬规则与 ADR-0014；DSH 的本地沙箱只限写不限读，共享实例中能读到他人目录（arc42 6.7）。
- **每会话一个常驻沙箱（arc42 6.7 原草图）**：保留解释器状态更方便，但需要休眠 / 唤醒、跨请求的进程状态管理与更长的攻击窗口；gVisor 冷启动约 90 ms，每次执行新建更简单也更严。
- **副本内用子进程执行（规格 030 的模式）**：不同租户的代码共用同一个宿主内核视图，靠清场保证互不可见；对"任意代码"不够。
- **副本自行清场并报告干净**：被核对者自证清白，副本一旦被攻破即可伪造；改为监督进程与 server 在副本之外判定。
- **副本跨租户共享（只靠每次执行的新沙箱）**：一次未被察觉的逃逸即可影响后续全部租户；按租户固定把影响限于一个租户，代价是换租户时的重启延迟。
- **以副本容器 cgroup 兜底内存**：沙箱超限可能杀死副本的 Node 进程或与 gofer 争用，触顶行为不确定；每沙箱 cgroup 为必需。
- **data-plane 直接调用副本**：data-plane 是 kernel 网络上唯一的监听者（R18），给它工作区的数据库授权与解密路径会扩大其被攻破时的影响；server 已有同类编排（规格 030）。
- **对象存储保存工作区文件**：需要给 server 新的 S3 凭据与网络路径；工作区小且短命，平台库加密存储（ADR-0035 的形态）足够。
- **另存代码与输出**：会话事件已经加密保存工具参数与结果并随会话清理；另存只会增加一份需要删除与擦除的副本。
- **输出侧再做一次监督标识复核**：信息流上输出不含输入以外的数据，输入侧已复核；剩余风险登记为 R69。
- **server 进程内解析 XLSX 做中和**：不可信的 ZIP / XML 解析会进入 server；改为在沙箱中以固定脚本完成。
- **只用发布存储桶中的 SHA-512 校验 runsc**：与下载物同源，只证明完整性；改用签名的 apt 仓库并锁定密钥指纹。

## 验证方式

| 验收标准 | 测试（文件 · 用例名） | 命令 |
|---|---|---|
| AC1 | `apps/data-plane/test/sandbox-tools.test.ts` · `REQ-SBX-001 三个工具的参数与路径校验`、`REQ-SBX-001 错误文本不泄露他会话文件的存在性` | `pnpm test` |
| AC2 | `packages/core/test/tool-policy.test.ts` 增补，期望文件 `packages/core/test/fixtures/tool-policy-expected/sandbox.json` · `REQ-TEN-005 代码工具的开关白名单与执行者拒绝` | `pnpm test` |
| AC3 | `apps/server/test/sandbox.isolation.test.ts` · `REQ-SBX-001 工作区只按凭据定位且同会话串行`、`REQ-SBX-001 执行者与已关闭会话不能执行`、`REQ-SBX-001 重复的 requestId 不再执行且 runId 由 server 生成` | `pnpm test:isolation` |
| AC4 | `apps/sandbox-service/test/oci.test.ts` · `REQ-SBX-001 OCI 规格只读根空能力断网与每沙箱 cgroup`；`apps/sandbox-service/test/runsc-args.test.ts` · `REQ-SBX-001 runsc 命令行逐字锁定且经 execFile 调用`；`apps/sandbox-service/test/runner.test.ts` · `REQ-SBX-001 非 UUID 的 runId 与他租户请求被拒绝`；RT-SBX-05 / 09 / 10 | `pnpm test`、`pnpm sandbox:redteam` |
| AC5 | `apps/sandbox-service/redteam/network.redteam.ts` · `REQ-SBX-001 沙箱与副本容器断网`（RT-SBX-01–04、13）；`tools/stack/test/sandbox-preflight.test.ts` · `REQ-SBX-001 Docker 版本低于 26.0 或 25.0.5 时拒绝启动沙箱`；`tools/stack` 的 `sandboxCheck` | `pnpm sandbox:redteam`、`pnpm test`、`pnpm stack:smoke` |
| AC6 | `apps/sandbox-service/test/seccomp-profile.test.ts` · `NFR-SEC-001 定制 seccomp 显式拒绝危险系统调用`、`NFR-SEC-001 set*id 参数只允许 0 与 65534`；`apps/server/test/sandbox-pool.test.ts` · `NFR-SEC-001 生产中副本未处于用户命名空间或 seccomp 未加载时不启用`；RT-SBX-16 | `pnpm test`、`pnpm sandbox:redteam` |
| AC7 | `apps/server/test/sandbox-pool.test.ts` · `REQ-SBX-001 副本按租户固定且换租户先重启并核对`、`REQ-SBX-001 外部核对不干净时丢弃结果并重启副本`、`REQ-SBX-001 重启后实例标识未变即移出池`、`REQ-SBX-001 无法租户固定且多租户时拒绝启用`、`REQ-SBX-001 探针结果由 server 判定`；`apps/sandbox-service/test/supervisor.test.ts` · `REQ-SBX-001 监督进程判定残留进程与非空目录`、`REQ-SBX-001 实例标识只取外部观察值（形态 A 为 cgroup inode）`；RT-SBX-06 | `pnpm test`、`pnpm sandbox:redteam` |
| AC8 | `packages/core/test/sandbox/input.test.ts` · `REQ-DP-002 标记同形字符与标识规则的输入被拒绝`、`REQ-DP-002 研究会话不能写入句柄`；`apps/server/test/sandbox-upload.isolation.test.ts` · `REQ-DP-002 上传文件按声明规则与监督复核取最高级别`、`NFR-SEC-003 复核不可用时拒绝上传`；`apps/data-plane/test/sandbox-tools.test.ts` · `REQ-DP-004 代码工具结果不登记句柄披露` | `pnpm test`、`pnpm test:isolation` |
| AC9 | `packages/core/test/sandbox/run-result.test.ts` · `NFR-SEC-001 副本响应按不可信输入重新校验`；`packages/core/test/sandbox/output.test.ts` · `REQ-DP-002 输出中的标记被中和且标识被扣留`；`apps/data-plane/test/sandbox-tools.test.ts` · `REQ-DP-005 代码输出经规则与监督注入复核` | `pnpm test` |
| AC10 | RT-SBX-11；`apps/sandbox-service/test/collect.test.ts` · `REQ-SBX-001 输出与回收上限` | `pnpm sandbox:redteam`、`pnpm test` |
| AC11 | `apps/server/test/sandbox.isolation.test.ts` · `REQ-SBX-001 空间与租户配额每日 CPU 与并发` | `pnpm test:isolation` |
| AC12 | `apps/server/test/sandbox-metrics.test.ts` · `REQ-OPS-005 触顶扣留与副本异常告警`；规格 026 告警目录测试增补 | `pnpm test` |
| AC13 | `packages/db/test/sandbox.isolation.test.ts` · `NFR-SEC-003 工作区文件名与内容库中只有密文`、`NFR-SEC-001 沙箱表只有 server 可读写`、`NFR-CMP-001 工作区密文随套件切换 alg` | `pnpm test:isolation` |
| AC14 | `apps/server/test/sandbox-audit.isolation.test.ts` · `REQ-AUD-001 执行提交与审计同事务且审计失败时输出丢弃`、`REQ-AUD-001 上传下载删除审计失败即拒绝`、`NFR-CMP-001 代码与输出只以租户 HMAC 记入审计` | `pnpm test:isolation` |
| AC15 | `apps/server/test/sandbox-sweeper.isolation.test.ts` · `NFR-PRIV-003 会话结束与闲置到期删除工作区`；`apps/archiver/test/purge.test.ts` · `NFR-PRIV-003 会话清理删除沙箱工作区与执行元数据`；`apps/server/test/member-erase.isolation.test.ts`、`packages/db/test/handle-lifecycle.isolation.test.ts` · `NFR-PRIV-003 成员删除与按实体擦除覆盖沙箱工作区`；`packages/db/test/offboarding-registry.isolation.test.ts` 增补 | `pnpm test:isolation` |
| AC16 | `apps/server/test/sandbox-download.isolation.test.ts` · `REQ-SBX-001 CSV 与 XLSX 下载中和公式与外部链接`、`REQ-SBX-001 中和失败时不提供下载`、`REQ-SBX-001 允许清单之外的类型与内容不符的文件拒绝下载`；RT-SBX-17 / 18 | `pnpm test:isolation`、`pnpm sandbox:redteam` |
| AC17 | `apps/sandbox-service/redteam/run.ts`（RT-SBX-01–18） | `pnpm sandbox:redteam`（本机 compose、Linux 生产形态 compose、`--target k3s`） |
| AC18 | `apps/sandbox-service/test/image.test.ts` · `REQ-SBX-001 根文件系统无 setuid 无 pip 无私钥且清单一致`、`REQ-SBX-001 runsc 来自签名仓库且密钥指纹与锁定一致` | `pnpm sandbox:image:check` |
| AC19 | `tools/stack/test/tls-negative.test.ts` · `NFR-SEC-007 沙箱副本与监督进程拒绝无效客户端证书`（第 34、35 行）；`apps/server/test/sandbox-client.test.ts` · `NFR-SEC-007 副本响应超过 96 MiB 即中止` | `pnpm stack:smoke`、`pnpm tls:capture`、`pnpm test` |
| AC20 | `apps/server/test/sandbox-metrics.test.ts` · `REQ-OPS-005 沙箱指标与日志不含代码输出与文件名` | `pnpm test` |
| AC21 | `tools/stack/test/compose.test.ts` · `REQ-OPS-002 沙箱副本的网络能力 seccomp 与只出站地址`；`apps/server/test/sandbox-pool.test.ts` · `REQ-OPS-002 缺少副本或监督配置时拒绝启动`；`deploy/helm` 的 `chart:check` · `REQ-OPS-002 沙箱命名空间只含 sandbox-service 且 hostUsers 为 false`、`NFR-SEC-001 沙箱命名空间不渲染 hostPath 且不挂载 kubelet pods 与 kubepods 上级` | `pnpm check`、`pnpm chart:check` |
| AC22 | `apps/workbench/test/sandbox-files.test.tsx` · `REQ-SBX-001 侧栏上传下载删除与纯文本预览`；`e2e/sandbox.spec.ts` · `REQ-SBX-001 上传执行下载与会话结束清除端到端` | `pnpm test`、`pnpm e2e` |

完成的定义另含：`pnpm check`、`pnpm test:contract`（E6 与既有基线）、`pnpm test:isolation`、`COMPOSE_PROFILES=sandbox pnpm stack:up && pnpm stack:smoke`。

## 需要同步的文档（合入时）

- PRD REQ-SBX-001：2026-11-15 修订注记已写入；批准时把验收标准正文改为注记中的文本。
- arc42 `05`（`apps/sandbox-service` 一行：副本与监督进程）、`06`（6.7 重写）、`07`（profile `sandbox`、每副本网络、命名空间 `guling-sandbox`、userns 要求、Docker 版本门槛）、`08`（数据级别与沙箱）、`11`（R68–R73，R8 注明 5.5 的落地）、`12`（术语"工作区""副本""监督进程"）。
- ADR-0039 "对既有 ADR 的补充"写入 ADR-0006、0009、0018、0023、0025、0027、0030、0033、0035、0037；ADR-0039 改为 accepted；ADR 索引。
- `docs/04-api/README.md` 增加 `sandbox-service.yaml`；`docs/05-database/design.md`；运维文档（gVisor 升级、userns 迁移、副本告警处置、备份中的密文、开发形态的说明）。
- 规格注记：017（内置工具例外清单）、018（`purge_session`）、019（授权矩阵）、020（加密列清单）、021（原语清单，**已追加注记**）、022（复核 `purpose: sandbox-file`，**已追加注记**）、024（执行者拒绝清单含代码工具）、025（chart 命名空间、`hostUsers`、Localhost seccomp）、026（指标、告警与日志字段）、028（第 34、35 行，**已追加注记**）、029（红队清单，**已追加注记**）、030（复核令牌扩展，**已追加注记**）、032（删除函数与登记表）。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全审查（不通过：1 严重 1 高 4 中 4 低）与文档审查（不批准：5 项 + 1 建议）修订，协调者决定：
  - C1：第 4.1 节定制 seccomp 允许清单与显式拒绝清单、生产强制用户命名空间（E10，做不到即拒绝在生产启用）、E11 取得允许清单；RT-SBX-16；R68 重写，新增 R73（守护进程级 `userns-remap`）。
  - H1：第 4.2 节监督容器（共享 PID 命名空间、只读卷、只有 `KILL`）与第 4.4 节副本池（租户固定、换租户重启、外部核对、探针由 server 判定、多租户条件）；规格 028 第 35 行。
  - M1：每沙箱 cgroup 为必需（E2，做不到即停止），内存预算改为 2.25 GiB 容器内；M2：第 9 节沙箱内的 CSV / XLSX 中和与 RT-SBX-17；M3：Docker 版本门槛、每副本一个网络、RT-SBX-13 全端口与 IPv6；M4：签名 apt 仓库与锁定指纹（E12）。
  - 低：`runsc` 参数全部固定（`--directfs=false`、`--overlay2=none` 等）并以 `runsc-args.test.ts` 锁定；第 4.5 节 server 重新校验副本响应；副本校验 `runId` 并用 `execFile`；审计改为租户 HMAC；不登记句柄披露。
  - 文档：`requestId` / `runId` 分工；回传文件上限降为 64 MiB、响应读上限 96 MiB；ADR-0039 的补充对象增加 ADR-0023 / 0025 / 0027 / 0035 / 0037；同步清单加入规格 021；验证方式按重新编号的 AC 逐条给出带需求编号的测试名。
- 2026-11-15 按安全复审（N1 高、N2 中、N3 中）修订（协调者决定）：
  - N1：第 4.2 节改为监督进程与副本分处不同的 PID 与网络命名空间（形态 A：compose 独立容器与独立网络 `sandboxN-sup`、k8s 独立 Pod；经只读 cgroup 子树与只读卷从外部观察，以 `cgroup.kill` 重启）；不可行时退为形态 B（共享 PID 命名空间的边车），此时 `set*id` 参数过滤与监督进程不可转储为必需（两者在形态 A 中也保留）；E13；RT-SBX-16 增加 setuid、kill、`/proc` 读取与冒充监督端口的用例；新增网络 172.30.92.0/24、172.30.93.0/24。
  - N2：重启只在外部观察到的 `replicaInstance` 改变时生效，否则副本移出池并告警（`recycle-unobserved`）；E13 验证。
  - N3：下载改为类型允许清单（`txt`、`md`、`py`、`json`、`csv` / `tsv` 中和、`xlsx` 中和、`png`），扩展名与内容须同时符合，其余 415；RT-SBX-18。
- 2026-11-15 按安全复审（NEW-1、NEW-2）修订：Kubernetes 一律采用形态 B（Pod UID 随重建改变、监督进程无 API 权限，无法维护只挂载单个 Pod cgroup 目录的 `hostPath`），命名空间中不渲染任何 `hostPath`，`chart:check` 以测试禁止宽于单个 Pod cgroup 目录的挂载与 `/var/lib/kubelet/pods`、`kubepods.slice` 及其上级；形态 A 只用于 compose，实例标识只用 cgroup 目录 inode、进程数只用 `cgroup.procs` 行数；监督进程不再有任何能力与写权限，重启改为副本 `POST /v1/exit` + 运行时重启策略，监督进程只观察，副本不退出或 inode 未变即移出池（失败即拒绝）；E13 相应改写。
- 2026-11-16 注记（规格 035，步骤 6.1，ADR-0040 对 ADR-0039 的补充）：评测会话中 `code_run` / `file_upload` / `file_download` 的行为由工具总线的评测登记表决定——一律拒绝"评测中不可用"（`tool-unavailable`），不启动沙箱；代码执行的评测待后续规格另定。
- 2026-11-16 注记（规格 038 T001 / E1，本机 Docker Desktop 实测，待 034 恢复时在本规格 T001 中确认）：`runsc run` 形态下 4 项能力（`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`）已足够，`SETPCAP` / `SETFCAP` 可以去掉（第 4 节）；OCI `oomScoreAdj` 在没有 `DAC_OVERRIDE` 时使沙箱无法启动（`runsc` 写不了 uid 65534 进程的 `oom_score_adj`），影响第 4.3 节与第 10 节；OCI 规格不显式挂载 `/tmp` 时 `runsc` 会自动挂一个可写的 tmpfs。另见规格 038 设计第 11 节（seccomp 需 `pivot_root` 与按参数过滤的 `ptrace`）。
- 2026-11-16 注记（规格 038 / 步骤 6.4）：插件运行容器复用本规格形态 A 的 `runsc` 调用形式、C1 的 seccomp 与用户命名空间要求和外部监督进程（第 4.2 节）。规格 038 T001 的发现：`runsc run` 只需 4 项能力（`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`）；没有 `DAC_OVERRIDE` 时 OCI `oomScoreAdj` 使沙箱无法启动（改用 `choom`）；不显式挂载时 `/tmp` 自动挂为可写；Docker Desktop 的 cgroup2 没有 `nsdelegate`。待 034 恢复时确认。
