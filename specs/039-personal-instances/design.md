---
status: approved (autonomous, 2026-11-17)
spec: 039-personal-instances
adrs: [ADR-0044, ADR-0045, ADR-0029, ADR-0003, ADR-0009, ADR-0010, ADR-0012, ADR-0014, ADR-0016, ADR-0017, ADR-0018, ADR-0020, ADR-0033, ADR-0043]
---

# 个人实例 设计

## 方案

### 1. 总览

```
工作台 ──> server ──(每宿主独立密钥)──┬─ kernel-p1 ─> runtime-dsh-p1 容器（按租户固定）
                                      └─ kernel-p2 ─> runtime-dsh-p2 容器
runtime-dsh-pN 容器
  ├─ 启动器（uid 0，6 项能力）：由类型化参数生成 OCI、执行 runsc、tmpfs、cgroup、实例目录、fsops(uid 65534)
  │    └─ runsc 长驻沙箱 × N（每个个人实例一个）
  │         ├─ 转发器：127.0.0.1:18080 / 18081 → /run/up/*.sock
  │         └─ DSH（ACP 经沙箱 stdio）
  ├─ 宿主进程（uid 10010，无能力）：控制接口、标注私钥、中继（每实例 × 每上游一个 Unix 套接字 → mTLS 连接池）
  └─ 外部监督进程 runtime-dsh-pN-sup（规格 038 的 host 模式）
中继 ──mTLS──> model-gateway 个人监听 ──> 标注核对（PG 登记 + Valkey 随机数）──> 只限域内改投 / EgressGuard
中继 ──mTLS──> data-plane 个人监听 ──> 标注核对 ──> 回合门控 ──> ToolBusService（≤ L2、egress-flag-stale、执行者放置）
```

尽量复用已有组件（宪章第 5 条）：

- **不新增服务**：
  - 个人宿主是 `apps/runtime-host` 的新类别 `personal`，在同一镜像上加一个构建目标；
  - 监督进程复用 `apps/plugin-runner` 的 `SUP_MODE: host`；
  - 随机数存储复用已有的 `valkey`；
  - 个人监听是模型网关与数据平面的新监听。
- **新增两个工作区包**（库）：
  - `packages/gvisor`：从 `apps/plugin-runner` 移出的纯模块，加个人实例的 OCI 生成；
  - `packages/relay-stamp`：标注格式、签名、核对与随机数存储。

### 2. 实例类别、路由与组合（`packages/core`）

**新文件 `packages/core/src/personal-instances.ts`**（纯领域逻辑）：

- `InstanceClass = 'space' | 'trial' | 'personal' | 'executor'`：
  - `space`：今天按空间共享的实例，只剩存量会话排空（规格 AC1）与 6.1 的评测；
  - `executor`：预留值，9.1 不创建这一类别的实例（4.10 启用）；
  - 9.5 再加 `authoring`。
- `personalRouteKey(tenantId, memberId, spaceId, purpose)`：SHA-256，只含四元组。
- `compositionOf({ kernelVersion, profileHash, capabilityPolicy: 'baseline', plugins: [], domainOnly, executableContent })` 返回规范化 JSON；`compositionHash` 对它取 SHA-256。
- `ExecutableContentSource` 端口：`executable(tenantId, memberId, spaceId, purpose)`。9.1 只有实现 `NoThirdPartyContent`（恒为 `false`）。9.3 用安装表实现，9.2 加入"本地工具开启时第三方 skill 视为可执行"。
- `involvesPatientData(input)`：按 ADR-0044 的定义，满足任一条件即为真：
  1. `input.boundDataSources` 非空（连接器、数据插件、知识库；9.1 只有连接器，由空间配置中引用的连接器得到）；
  2. 访问策略中任一用途的 `maxLevel` 高于 L0；
  3. 空间可达工具中有级别高于 L0、声明 `identifiers` 或声明 `handleParams` 的；
  4. 任一输入为 `undefined`（不可得）。

  按缺省访问策略（`clinical` 为 L2），条件 2 使几乎所有空间都算涉及患者数据。这与 ADR-0044"出域限制"的预期后果一致，是有意的结果。
- `domainOnlyRequired(patientData, executable)` = `patientData ∧ executable`。
- `PERSONAL_MAX_LEVEL = 'L2'`：常量，不进访问策略。
- `allowedExecutorReturnModes(parentClass, policy)`：
  - `personal`（及将来的 `authoring`）返回 `['C']`，`l3FreeTextToEgressParent` 无效；
  - 其他类别按 ADR-0029 返回 A / B / B2 / C 中适用的方式。

  9.1 只由测试调用，4.10 接入结果投递。

**`packages/core/src/runtime-pool.ts`**：

- `InstancePool` 扩为 `'' | 'trial' | 'personal'`。`hostClassOf('personal')` 为宿主类别 `personal`，不同类别之间不回退。
- 新方法 `acquirePersonal({ tenantId, memberId, spaceId, purpose, kernelVersion, profile, domainOnly, executableContent })`：
  1. 在事务中以 `select … for no key update` 锁住租户行（`tenants`；实施修订：`for update` 与 `runtime_host_pin` 对 `tenants` 的外键锁互相等待会死锁）。
  2. 查找同键、状态为 `starting / ready / draining` 的实例：
     - 组合相同即复用；
     - 组合不同即标记 `pending_composition`，本次会话仍进入旧组合的实例。
  3. 没有运行中的实例时，查找同键 `stopped` 且 `data_retained` 的行。有则在该行的 `host_id` 上以同一 id 启动（复用保留数据）。
  4. 否则检查名额：在锁下调用 `personal_instance_counts`，分别比较每成员与每租户上限。
  5. 再检查宿主容量：以 `pg_advisory_xact_lock(hashtext('personal-host:' || host_id))` 锁住候选宿主后计数。宿主的选择顺序：
     1. 固定于本租户、有空位的宿主；
     2. 没有运行中实例、也没有保留数据的宿主（回收后固定）；
     3. 没有运行中实例、但有其他租户保留数据的宿主（回收后固定，其上的保留数据丢失，受影响会话标记中断）。
  6. 插入或复用实例行（`status = 'starting'`），提交事务后启动；启动超过 `PERSONAL_START_TIMEOUT_MS` 抛 503 `personal-start-timeout`。
- `maxSessionsPerInstance` 沿用 28。
- `stopIdlePersonal()`（每 60 s 一次）：
  - 条件：`instance_class = 'personal'`、`status = 'ready'`、`coalesce(last_turn_ended_at, started_at) < now() - 租户空闲时长`、所有会话都没有回合标记；
  - 停止前在行锁下重新核对；
  - 停止时调用宿主 `DELETE /instances/{id}?keepData=1`，行状态设为 `stopped`、`data_retained = true`；
  - 审计 `instance.idle-stopped`。
- **宿主预算驱逐**：宿主以 507 `data-budget-exceeded` 拒绝挂载时，server 选出该宿主上同租户 `data_retained` 中 `updated_at` 最早的实例：
  - 调用 `DELETE /instances/{id}`（不带 `keepData`）；
  - 把它的会话标记为 `interrupted`，`data_retained` 置为假；
  - 审计 `instance.data-evicted`；
  - 然后重试一次挂载，仍不够即 429 `personal-capacity`。
- **恢复**（ADR-0017）：保留数据仍在时，`canRecoverInPlace` 照旧判定。宿主报告数据不在时，按中断处理。
- **存量**：`space` 类别的实例不再被 `acquire` 选中，交互会话一律走 `acquirePersonal`。已有会话运行到关闭，实例由已有的 `reconcileRoutes` 排空。

#### 2.1 组合变化

- `pending_composition` 的实例在没有回合时由空闲循环立即重启：调用 `POST /instances/{id}/restart`，带新的类型化参数，保留数据。以新参数重启等于 `stop(keepData)` 之后以**同一 id** 再执行一次 `create`，`create` 的全部核对（固定租户、类型化参数、允许清单、配额截断、宿主预算、说明路径归属）都重新执行，不沿用旧参数的核对结果（N4）。
- 成员（`/api/me/instances/{id}/restart`）与租户管理员（`/api/admin/instances/{id}/restart`）也可以立即重启。
- 重启后，server 按 ADR-0017 恢复实例上的会话（轮换凭据、审计 `session.recovered`），实例的启动计划换成待生效的计划。
- **内核版本变化不原地重启**（内核复审）：待生效组合的内核版本与实例不同时，实例停止并删除保留数据（含 DSH_HOME，保守做法），会话中断；下一次会话经 `startPersonal` 在运行新版本的宿主上重新放置。键上的运行实例没有会话时，取会话的请求当场这样做。`reserve` 只复用以同一内核版本运行、且宿主仍服务该版本的已停止实例。

### 3. 个人运行时宿主（`apps/runtime-host`，`HOST_CLASS=personal`）

#### 3.1 进程与权限

| 进程 | uid | 能力 | 可写 |
|---|---|---|---|
| 启动器（`src/launcher/main.ts`） | 0 | 容器的 6 项 | `/run/rh/runsc`（0700）、`/sys/fs/cgroup/guling-personal/`、`/var/lib/guling/p/` |
| 宿主进程（`src/main.ts`） | 10010（专用） | 无 | `/run/rh/host/`（它自己的目录）、各实例的 `up/`（由启动器建目录后只对该目录本身 `fchown` 为 10010） |
| fsops 子进程 | 65534 | 无，NNP | 只对单个实例的 `data/` 下 |
| 沙箱内进程 | 65534（gVisor 内） | 无 | 本实例的挂载 |

- **启动器的启动顺序**：
  1. 自检：`Seccomp: 2`、`NoNewPrivs: 1`、CapEff 等于 6 项掩码 `0x2400c3`、seccomp 金丝雀（复用 `packages/gvisor` 的 `hardeningProblems`，期望掩码作参数）；
  2. 内核探测：用户命名空间（`/proc/self/uid_map` 是否为恒等映射）、Yama（`/proc/sys/kernel/yama/ptrace_scope`）、cgroup `nsdelegate`（`/proc/self/mountinfo`）。由此得到 `form`：三项都满足为 `production`，否则 `dev`；环境变量 `PERSONAL_FORM=dev` 只能降低形态；
  3. cgroup 委派（复用 `delegateCgroups`，父 cgroup 为 `guling-personal`，属主 root、0755，宿主 uid 不可写）；
  4. runsc 版本与自检；
  5. 以 root 读取宿主密钥、mTLS 客户端私钥与证书（compose secret，root 0400），在内存中生成标注所需的输入（N6）；
  6. 以 `setpriv --reuid=10010 --regid=10010 --clear-groups --inh-caps=-all --bounding-set=-all --ambient-caps=-all --no-new-privs` 启动宿主进程，并监视它。启动器与宿主进程之间的唯一通道是启动时继承的 Unix socketpair（Node `child_process` 的 `ipc` 通道，取代原先的 `/run/rh/launcher.sock` 路径，文件系统上不存在可被他人连接的端点）。启动器经它向宿主进程发送的第一条消息带上宿主密钥与 mTLS 材料；宿主进程从不从文件读取它们，密钥文件对 uid 10010 不可读（`personalHostCheck` 核对）。标注私钥由宿主进程自己生成，不经启动器。
- **宿主进程退出时**（任何原因）：启动器对全部沙箱执行 `kill` 与 `delete`，卸载全部数据 tmpfs，删除 cgroup，然后以码 70 退出，由 `restart: always` 拉起整个容器。容器的 tmpfs 随之清空，所以宿主进程重启总是从空宿主开始。
- **启动器请求**：经继承的 IPC 通道发送的 JSON 消息，类型化、固定形式，全部字段按模式校验，多余字段即拒绝：

  | `op` | 参数 | 行为 |
  |---|---|---|
  | `create` | `id`、`tenantId`、`spaceId`、`memberId`、`purpose`（四者为 uuid 或用途枚举）、`quotaMiB`（64–上限）、`limits { memoryMiB ≤ 768, pids ≤ 512, cpus ≤ 2 }`、`exec { entry, args[], env{} }`、`instanceSecrets{}`、`files[]` | 见下文"`create` 的处理" |
  | `start` / `stop` / `restart` | `id`（`stop` 另有 `keepData`） | `runsc run` / `kill` + `delete`；不带 `keepData` 时 fsops `safe-rm` 后卸载 |
  | `instructions` | `id`、`files[]` | 写入说明（第 3.4 节） |
  | `stats` / `list` / `residue` / `health` | — | cgroup 用量、数据 tmpfs 的 `statfs`、runsc 状态、残留、自检与形态 |

  - **`create` 的处理**：
    1. 核对 `tenantId` 等于启动器记录的固定租户；
    2. 核对宿主数据预算（第 3.2 节）；
    3. 挂载 tmpfs；
    4. 以 fsops 建立数据目录；
    5. 建立 `instr/`、`launch/`、`up/`；
    6. 由参数生成 OCI 规格（`packages/gvisor` 的 `personalOciSpec`），写入启动器自己的 bundle 目录（`/run/rh/runsc/bundles/<id>`，宿主不可读）；
    7. 核对 `exec.entry`、`args` 与 `env` 键：分别对照启动器持有的允许清单（`ALLOWED_ENTRIES`、`ALLOWED_FLAGS`、`ALLOWED_ENV`），以及固定的 `ALLOWED_INSTANCE_SECRETS`。
  - `id` 必须匹配 `^[a-z0-9][a-z0-9-]{2,62}$`。启动器不接受路径、OCI 片段或命令行。
  - **固定**：启动器只在没有任何实例目录（没有运行中实例、没有保留数据）时接受 `pin { tenantId }`，每次启动最多一次。宿主的 `POST /host/pin` 转发到这里。
- **stdio（N1）**：启动器为每个沙箱建一对匿名 socketpair，一端作为 `runsc run` 的 stdin / stdout，另一端以 SCM_RIGHTS（Node `subprocess.send(msg, socket)`）经 IPC 通道交给宿主进程；文件系统上没有 stdio 套接字路径。宿主进程经已有的 `/instances/{id}/stdio` WebSocket 把它交给 server。
- **不在宿主可写目录内做特权操作（N1）**：启动器从不在宿主进程可写的目录（`/run/rh/host/`、各实例 `up/`）**之内**创建、`chown`、`chmod` 或递归删除任何东西：
  - `up/` 由启动器在自己所有的实例目录中 `mkdir`，然后只对这个目录本身做 `fchown(fd, 10010)` 与 `fchmod(fd, 0711)`（经打开的目录描述符，`O_NOFOLLOW | O_DIRECTORY`）；
  - `up/` 内的套接字由宿主进程创建，停止实例时也由宿主进程自己删除；
  - 启动器删除实例目录时对 `up/` 只做非递归的 `rmdir`。`up/` 不空时，以 uid 10010、无能力的 fsops 式子进程逐项 `lstat` + `unlink` 后再 `rmdir`；
  - 启动器不打开、不跟随 `up/` 之下的任何路径。
- **路径解析**：启动器创建与挂载的每个路径，都从固定根 `/var/lib/guling/p` 起逐级 `lstat`，遇到符号链接或非目录即拒绝。bind 源一律是启动器自己创建的目录。数据 tmpfs 内的子目录由 fsops 建立，它们是挂载根，沙箱不能替换。
- **fsops**（来自原型 `fsops.ts`）：
  - op 有 `mkdirs`、`safe-rm`（逐级 `lstat` + `unlink` / `rmdir`，不跟随链接）；
  - 由启动器以 `spawn(…, { uid: 65534, gid: 65534 })` 执行，空环境、不继承描述符；
  - 原型的 `naive-read`、`rmSync` 不保留。
- **磁盘用量**：只取 `statfs(data/)`，不遍历目录树。
- **`up/` 的权限为何可以接受（N2）**：
  - 套接字须为 0666：沙箱内进程是 uid 65534，连接 Unix 套接字需要写权限，而套接字属主是宿主进程的 uid 10010；
  - 能看到这两个套接字的主体只有三类：本实例的沙箱（只读绑定挂载了这一个 `up/`）、宿主进程自己与启动器（root）。其他实例的沙箱只挂载各自的 `up/`，看不到这一个；
  - `up/` 为 0711，其他 uid 不能列出目录，套接字名也是固定的，0666 不额外暴露任何东西；
  - 宿主容器内没有其他 uid 的进程（fsops 子进程 65534 是短命、只执行固定操作的子进程）；
  - 连到套接字的一方得到的只是该实例的中继：所有请求仍要过报文规则、允许清单，并以该实例自己的身份签名标注。

#### 3.2 实例目录与配额

```
/var/lib/guling/p/<id>/            启动器所有 0711（容器 tmpfs）
  data/                            每实例 tmpfs（配额），uid 65534 0700
    dsh-home/ home/ agents-home/   读写
    ws/                            读写（工作区）
  instr/<tenant>/                  启动器写入（root 0755 / 0444），只读挂载
  launch/                          空目录，只读挂载为启动目录
  up/                              属主 10010 0711：model.sock、dp.sock（宿主进程创建，0666），只读挂载
```

- **每实例配额**：`quotaMiB` 来自租户设置（缺省 2048）。开发形态（`form = dev`）时，启动器把它截到 `DEV_QUOTA_CAP_MIB`（512）。
- **宿主数据预算**：`HOST_DATA_BUDGET_MIB`（开发 compose 为 2048）。启动器记录全部已挂载数据 tmpfs 的 `size` 合计（运行中与保留的都算），新挂载超出即 507 `data-budget-exceeded`。驱逐由 server 决定（第 2 节）。
- tmpfs 页计入哪个 cgroup（启动器、沙箱，还是容器根）由 T001 实测，并据此设定容器的 `mem_limit`。

#### 3.3 OCI 规格（`packages/gvisor/src/personal-oci.ts`）

- **全局参数**：
  - 同原型：`--platform=systrap --network=none --directfs=false --overlay2=none --host-uds=open --host-fifo=none --file-access=exclusive --net-raw=false --nvproxy=false --tpuproxy=false --systemd-cgroup=false --ignore-cgroups=false --debug=false --strace=false`；
  - 另加 `--file-access-mounts=shared`（显式写出 runsc 缺省值，使启动器写入 `instr/` 的新 preset 说明对运行中的沙箱可见；T001 实测，R113）；
  - `--root=/run/rh/runsc`。
- **进程**：
  - `args` 为 `node /opt/guling/forwarder.ts`；
  - DSH 命令经 `GULING_EXEC`（JSON，由已核对的 `exec` 生成）交给转发器；
  - `cwd` 为 `/inst/launch`；
  - `env` 只有 `PATH`、核对过的 `exec.env`（`${INSTANCE_ROOT}` 替换为 `/inst`）与实例密钥 `GULING_MODEL_KEY`；
  - rlimits 为 NOFILE 4096、CORE 0；uid / gid 65534，能力为空，NNP。
- **挂载**：

  | 目标 | 源 | 方式 |
  |---|---|---|
  | `/inst/dsh-home`、`/inst/home`、`/inst/agents-home` | `data/…` | 读写 bind，`nosuid,nodev` |
  | `/data/ws` | `instr/`（其中只有 `<tenant>/`；T001 修订） | 只读 bind |
  | `/data/ws/<tenant>/<space>/<member>/<purpose>` | `data/ws` | 读写 bind（嵌套） |
  | `/inst/launch` | `launch/` | 只读 bind |
  | `/run/up` | `up/` | 只读 bind |
  | `/proc`、`/sys`（只读）、`/dev`（64k）、`/tmp`（256m）、`/dev/shm`（16m，noexec） | — | 同原型 |

- **资源**：内存 768 MiB（swap 同值）、pids 512、CPU 2 核，`cgroupsPath` 为 `/guling-personal/<id>`；没有 `hooks` 与 `devices`。
- **与方言的关系**：方言的 `launch` 段继续使用 `${INSTANCE_ROOT}/home`、`dsh-home`、`agents-home` 与 `launchDir: 'launch'`。个人宿主把 `${INSTANCE_ROOT}` 映射为 `/inst`，方言不按宿主类别分支。工作区路径与 server 今天计算的 `/data/ws/<tenant>/<space>/<member>` 同形，只是多了用途一级。

#### 3.4 说明文件（AGENTS.md 链）

- 共享卷 `workspaces` **不挂进**个人宿主。
- server 照旧用 `WorkspaceService` 渲染并检查三级说明与 preset 合并说明。对个人实例，`WorkspaceFs` 的实现 `HostInstructionFs` 把写入收集为 `{ path, content }` 列表：启动时随 `create`，新建 preset 会话时经 `PUT /instances/{id}/instructions` 交给宿主，再由宿主转给启动器。
- **启动器的路径规则**（L2），`T`、`S`、`M` 必须等于该实例 `create` 时的租户、空间与成员：
  - 允许的路径只有：`.guling-root`、`AGENTS.md`、`S/AGENTS.md`、`S/M/AGENTS.md`、`S/M~p<32 位十六进制>/AGENTS.md`（实施修订：与已有的 preset 目录名一致，原文 16 位有误）；
  - 每个文件 ≤ 64 KiB，每次 ≤ 16 个文件。
  - 以临时文件加 `rename` 原子写入，文件 0444。
- **工作目录**：
  - 普通会话为 `/data/ws/T/S/M/<purpose>`（读写），说明链为成员级 → 空间级 → 租户级；
  - preset 会话为只读的 `S/M~p<h>`，与今天共享实例中的行为相同；
  - 9.2 开启文件工具时重新确定 preset 会话的可写工作目录，并隔离工作区项目配置。

#### 3.5 宿主控制接口与生命周期

宿主控制接口由宿主进程提供，认证使用本宿主独有的密钥：

- `POST /instances`：请求体为类型化的 `PersonalLaunch`，与启动器的 `create` 同形，另有 `kernelVersion`。旧的 `LaunchPlan` 在 `personal` 类别上拒绝。宿主进程起中继后调用启动器的 `create` 与 `start`。
- `DELETE /instances/{id}?keepData=0|1`：关闭中继，然后调用启动器 `stop`。
- `POST /instances/{id}/restart`：可带新的 `PersonalLaunch`（组合变化），否则用原参数；保留数据。
- `PUT /instances/{id}/instructions`：转给启动器。
- `POST /host/pin`、`POST /host/recycle`：`personal` 类别上启用。有实例或保留数据时，`recycle` 返回 409 `instances-running`，`pin` 返回 409 `host-not-empty`。
- `GET /healthz` 增加：`pinnedTenant`、`stampKeyId`、`stampPublicKey`、`sandbox`、`form`、`checks { userns, yama, nsdelegate }`、`draining`、`dataBudget { usedMiB, totalMiB }`。
- `GET /instances`：每项增加 `memoryCurrentBytes`、`dataUsedBytes`（来自 `statfs`）、`relayRefused`、`dataRetained`。
- 停止后启动器核对残留，有残留即 `draining`。

#### 3.6 固定与公钥登记（server）

1. 选中宿主 H 需要回收时，调用 `POST /host/recycle`，等待监督进程 `GET /v1/verify` 观察到新的宿主实例并 clean。
2. 调用 `POST /host/pin { T }`，然后读 `GET /healthz` 中的公钥。
3. 调用 `runtime_host_pin(H, T, 'personal', publicKey, keyId, supervisorInstance)`。该函数拒绝在 H 已登记给其他租户且 `supervisor_instance` 未变的情况下改写登记，也就是说必须先回收。同一事务写审计 `runtime.host-pinned`。
4. 健康检查中，监督进程观察到的宿主实例变化即视为宿主重启：调用 `runtime_host_unpin(H)`，把该宿主上全部个人实例标为 `stopped`、`data_retained = false`，会话标记中断。
5. **为另一租户回收宿主（N5）**：回收前在同一事务中调用定义者函数 `personal_host_release(H)`：把原租户在 H 上的全部实例标为 `stopped`、`data_retained = false`，其会话标为 `interrupted`，并删除 H 的登记；审计 `runtime.host-released`（原租户与实例数，不含成员）。
6. **固定竞争（N5）**：两个 server 请求（或两个租户）同时争用 H 时，`POST /host/pin` 或 `runtime_host_pin` 返回 409 的一方不认为失败：重新执行宿主选择一次（可能选到另一宿主或已固定于本租户的 H）；第二次仍失败即返回 429 `personal-capacity`。

宿主每次启动都生成新密钥，所以换租户、回收与重启都会轮换密钥。

### 4. 沙箱根与转发器（镜像）

- **`runtime/dsh-<版本>/Dockerfile` 增加 `personal` 目标**：
  - **沙箱根** `/opt/sbxroot`：
    - 从 DSH 运行时阶段复制，删除 `/app`、`/var/lib/guling`、`/data`；
    - 加入 bubblewrap（Debian 快照固定）与 pnpm（精确版本，SHA-512 核对）；
    - 预建 `/inst/*`、`/run/up`、`/data/ws`；
    - 复制 `apps/runtime-host/sandbox/forwarder.ts`。
  - **构建断言**：沙箱根中 `find -perm /6000` 为空；没有 `/app`、宿主代码、`runsc`、证书与密钥。
  - **宿主层**：
    - runsc 与 `gvisor-bin` 沿用 `apps/plugin-runner/image/gvisor.lock.json` 的签名校验阶段；
    - 运行时宿主代码；
    - 系统用户 `guling-rh`（uid 10010）；
    - util-linux 的 `setpriv`。
- **`redteam` 目标**：在 `personal` 之上把 `apps/runtime-host/test/redteam/` 的探针复制到沙箱根 `/opt/guling-redteam/`，只用于 `isolation` profile。
- **转发器** `apps/runtime-host/sandbox/forwarder.ts`（来自原型 `sandbox/init.mjs`）：
  - 不持有密钥；
  - 为两个套接字在 `127.0.0.1:18080`、`18081` 监听并双向转发；
  - 就绪后以 `GULING_EXEC` 启动 DSH，cwd 为 `/inst/launch`；转发信号。
  - 原型的 `PX_*` 开关不保留。

### 5. 中继（`apps/runtime-host/src/relay/`，运行在宿主进程中）

由原型 `experiments/px-gates/host/relay.ts` 改写。

- **`parse.ts`**：纯函数 `parseRequest`，含 PX-E13 的全部报文规则，另加：
  - 拒绝带 `Upgrade` 或 `Expect` 的请求；
  - 请求目标须为 origin-form，不含 `?`、`%`、`#`，没有 `.` / `..` 段，没有重复的 `/`；
  - 上限：头 16 KiB；请求体模型 8 MiB、数据平面 1 MiB。
- **`relay.ts`**：
  - 删除逐跳头（`Connection` 及其列出的头、`Keep-Alive`、`TE`、`Trailer`、`Proxy-Connection`、`Proxy-Authorization`）与第 AC4 列出的标注 / 转发头；
  - `Host` 设为上游名称；
  - 执行凭据头规则；
  - 路径与允许清单**完全相等**比较（数据平面为 `/mcp/i/<本实例 id>`）；
  - 计算请求体 SHA-256 并附加标注；
  - 转发并对响应重新分帧（SSE 照常流过）。
- **`upstreams.ts`**：两个上游的方法、路径与凭据头。原型的 `PKG_ALLOW` 不进入 9.1。
- **连接复用**：每上游一个 `https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 })`，宿主上全部实例共用（每个请求各带自己的标注）。原型每请求新建连接，PX 乙部分测得 P50 2.1 ms。
- **TLS**：开发 CA；宿主客户端证书的 SAN 为 `DNS:<宿主 id>`，EKU 为 clientAuth；`servername` 为上游的固定名称；`minVersion: 'TLSv1.3'`。
- **流上限**：响应 30 分钟、累计 256 MiB；请求头 30 s。
- **计数与告警**：
  - 每实例按原因计数，日志为 `{ relay, inst, decision, reason, method, pathTemplate }`，不含请求体与凭据；
  - 单实例滑动 1 分钟内拒绝 ≥ 20 次，或出现走私类原因时，写 `warn` 级 `relay.refusal-alert`；
  - 4.7（可观测）恢复后接入告警规则。
- **连接上限**：每实例在两个上游之间共用 16 个连接。

### 6. 标注核对与随机数存储（`packages/relay-stamp`）

- **签名与解析**：`signStamp(key, claims)` 与 `parseStamp(stamp)`，用 `node:crypto` 的 Ed25519，不引入依赖。载荷为 `{ v: 1, host, tenant, inst, m, p, bd, n, iat }`。
- **`verifyStamp(stamp, ctx, deps)`**，`ctx = { credential, method, rawTarget, body, tlsClientHost, now }`，依次核对：
  1. 格式；
  2. 登记（`deps.hosts.lookup(host)`）；
  3. 签名；
  4. `host === tlsClientHost`；
  5. 登记租户 = 载荷租户 = 凭据租户；
  6. 载荷实例 = 凭据实例，且载荷宿主 = 凭据实例行的 `host_id`；
  7. `m === method`、`p === rawTarget`（原始请求目标，不经 URL 规范化）、请求体摘要；
  8. `iat ∈ [now − 30 s, now + 2 s]`；
  9. `deps.nonces.claim(host, n)`。
- **端口**：
  - `HostRegistry.lookup`：适配器调用 `auth_stamp_host`，缓存 5 s。换租户必须先回收，回收远长于 5 s；回收后旧宿主实例的密钥已不存在。
  - `NonceStore.claim(host, nonce)`：`true` 为首次，`false` 为重复，抛错即不可用。
- **`ValkeyNonceStore`**（仓库内的最小 RESP 客户端，约 120 行）：
  - 只发送 `AUTH <user> <password>`、`PING`、`SET stamp:<host>:<nonce> 1 NX PX 60000`。键格式唯一；TTL 60 s，大于两倍有效期。
  - 回复只接受完全相等的 `+OK\r\n`（首次）或 `$-1\r\n`（重复）。其他任何字节（错误回复、意外类型、多余数据）都按协议错误处理。
  - 一条连接上的请求按 FIFO 对应回复。任一请求超时（200 ms）或出现协议错误时：销毁该连接，让全部未完成请求以"不可用"失败（503），然后建新连接。旧连接上迟到的回复不会被交给任何请求。
  - 连接失败按指数退避重连，最长 2 s，期间的请求直接失败。
- **compose 中的 Valkey**：
  - `--maxmemory-policy noeviction`；
  - ACL 用户 `stamp`：`on >{密码} ~stamp:* -@all +set +ping +auth`；
  - 缺省用户没有任何键与频道，只有 `ping`、`info`（健康检查）；应用不使用它（安全审查 L3、复审 NL4）。

### 7. 模型网关（`apps/model-gateway`、`packages/core/src/model-gateway.ts`）

- **个人监听**：每个个人网络一个地址（`MODEL_GATEWAY_HOSTS_P` 为逗号分隔的列表），端口 `MODEL_GATEWAY_PORT_P`（8093），`https.createServer`：
  - `requestCert: true`、`rejectUnauthorized: true`、TLS 1.3；
  - 客户端证书须带 clientAuth EKU，SAN 须在 `PERSONAL_HOSTS` 中；
  - 只路由 `POST /v1/chat/completions` 与 `GET /v1/models`，其他 404；
  - 以 `req.url` 原始值与标注路径比较。
- **启动核对**：`PERSONAL_HOSTS` 与 `tools/stack` 生成的清单 `personal-hosts.json` 一致，不一致即启动失败。server 读同一份清单。
- **监听类别**：加 `personal`。`auth_model_instance` 返回 `instance_class`、`domain_only`、`host_id`。规则：
  - 个人实例只在个人监听上有效；
  - 非个人实例在个人监听上一律 401；
  - 标注核对失败返回 403 或 503，审计 `model.stamp-rejected`。
- **只限域内**：`route()` 增加参数 `domainOnly`。为真时任何路由都改投 `defaultLocal`，结果 `rerouted: true`，审计 `egress.rerouted { reason: 'domain-only' }`。EgressGuard 照常执行。
- **模型请求与回合**：模型请求不受回合门控。实例在回合外也可能发出模型请求（如 DSH 自己的标题生成）。9.1 没有第三方代码，本地工具关闭，风险有限。记入 R103，9.2 开启本地工具前复议。

### 8. 数据平面与工具总线（`apps/data-plane`、`packages/core/src/tool-bus.ts`）

- **个人监听**：`MCP_HOSTS_P`（每个个人网络一个地址），端口 `MCP_PORT_P`（8094），TLS 与清单核对同第 7 节。只路由 `POST|GET|DELETE /mcp/i/<instanceId>`。`listenerContexts` 加类别 `personal`。
- **标注核对**：在 MCP 处理之前，以 `X-Guling-Session` 凭据核对。
- **回合门控**（只对 `personal` 实例的凭据）：
  - **传输层**（`mcp.ts`，在 MCP SDK 之前）：
    - JSON 数组即 400 `batch-refused`；
    - 不是 JSON-RPC 请求即 400；
    - 方法不在允许清单中即 409 `method-refused`。回合外的允许清单为 `initialize`、`notifications/initialized`、`tools/list`、`ping`；回合内另加 `tools/call`。
    - **HTTP `GET`（SSE）与 `DELETE`（N8）**：回合内外都放行，因为它们没有请求体、不携带 JSON-RPC 方法。数据平面的 MCP 传输是无状态的，工具结果只出现在 `POST tools/call` 的响应中，`GET` 流从不携带工具结果（只可能有服务端通知，9.1 不发送任何服务端通知），`DELETE` 只结束会话。带请求体的 `GET` 或 `DELETE` 即 400。契约测试确认 DSH 在这一门控下能正常建会话、恢复与关闭。
  - **服务层**：`ToolBusService.call` 按凭据会话核对 `turnActive`（来自 `auth_tool_context`），不在回合中即 409 `outside-turn`，审计 `tool.denied`。服务层是权威判定。
- **≤ L2**：`personal` 实例会话的级别上限为 `min(用途规则, PERSONAL_MAX_LEVEL)`，原因 `personal-max-level`。
- **执行者放置**：凭据 `parentSessionId !== null` 且实例类别为 `personal` 即拒绝，原因 `executor-in-personal-instance`。
- **`delegate_executor`**：内置工具目录中没有它（4.10 之前）。`visibleTools` 不列出；`tools/call` 调用它返回未知工具。测试锁定这一点，防止 4.10 合入时漏接放置约束。
- **`egress-flag-stale`**：对 `personal` 实例的每次 `tools/call`，在 PDP 之前执行：
  1. `required = domainOnlyRequired(involvesPatientData(当前空间与目录), await executableSource.executable(...))`，任何输入不可得或抛错即 `required = true`；
  2. `required ∧ ¬ctx.domainOnly` 且工具级别 ≥ L2、声明了 `identifiers` 或声明了 `handleParams` 时，拒绝，原因 `egress-flag-stale`。
- **新内部接口**：`GET /internal/v1/spaces/{spaceId}/data-profile` 返回 `{ involvesPatientData, reasons }`。server 只在可执行内容为真时调用（9.1 只有测试会走到），失败即视为涉及患者数据。

### 9. server（`apps/server`、`packages/core/src/sessions.ts`）

- **`SessionService.create`**：
  - 非试跑会话先 `acquirePersonal`，再以 `HostInstructionFs` 准备说明；
  - 工具挂载为 `http://127.0.0.1:18081/mcp/i/<id>`；
  - profile 的 `modelGateway.baseUrl` 为 `http://127.0.0.1:18080/v1`（同非生产宿主的覆盖方式）。
- **回合标记**：
  - `prompt` 开始时写会话行的 `turn_id`、`turn_started_at`；结束、取消或出错时清除，并写实例行 `last_turn_ended_at`。写入失败即不开始（503）。
  - 每个回合 30 分钟计时，到时取消，审计 `session.turn-timeout`。
  - server 启动时调用定义者函数 `clear_all_turn_markers()`，清除全部租户的标记。单副本 server 下这些标记都属于已经不存在的进程；多副本随 7.1。
- **配置**：`RUNTIME_HOSTS_PERSONAL` 每项为 `<宿主 id>=<版本>@<url>`，每个宿主的密钥 `RUNTIME_HOST_SECRET_PERSONAL_<宿主 id>[_FILE]` 与监督地址必须齐全。`config.ts` 检查：
  - 两个宿主的密钥相同即启动失败；
  - 个人宿主地址与 `RUNTIME_HOSTS`、`RUNTIME_HOSTS_NONPROD` 重叠即启动失败；
  - 宿主 id 与 `personal-hosts.json` 不一致即启动失败；
  - `PERSONAL_ALLOW_DEV_FORM` 只接受 `1` 或不设。
- **生产形态**：未设置 `PERSONAL_ALLOW_DEV_FORM=1` 时，只使用 `/healthz` 报告 `form: production` 且三项检查都为真的宿主。
- **接口**：管理员列出、停止、重启；成员列出、重启；租户设置（规格 AC11、AC16）。
- **保留期清理**：已有的会话保留期清理（REQ-SES-009）在删除会话后，如果某个个人实例已没有任何会话行，就调用宿主 `DELETE /instances/{id}`（不带 `keepData`），并删除实例行。宿主不可达时记入下次重试。
- **组合根**：server、data-plane、model-gateway 各自在 `src/composition.ts` 注册 `NoThirdPartyContent`、`HostInstructionFs`、`PgHostRegistry`、`ValkeyNonceStore`。

### 10. kernel-dsh

- 不新增能力字段，不按版本分支。个人实例使用与共享实例相同的方言 `launch` 段与 ADR-0014 基线 patch。
- 新契约测试 `REQ-KER-005 ACP initialize 的 clientCapabilities 为空`（假内核与真实 DSH）。
- `packages/kernel-dsh` 之外不引用 `@deepseek-ai/*`。

### 11. 网络与 compose（`deploy/compose/docker-compose.yml`）

- **新网络**：`kernel-p1`（`172.30.22.0/24`）、`kernel-p2`（`172.30.23.0/24`），都是 `internal: true`。每个个人宿主只在自己的网络上，两个宿主互相不可达（审查 C1）。
- **新服务** `runtime-dsh-p1`、`runtime-dsh-p2`（锚点 `x-runtime-personal`）：
  - 镜像 `guling-dsh-runtime-personal:<版本>-dev`；
  - `user: "0:0"`（启动器）、`init: true`、`read_only: true`、`cgroup: private`、`restart: always`；
  - `cap_drop: [ALL]`，`cap_add: [SYS_ADMIN, SETUID, SETGID, SYS_CHROOT, CHOWN, DAC_OVERRIDE]`；
  - `security_opt: [no-new-privileges:true, seccomp=./seccomp/runtime-personal.json]`（同一生成器产出，增量由 T001 确定）；
  - `cgroup_parent: guling-runtime-p1.slice`（p2 对应 `-p2`）；
  - `tmpfs`：`/var/lib/guling/p`（`size=2560m,mode=0711`）、`/run/rh`（`size=16m,mode=0711`）、`/tmp`（`size=64m,noexec`）；
  - `mem_limit` 按 T001 的计费结论设定（5632m，见"实测"）、cpus 4、pids 4096；
  - `environment`：`HOST_CLASS: personal`、`HOST_ID`、`MAX_INSTANCES: 4`、`HOST_DATA_BUDGET_MIB: 2048`、`DEV_QUOTA_CAP_MIB: 512`、`PERSONAL_FORM: dev`、`ALLOWED_INSTANCE_SECRETS: GULING_MODEL_KEY`；
  - `secrets`：本宿主独有的宿主密钥、mTLS 客户端证书与私钥，以 root 0400 挂载，只由启动器读取，经继承的 IPC 通道交给宿主进程（N6）。
- **新服务** `runtime-dsh-p1-sup`、`runtime-dsh-p2-sup`：同 `runtime-dsh-np-sup`。
- **已有服务的改动**：
  - `model-gateway`、`data-plane` 加入 `kernel-p1` 与 `kernel-p2`（各有固定地址），加个人监听的环境变量与证书，并读取 `VALKEY_URL`、`VALKEY_STAMP_PASSWORD`；
  - `server` 加入两个网络，只作客户端；
  - `valkey` 加 `maxmemory-policy noeviction` 与 ACL 文件（由 `tools/stack` 生成）；
  - server 的 compose 环境设 `PERSONAL_ALLOW_DEV_FORM: "1"`。
- **profile `isolation`**：`runtime-dsh-prt` 使用 `redteam` 镜像，在自己的网络 `kernel-prt`（`172.30.24.0/24`，`internal: true`）上（N3）；网关、数据平面与 server 在该 profile 中也加入 `kernel-prt`。它的 `HOST_ID`、密钥与证书都是自己的，允许清单加入探针入口。红队文件要求它在运行，缺失即失败。`tools/stack` 按 profile 生成 `personal-hosts.json` 与 `RUNTIME_HOSTS_PERSONAL`（缺省 profile 为 p1、p2；`isolation` profile 另含 prt），二者从同一份宿主清单生成，server、网关与数据平面启动时核对一致（N3）。
- **`tools/stack`**：
  - 生成开发 CA、证书与 `personal-hosts.json`，放在 `deploy/compose/.generated/personal-tls/`（该目录被 git 忽略）；
  - 生成每宿主的密钥并播种到 OpenBao（`platform/server/runtime-host-p/<宿主 id>`）；
  - 生成 Valkey ACL；
  - 新增冒烟检查：`personalNetworkProbe` 从每个个人宿主容器内探测其网络上网关、数据平面与 server 的地址，网关只开放 8093、数据平面只开放 8094、server 不开放任何端口，并确认其他个人宿主的地址不可达；`personalHostCheck` 另核对宿主进程（uid 10010）不能打开宿主密钥与 mTLS 私钥文件（N6）；
  - `stack:reset` 清理新的 slice。

### 12. 开发 CA

- 4.12 暂停，仓库中没有内部 PKI。9.1 只为"中继 → 个人监听"生成开发 CA：
  - ECDSA P-256，有效期 1 年；
  - 宿主客户端证书：SAN 为 `DNS:<宿主 id>`，EKU 为 clientAuth；
  - 上游服务端证书：SAN 为 `model-gateway.kernel-pN`、`data-plane.kernel-pN`，EKU 为 serverAuth；
  - 宿主容器以 `extra_hosts` 固定解析这些名称，证书不含 IP SAN。
- 用 `openssl` 生成（`tools/stack` 已有用法），不新增依赖。4.12 恢复时并入其 PKI。

### 13. 原型到产品的对应

| 原型（`experiments/`） | 产品位置 | 改动 |
|---|---|---|
| `px-gates/host/pxhost.ts` 的 `globalFlags`、`ociSpec` | `packages/gvisor/src/{runsc-args,personal-oci}.ts` | 由启动器根据类型化参数生成；加 `--file-access-mounts=shared`；挂载按第 3.3 节 |
| `pxhost.ts` 的 `cgroupSetup`、`stopInstance`、`residue`、`stats`、tmpfs 配额 | `apps/runtime-host/src/launcher/` + `packages/gvisor`（由 `apps/plugin-runner/src/{cgroup,residue,selfcheck,hardening,runsc-args}.ts` 移入） | 只在启动器中执行；加宿主数据预算；用量取 `statfs` |
| `pxhost.ts` 的控制接口（`/exec`、`/hostfs`、`/bench`）与 TCP 桥 | 不进入产品；stdio 走已有的 WebSocket | — |
| `px-gates/host/fsops.ts` | `apps/runtime-host/src/launcher/fsops.ts` | 由启动器启动；删除 `naive-read`、`rmSync` |
| `px-gates/host/relay.ts` | `apps/runtime-host/src/relay/` | 逐跳头、`Host`、`Upgrade` / `Expect`、路径完全相等、连接池、计数与告警 |
| `px-gates/host/stamp.ts` | `packages/relay-stamp/src/{stamp,verify}.ts` | 异步端口；共享随机数；TLS SAN 与实例行宿主；原始请求目标 |
| `px-gates-b/mtls.ts` 的 `Valkey` 类 | `packages/relay-stamp/src/valkey.ts` | ACL 用户、严格回复匹配、超时即销毁连接并让全部未完成请求失败 |
| `px-gates/lib.ts` 的回合门控（HTTP 层） | `apps/data-plane/src/mcp.ts` + `ToolBusService` | 回合状态来自数据库 |
| `px-gates/sandbox/init.mjs` | `apps/runtime-host/sandbox/forwarder.ts` | 删除 `PX_*` 开关 |
| `px-gates/Dockerfile`、`compose.yml` | `runtime/dsh-<版本>/Dockerfile` 的 `personal` / `redteam` 目标；`x-runtime-personal` | 固定 pnpm / bubblewrap；断言无 setuid；宿主进程用专用 uid |
| `px-gates/e2.ts`、`e13.ts`、`e14.ts` | `e2e/personal/redteam.isolation.test.ts` 与各单元测试 | 改为 vitest，保留用例编号 |

## 接口改动

先改 YAML，再运行 `pnpm gen:contracts`（实施的第一批任务）。

- **`docs/04-api/openapi/runtime-host.yaml`**：
  - `GET /healthz`：`class` 加 `personal`；增加 `pinnedTenant`、`stampKeyId`、`stampPublicKey`、`sandbox`、`form`、`checks`、`draining`、`dataBudget`。
  - `POST /host/pin`（新）：`{ tenantId }`，响应 200 `{ tenantId, stampKeyId }`；409 `already-pinned`、`host-not-empty`；非 `personal` 类别 404。
  - `POST /host/recycle`：`personal` 类别启用；有实例或保留数据时 409。
  - `POST /instances`：`personal` 类别只接受 `PersonalLaunch`。字段为：
    - `instanceId`、`kernelVersion`、`tenantId`、`spaceId`、`memberId`、`purpose`；
    - `quotaMiB`、`limits`、`exec { entry, args, env }`、`instanceSecrets`、`files`。

    错误码：409 `host-pinned-elsewhere`、503 `sandbox-unavailable`、507 `data-budget-exceeded`、400 `launch-invalid`。
  - `POST /instances/{instanceId}/restart`：请求体可选 `PersonalLaunch`，用于以新组合重启；保留数据。
  - `DELETE /instances/{instanceId}`：查询参数 `keepData`。
  - `GET /instances`：每项增加 `memoryCurrentBytes`、`dataUsedBytes`、`relayRefused`、`dataRetained`。
  - `PUT /instances/{instanceId}/instructions`（新）：`{ files: [{ path, content }] }`；400 `instruction-path-invalid`。
- **`docs/04-api/openapi/model-gateway.yaml`**：
  - 个人监听：mTLS、`X-Guling-Stamp`；
  - 403 `stamp-missing | stamp-invalid | stamp-replayed | stamp-host-mismatch | stamp-target-mismatch`；
  - 503 `stamp-store-unavailable`；
  - 响应头 `X-Guling-Rerouted: domain-only`。
- **`docs/04-api/openapi/data-plane-internal.yaml`**：`getSpaceDataProfile` `GET /internal/v1/spaces/{spaceId}/data-profile`。
- **`docs/04-api/openapi/internal.yaml`**：
  - `GET /api/admin/instances`：`Instance` 增加 `instanceClass`、`memberId`、`spaceId`、`purpose`、`compositionHash`（前 12 位）、`pendingComposition`、`domainOnly`、`memoryBytes`、`dataUsedBytes`、`hostId`、`dataRetained`；列表响应增加 `personalQuota { running, tenantMax, memberMax, refused }`（只有拒绝计数，不含排队）。
  - `POST /api/admin/instances/{instanceId}/restart`：说明它对个人实例的行为（停止后以当前组合重启，保留数据，审计 `by: admin`）。
  - `POST /api/admin/instances/{instanceId}/stop`（新）。
  - `GET /api/me/instances`（新）。
  - `POST /api/me/instances/{instanceId}/restart`（新）。
  - `GET/PUT /api/admin/tenant/personal-instances`（新），范围见规格 AC16；400 `personal-settings-invalid`。
  - `Session` 增加 `instanceClass`、`domainOnly`。
  - `createSession` 的错误码：429 `personal-instance-limit`、`personal-capacity`；503 `personal-unavailable`、`personal-start-timeout`。
- **`docs/04-api/mcp/guling-tools.md`**：个人实例一节：
  - 回合门控的允许清单；
  - 固定错误文本："当前不在对话回合中，工具调用被拒绝"、"插件或空间数据源已变化，请重启实例后再使用该工具"；
  - 个人实例会话 ≤ L2；
  - 4.10 之前没有 `delegate_executor`。
- **`docs/04-api/asyncapi/session-events.yaml`**：`session.domain-only`。

## 数据改动

迁移 `packages/db/migrations/0023_personal_instances.sql`，随后运行 `pnpm db:docs`。规格 023 / 024 原计划的 0023 / 0024 在恢复时顺延重新编号。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `kernel_instances.instance_class text not null default 'space'` | 约束 `in ('space','trial','personal','executor')`（`executor` 预留）；回填 `trial = true` 的行为 `'trial'`；检查 `trial = (instance_class = 'trial')` | L1 加密:否 |
| `kernel_instances.host_id text null` | 格式 `^[a-z0-9][a-z0-9-]{2,62}$`；`personal` 时非空 | L1 加密:否 |
| `kernel_instances.member_id uuid`、`space_id uuid`、`purpose text` | 复合外键指向 `members`、`spaces`；用途约束同 `sessions.purpose`；`instance_class = 'personal'` 当且仅当三者都非空 | L1 加密:否 |
| `kernel_instances.composition_hash bytea`、`pending_composition boolean not null default false` | 32 字节；`personal` 时非空 | L1 加密:否 |
| `kernel_instances.domain_only`、`executable_content`（`boolean not null default false`） | 启动时计算 | L1 加密:否 |
| `kernel_instances.last_turn_ended_at timestamptz`、`data_retained boolean not null default false`、`data_quota_mib integer` | 空闲判定；保留数据；64–65536 | L1 加密:否 |
| 触发器 `kernel_instances_identity_immutable` | `instance_class`、`member_id`、`space_id`、`purpose`、`host_id` 插入后不可修改（保留数据丢失后改宿主一律建新行） | — |
| 部分唯一索引 `kernel_instances_personal_key` | `(tenant_id, member_id, space_id, purpose) where instance_class = 'personal' and status in ('starting','ready','draining')` | — |
| `sessions.turn_id uuid`、`sessions.turn_started_at timestamptz` | 同为空或同为非空 | L1 加密:否 |
| `tenants.personal_instance_max integer null`（1–1000）、`personal_instance_member_max integer not null default 3`（1–20）、`personal_idle_minutes integer not null default 30`（5–240）、`personal_disk_quota_mib integer null`（256–65536） | 租户设置 | L1 加密:否 |
| `runtime_host_pins (host_id text primary key, tenant_id uuid not null references tenants, host_class text not null check (host_class in ('personal')), stamp_public_key text not null, stamp_key_id text not null, supervisor_instance text not null, pinned_at timestamptz not null default now())` | 宿主 id 格式同上；公钥 SPKI PEM ≤ 512 字节；RLS enable + force，策略按 `app.tenant_id`；写入只经定义者函数 | L1 加密:否 |
| 触发器函数 `kernel_credentials_executor_placement()` | `security definer`，`set search_path = pg_catalog, public`。在 `before insert or update of instance_id, parent_session_id` 时触发：`parent_session_id` 非空，且实例行缺失或类别为 `personal`，即抛 `executor-in-personal-instance` | — |
| `runtime_host_pin(p_host text, p_tenant uuid, p_class text, p_public_key text, p_key_id text, p_supervisor_instance text)` | 定义者函数，授予 `guling_app`。登记中已有另一租户且 `supervisor_instance` 相同即抛错（不接管） | — |
| `personal_host_drop(p_host text, p_event text, p_expected_tenant uuid, p_expected_supervisor text, p_refuse_live boolean)` | 定义者函数，不授予任何角色（只由下面两个函数调用）：在宿主咨询锁下核对登记仍是调用方观察到的（租户与监督实例，null = 无登记），否则 `pin-changed`；`p_refuse_live` 时宿主上有 `starting / ready / draining` 的实例即 `host-busy`；随后把该宿主上的个人实例标为 `stopped`、`data_retained = false`，会话标为 `interrupted`，删除登记并审计 | — |
| `runtime_host_unpin(p_host text, p_expected_tenant uuid, p_expected_supervisor text)` | 定义者函数，授予 `guling_app`；宿主重启后调用（安全审查 M1 / L6：只有登记仍是观察到的那一个才注销） | — |
| `personal_host_release(p_host text, p_expected_tenant uuid, p_expected_supervisor text)` | 定义者函数，授予 `guling_app`；server 先在宿主上删除原租户的保留数据并确认宿主为空（安全审查 H1），再调用；有运行中实例或登记已变化即拒绝；返回受影响的实例数 | — |
| `set_tenant_personal_settings(p_tenant_max integer, p_member_max integer, p_idle_minutes integer, p_disk_quota_mib integer, p_actor uuid)` | 定义者函数，授予 `guling_app`；只限当前租户、只限在职租户管理员，范围校验（越界 `22023`），同一事务写审计 `tenant.personal-settings-changed`（新旧值） | — |
| `auth_stamp_host(p_host text)` | 返回 `tenant_id, host_class, stamp_public_key, stamp_key_id`；授予网关与数据平面角色 | — |
| `clear_all_turn_markers()` | 定义者函数，授予 `guling_app`；清除全部租户会话的回合标记 | — |
| `personal_capacity_overview()` | 定义者函数，授予 `guling_app`；按宿主返回固定租户、运行数、保留数（不含成员信息），供宿主选择使用 | — |
| `personal_instance_counts(p_tenant uuid, p_member uuid)` | `security invoker`，受 RLS 约束；另断言 `p_tenant = current_setting('app.tenant_id')::uuid` | — |
| 重建 `auth_model_instance(p_instance_id text)` | 增加 `instance_class, domain_only, host_id` | — |
| 重建 `auth_tool_context(p_credential_hash text)` | 增加 `instance_class, host_id, domain_only, turn_active`（`turn_started_at > now() - interval '30 minutes'`） | — |

全部新函数都设定固定的 `search_path`，`revoke execute … from public` 后只授予上表所列角色，`packages/db/test` 以授权测试锁定。全部新列在迁移注释中标注数据级别与是否加密。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `RUNTIME_HOSTS_PERSONAL` | server | 空 | `<宿主 id>=<版本>@<url>,…`；为空时交互会话 503 `personal-unavailable` |
| `RUNTIME_HOST_SECRET_PERSONAL_<宿主 id>[_FILE]` | server | — | 每宿主一个，来自 OpenBao；重复即启动失败 |
| `RUNTIME_HOST_SUPERVISOR_PERSONAL` | server | — | `<宿主 id>=<监督 url>,…`，每个宿主都必须有 |
| `PERSONAL_HOSTS_MANIFEST` | server、网关、数据平面 | — | `personal-hosts.json` 的路径，三方据此核对宿主列表 |
| `PERSONAL_START_TIMEOUT_MS` | server | 30000 | 5000–120000 |
| `PERSONAL_TENANT_MAX_DEFAULT` | server | 8 | 租户未设置上限时使用 |
| `PERSONAL_DISK_QUOTA_MIB_DEFAULT` | server | 2048 | 开发形态由启动器截到 512 |
| `PERSONAL_ALLOW_DEV_FORM` | server | 不设 | 只在开发 compose 设为 `1` |
| `HOST_CLASS=personal`、`HOST_ID`、`MAX_INSTANCES`、`HOST_DATA_BUDGET_MIB`、`DEV_QUOTA_CAP_MIB`、`PERSONAL_FORM`、`RELAY_CONN_MAX`（16）、`RELAY_TLS_{CA,CERT,KEY}_FILE`、`RELAY_UPSTREAM_MODEL`、`RELAY_UPSTREAM_DP` | runtime-host | — | `PERSONAL_FORM` 只能降低形态 |
| `MODEL_GATEWAY_HOSTS_P` / `MODEL_GATEWAY_PORT_P`、`MCP_HOSTS_P` / `MCP_PORT_P` | 网关 / 数据平面 | 不设即不开个人监听 | — |
| `PERSONAL_TLS_{CA,CERT,KEY}_FILE` | 网关 / 数据平面 | — | — |
| `VALKEY_URL`、`VALKEY_STAMP_PASSWORD[_FILE]` | 网关 / 数据平面 | — | 开了个人监听而缺这两项即启动失败 |

## 审计

| 事件 | 时机 | 载荷 |
|---|---|---|
| `instance.started` / `instance.stopped` / `instance.idle-stopped` / `instance.restarted` / `instance.data-evicted` | 个人实例生命周期 | `instanceId`、`class`、`purpose`、`compositionHash`、`domainOnly`、`hostId`、`by` |
| `instance.refused` | 名额或容量拒绝 | `reason` |
| `tenant.personal-settings-changed` | 租户设置 | 新旧值 |
| `runtime.host-pinned` / `runtime.host-unpinned` / `runtime.host-released` | 固定 | `hostId`、`stampKeyId`、`supervisorInstance` |
| `session.turn-timeout` | 回合超时 | `sessionId` |
| `model.stamp-rejected` / `tool.stamp-rejected` | 标注被拒 | `reason`、`hostId`、`instanceId` |
| `tool.denied` | `outside-turn`、`egress-flag-stale`、`personal-max-level`、`executor-in-personal-instance` | 现有载荷加 `reason` |
| `egress.rerouted` | 只限域内改投 | `reason: 'domain-only'` |

审计写入失败即拒绝该次操作（ADR-0016）。空闲停止的审计失败时不停止实例，并告警。

## 安全与隐私影响

- **租户隔离**：
  - 宿主按租户固定，启动器核对 `create` 的租户；
  - 换租户必须回收，且只在宿主为空时接受固定，回收清空 tmpfs 并轮换密钥；
  - 登记函数不接管另一租户的有效固定；
  - 上游核对固定关系；
  - 每宿主独立密钥与网络，一个宿主被攻破也够不到另一个宿主的控制接口（C1）；
  - 新表启用 RLS。
- **成员与用途隔离**：键含成员与用途；沙箱只挂本实例的目录；红队用例 1 带阳性对照。
- **令牌**：
  - 实例模型凭据与会话凭据在沙箱内可读（ADR-0044 已接受）；
  - 没有有效标注时，凭据在任何监听上都不可用；
  - 标注私钥只在宿主进程中；
  - 标注宿主必须等于 mTLS 客户端 SAN 与实例行的 `host_id`。
- **宿主特权**（H1、H2、R105）：
  - 6 项能力只在启动器中，宿主进程非 root、没有能力；
  - OCI 规格只由启动器根据类型化参数生成，宿主进程被攻破也只能请求"为固定租户、以允许的入口启动一个标准形态的沙箱"；
  - runsc 状态与 cgroup 对宿主进程不可达；
  - 宿主进程退出时全部沙箱停止。
- **PEP**：≤ L2 常量、回合门控、`egress-flag-stale`、执行者放置，都在数据平面判定，不依赖实例报告。
- **出域**：
  - 模型请求只经中继到个人监听，再经 EgressGuard；
  - `domainOnly` 由网关强制；
  - 模型请求不受回合门控（R103）。
- **审计**：按上表；内核事件只作会话事件保存（R104）。
- **随机数存储**：
  - 严格回复匹配，超时即销毁连接，避免迟到回复错配；
  - `noeviction` 防止键在有效期内被逐出；
  - 专用 ACL 用户只能 `SET stamp:*`。
- **敏感数据**：
  - 中继与上游日志不含请求体、凭据与标注原文；
  - 测试只用合成数据；
  - CA 私钥与宿主密钥在 `.generated/`（被忽略）与 OpenBao 中。

## 被否决的更简单方案

- **另起新服务 `personal-host`**：与 `apps/runtime-host` 的控制接口与 stdio 通道重复。
- **宿主进程直接持有 6 项能力**（原型的做法），或宿主以 root 加 `SETUID` / `SETGID` 运行：ADR-0044 review M1 与安全审查 H1 不接受。
- **宿主进程写 OCI 规格、启动器只做校验**：校验器必须完整覆盖 OCI 的全部字段，漏掉一个就是提权（安全审查 H2）。改为启动器根据类型化参数自行生成。
- **以文件能力（`setcap`）给 runsc 提权**：`no-new-privileges` 下文件能力不生效。
- **随机数存在 PostgreSQL**：每个请求多一次数据库写入，还要清理过期行；ADR-0044 指定共享 Valkey。
- **引入 Valkey 客户端依赖**：只需三条命令，完整客户端的供应链面更大。自写客户端的风险由严格回复匹配、超时即销毁连接与迟到回复测试控制。
- **等 4.12 的完整 PKI**：会阻断 9.1。
- **个人宿主挂载共享卷 `workspaces`**：宿主逃逸者可读所有租户的说明与工作区。
- **持久卷而非 tmpfs 存放实例数据**：Docker Desktop 上没有按目录配额，只能事后告警；持久配额是生产前提（R109）。
- **两个个人宿主共用一个网络与密钥**：一个宿主被攻破即可控制另一个宿主（审查 C1）。
- **回合状态由宿主报告**：回合由 server 驱动，以数据库标记为准。
- **9.1 实现执行者会话**：协调者决定由 4.10 承接。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R103 | 补充：模型请求不受回合门控 | 9.1 没有第三方代码、本地工具关闭；9.2 开启本地工具前复议 |
| R105 | gVisor 逃逸的影响范围；生产形态未定 | ADR-0044；AC15 |
| R109（新） | 开发形态的实例数据在 tmpfs 中，宿主重启、为他租户回收或预算驱逐时丢失，会话不可恢复；跨租户回收会使原租户的保留数据丢失；tmpfs 占内存 | 开发配额上限 512 MiB；宿主数据预算；回收优先选没有保留数据的宿主；按 REQ-SES-002 标记中断；生产前提为持久配额 |
| R110（新） | 开发 CA 独立于 4.12；Valkey 重启时随机数丢失 | 只覆盖中继到个人监听；4.12 恢复时并入；生产须开启 Valkey 持久化或按宿主固定上游副本 |
| R111（新） | 4.10 之前个人实例中没有执行者 | 放置约束与封装策略已就位；4.10 承接端到端 |
| R112（新） | 冷启动 P95 余量小；mTLS 与标注核对增加时延 | 连接复用；`pnpm bench:personal`；空闲 Linux 主机复测 |
| R113（新） | `--file-access-mounts=shared` 下宿主写入的说明是否及时可见未经实测 | T001；不成立时改为在 `create` 中预先写入该成员全部已发布 preset 的说明，新 preset 在实例空闲重启后可用 |

R103 的补充与 R109–R113 已写入 `docs/02-architecture/arc42/11-risks.md`。

## 需要同步的文档

- `docs/02-architecture/kernel-surface.md`：个人宿主中 DSH 的启动方式。
- `docs/02-architecture/arc42/`：第 5、7 章（构件、部署：`kernel-p1/p2`、个人宿主、启动器、监督进程）。第 11 章已在本次修订中更新。
- `docs/07-operations/`：个人宿主的运维（回收、固定、证书轮换、Valkey ACL）。
- `docs/04-api/` 按"接口改动"。
- `CLAUDE.md` 常用命令：`pnpm bench:personal`、`pnpm runtime-personal:image:check`（已在本次修订中加入）。
- 规格 023 / 024 的迁移重新编号注记（T017）。

## 验证方式

| AC | 测试（文件 · 名称） |
|---|---|
| AC1 | `packages/core/test/personal-instances.test.ts` · `REQ-SES-010 路由键只含租户成员空间用途`、`REQ-SES-010 组合哈希随内核版本、profile、只限域内标志变化`；`packages/core/test/runtime-pool.test.ts` · `REQ-SES-010 交互会话只在个人实例上且不回退`、`REQ-SES-010 组合变化在空闲后重启且不中断回合`、`REQ-SES-010 冷启动复用停止的实例行与保留数据的宿主`、`REQ-SES-010 存量共享实例会话运行到关闭后排空`、`REQ-SES-001 试跑会话仍在试跑池`；`apps/server/test/personal-instances.isolation.test.ts` · `REQ-SES-010 不同成员与同一成员不同用途永不共用实例`、`REQ-SES-010 同键只有一个 starting、ready 或 draining 的实例` |
| AC2 | `apps/runtime-host/test/launcher.test.ts` · `NFR-SEC-008 启动器只接受固定形式的类型化请求，自行生成 OCI 规格`、`NFR-SEC-008 挂载目标解析不跟随符号链接`、`NFR-SEC-008 宿主进程退出时启动器停止全部沙箱、卸载并以非零码退出`、`NFR-SEC-008 启动器不在宿主可写目录内创建、chown、chmod 或递归删除`（`up/` 预置为指向他处的符号链接、`up/` 内放置符号链接与非空内容）、`NFR-SEC-008 stdio 以描述符交给宿主进程，文件系统上没有 stdio 路径`、`REQ-SES-010 以新参数重启重新执行 create 的全部核对`、`REQ-TEN-001 一次启动只接受一次固定且只在宿主为空时接受`；`apps/runtime-host/test/personal-host.test.ts` · `NFR-SEC-008 自检不符即不接新实例`；`packages/core/test/runtime-pool.test.ts` · `REQ-TEN-001 个人宿主按租户固定，换租户先回收并轮换标注密钥`；`packages/db/test/personal-instances.isolation.test.ts` · `REQ-TEN-001 固定登记不能接管另一租户的有效固定`；`apps/server/test/config.test.ts` · `NFR-SEC-001 个人宿主密钥各不相同，配置重复即启动失败`；`pnpm runtime-personal:image:check` · `NFR-SEC-008 宿主进程以非 root uid 运行且没有任何能力`、`NFR-SEC-008 宿主进程不能读写 runsc 状态、cgroup 与实例数据` |
| AC3 | `packages/gvisor/test/personal-oci.test.ts` · `REQ-SES-010 OCI 规格无网络、只读根、uid 65534、能力为空、挂载清单固定`、`REQ-SES-010 启动目录只读且在工作区与 DSH_HOME 之外`；`apps/runtime-host/test/launcher.test.ts` · `REQ-SES-010 宿主数据预算超出即拒绝挂载`、`REQ-SES-010 磁盘用量来自 statfs`；`packages/core/test/runtime-pool.test.ts` · `REQ-SES-010 宿主数据预算超出即拒绝挂载，保留数据按 LRU 驱逐且会话标记中断`；`pnpm runtime-personal:image:check` · `REQ-SES-010 磁盘配额对 DSH_HOME、HOME 与工作区合计生效`、`NFR-SEC-008 沙箱根无 setuid 文件且不含宿主代码与密钥`、`REQ-SES-002 停止后无 runsc 状态与 cgroup 残留`；`packages/kernel-contract/src/suite.ts`（由 `packages/kernel-contract/test/fake.contract.test.ts` 与 `packages/kernel-dsh/test/dsh.contract.test.ts` 运行）· `REQ-KER-005 ACP initialize 的 clientCapabilities 为空`；`packages/kernel-dsh/test/normalize.fuzz.test.ts` · `NFR-SEC-008 事件归一化器模糊测试`（以固定种子的伪随机生成器，不新增依赖）；`apps/runtime-host/test/launcher.test.ts` · `REQ-SES-010 说明文件只能写本实例空间与成员的路径` |
| AC4 | `apps/runtime-host/test/relay-parse.test.ts` · `REQ-EGR-005 中继拒绝含糊报文且不转发`、`REQ-EGR-005 路径须完全相等，查询串、百分号编码与点段被拒`；`apps/runtime-host/test/relay.test.ts` · `REQ-EGR-005 中继删除伪造的标注、转发与逐跳头并保留会话凭据头`、`REQ-EGR-005 Host 设为上游名称`、`REQ-EGR-005 凭据头按上游固定`、`REQ-EGR-005 流水线上每个请求各自带标注，越权的后续请求被拒`、`REQ-EGR-005 每实例连接上限`、`REQ-EGR-005 中继到上游 mTLS 的五种错误配置均不转发`、`REQ-EGR-005 中继到上游复用连接`、`REQ-EGR-005 拒绝按原因计数、日志不含请求内容、达到阈值即告警` |
| AC5 | `packages/relay-stamp/test/verify.test.ts` · `REQ-EGR-005 缺失、伪造、过期、篡改与重放的标注被拒`、`REQ-EGR-005 他实例与他租户宿主签名被拒`、`REQ-EGR-005 标注宿主须等于 TLS 客户端 SAN 与实例行宿主`、`REQ-EGR-005 原始请求目标与标注路径须完全相等`；`packages/relay-stamp/test/valkey.test.ts` · `REQ-EGR-005 随机数存储不可用、超时、迟到回复与协议错误即 503`（假 RESP 服务器：延迟回复、错类型、多余字节、断线）；`apps/model-gateway/test/personal-listener.isolation.test.ts`、`apps/data-plane/test/personal-listener.isolation.test.ts` · `REQ-EGR-005 跨副本重放被共享随机数拒绝`、`REQ-EGR-005 登记宿主列表与配置不一致即启动失败`、`NFR-SEC-008 以他实例凭据调用被拒`；`apps/model-gateway/test/personal-listener.isolation.test.ts`、`apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `NFR-SEC-001 个人凭据只在个人监听上有效` |
| AC6 | `apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `NFR-SEC-008 个人实例会话从不取得 L3 值`、`NFR-SEC-008 个人实例会话没有 delegate_executor`；`packages/db/test/personal-instances.isolation.test.ts` 与上一文件 · `NFR-SEC-008 执行者凭据不能绑定个人实例`（插入、改 `instance_id`、实例行缺失、PEP）；`packages/core/test/personal-instances.test.ts` · `NFR-SEC-008 个人实例父会话的执行者结果只用结构化结果，标志打开也不返回自由文本`；`e2e/personal/px-e14.isolation.test.ts` · `NFR-SEC-008 预置的 L3 值从不出现在个人实例的模型请求中`（完整栈：合成 L3 夹具工具 + sim-model 记录请求） |
| AC7 | `packages/core/test/personal-instances.test.ts` · `REQ-EGR-005 涉及患者数据且含可执行内容时只限域内`（规格 AC7 的判定表）、`REQ-EGR-005 只限域内标志计入组合哈希`；`apps/model-gateway/test/personal-listener.isolation.test.ts` · `REQ-EGR-005 只限域内实例的模型请求全部改投域内后端` |
| AC8 | `apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `NFR-SEC-008 运行中加入患者数据源或可执行插件后高级别与带标识的工具以 egress-flag-stale 被拒`（空间加数据源、可执行来源变真、来源抛错三格） |
| AC9 | `apps/data-plane/test/personal-listener.isolation.test.ts` · `NFR-SEC-008 回合内的批量请求被拒`、`NFR-SEC-008 回合外的未知方法被拒`、`NFR-SEC-008 回合外 MCP GET 与 DELETE 放行、带请求体即拒且不携带工具结果`；`apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `NFR-SEC-008 只有会话 X 在回合中时以会话 Y 的凭据调用 tools/call 被拒`、`NFR-SEC-008 回合外 tools/call 被拒而 tools/list 放行`；`packages/kernel-dsh/test/dsh.contract.test.ts` · `REQ-SES-010 DSH 在回合门控下正常建会话、恢复与关闭`；`apps/server/test/personal-instances.isolation.test.ts` · `REQ-SES-010 回合超过最长时长即取消`、`REQ-SES-010 回合标记写入失败即不开始回合`、`REQ-SES-010 server 启动清除全部租户的回合标记` |
| AC10 | `packages/core/test/personal-instances.test.ts` · `REQ-SES-010 从未有回合的实例按启动时间回收`、`REQ-SES-010 回收优先选择没有保留数据的宿主`；`packages/core/test/runtime-pool.test.ts` · `REQ-SES-010 冷启动超时返回 503`、`REQ-SES-010 有进行中回合的实例不被空闲回收`、`REQ-SES-010 每成员与每租户名额超出即 429 且不挤占`、`REQ-SES-010 宿主容量不足即 429 personal-capacity`、`REQ-SES-010 没有个人宿主即 503 不回退`、`REQ-SES-010 固定竞争 409 时重选一次，仍失败即 429`；`apps/server/test/personal-instances.isolation.test.ts` · `REQ-SES-010 空闲达到时长即停止且会话可恢复`、`REQ-SES-010 并发建会话不超出名额与宿主容量`、`REQ-SES-009 保留期清理删除实例数据` |
| AC11 | `apps/server/test/personal-instances.isolation.test.ts` · `REQ-TEN-002 管理员只能看到并停止本租户的个人实例`、`REQ-TEN-002 成员只能重启本人的实例`、`REQ-SES-010 管理员重启个人实例保留数据并使用当前组合`、`REQ-AUD-001 停止与重启的审计失败即拒绝` |
| AC12 | `e2e/personal/redteam.isolation.test.ts`（需要 `pnpm stack:up --profile isolation`；红队宿主缺失即失败）· `NFR-SEC-008 用例 1 读不到他人与他用途实例的文件`（带阳性对照）、`… 用例 2 读不到宿主与中继的密钥`、`… 用例 3 只能到达允许的上游`、`… 用例 4 不能建宿主可见套接字`、`… 用例 5 走私、伪造与重放全部被拒`、`… 用例 6 他实例凭据被拒`、`… 用例 8 回合外调用被拒`、`NFR-SEC-008 审查 C1 个人宿主之间控制端口不可达`（从 prt 与 p1 分别对其他每个个人宿主）、`NFR-SEC-008 审查 H1 宿主进程上下文不能触及实例数据、runsc 状态与 cgroup`、`NFR-SEC-008 审查 H2 宿主控制接口不能让启动器运行非标准沙箱`、`NFR-SEC-008 审查 H4 随机数存储回复延迟或错乱时重放不被接受`、`NFR-SEC-008 实例删除不跟随工作区中的符号链接`；用例 7 / 7a、PX-E14 用例 1–4 与回合门控三项由 AC6–AC9 的测试承担，以测试名引用，`tools/docs-gate` 的新检查确认被引用的测试名存在 |
| AC13 | `tools/stack/src/smoke.ts` · `personalHostCheck`（含宿主进程读不到密钥文件）、`personalNetworkProbe`（只开放 8093 / 8094）、`valkeyStampAcl`、`personalHostManifest`（两个 profile 下清单与 `RUNTIME_HOSTS_PERSONAL` 一致）；`e2e/browser/personal-instance.spec.ts` · `REQ-SES-010 成员会话在个人实例中完成对话` |
| AC14 | `tools/stack/src/bench-personal.ts`（`pnpm bench:personal`），结果写入"实测" |
| AC15 | `apps/server/test/config.test.ts` · `NFR-SEC-008 未设置允许开发形态时开发形态宿主不被使用`、`REQ-SES-010 个人宿主配置检查`；`apps/runtime-host/test/launcher.test.ts` · `NFR-SEC-008 环境变量不能把宿主形态升为 production` |
| AC16 | `apps/server/test/personal-instances.isolation.test.ts` · `REQ-TEN-002 只有租户管理员能读写个人实例设置`、`REQ-SES-010 个人实例设置的范围校验`、`REQ-AUD-001 个人实例设置修改写审计，失败即拒绝` |
| 审查修订 | `packages/core/test/runtime-pool.test.ts` · `REQ-TEN-001 为他租户回收宿主前先删除原租户的保留数据，宿主确认清空后才释放登记（安全审查 H1）`、`REQ-TEN-001 过期固定只在宿主确认重启时注销，其他 409 不注销（安全审查 M2）`；`apps/runtime-host/test/launcher.test.ts` · `REQ-SES-010 启动器只建允许清单中的目录，重启只保留状态目录（内核审查 2、3）`、`NFR-SEC-008 沙箱 cgroup 上限与请求不符即停止沙箱并排空（安全审查 M3）`；`apps/server/test/instructions.test.ts`（个人实例说明文件经宿主写入，4 项）；`apps/server/test/personal-instances.isolation.test.ts` · `REQ-SES-010 实例列表带宿主报告的内存与磁盘用量`；`apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `the data plane gate and the DSH contract test use the same outside-turn methods` |

**依赖边界**：`.dependency-cruiser.cjs` 增加以下规则（T004、T005）：

- `packages/relay-stamp` 与 `packages/gvisor` 不依赖 `apps/*`；
- `apps/runtime-host` 不依赖 `apps/plugin-runner`；
- `apps/runtime-host/src/relay/` 不依赖 `src/launcher/`，两者只经套接字协议通信；
- 只有 `packages/kernel-dsh` 引用 `@deepseek-ai/*`。

**命令**：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`（含 `--profile isolation`）、`pnpm runtime-personal:image:check`、`pnpm plugin-runner:image:check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:personal`。

**审查**：

- `security-reviewer`：启动器、OCI 生成、中继、标注与随机数、mTLS、回合门控、≤ L2、`egress-flag-stale`、RLS 与定义者函数；
- `kernel-boundary-reviewer`：runtime-host、运行时池、方言映射、`clientCapabilities`；
- `docs-consistency-reviewer`。

## 实测

### T001（2026-11-17，Docker Desktop linuxkit 6.10，arm64，gVisor `release-20261102.0`）

脚本在 `.tmp/p039/t001/`（不进仓库；`launcher.ts`、`host.ts`、`sbx.mjs`、`run.sh`）。实验镜像 `guling-p039-t001:dev` 只由本地镜像组成（`guling-plugin-runner:dev` 的 runsc、`guling-dsh-runtime:0.2.2-rc.1-dev` 作沙箱根）。容器形态同第 11 节：6 项能力、`no-new-privileges`、只读根、`cgroup: private`、`seccomp=plugin-runner.json`、`/var/lib/guling/p` 与 `/run/rh` 为 tmpfs。

| 项 | 结果 | 结论 |
|---|---|---|
| `--file-access-mounts=shared`（R113） | 沙箱运行中，启动器写入只读绑定目录的新文件、以临时文件加 `rename` 替换的 `AGENTS.md`、新建的 `S/M~p<h>/AGENTS.md` 都立即可读；沙箱写说明目录得 `EACCES`，写工作区成功，写启动目录得 `EACCES` | **成立**，R113 的备选方案不需要 |
| 说明目录的挂载点 | 按第 3.3 节把 `instr/<tenant>` 挂到 `/data/ws/<tenant>` 时 runsc 启动失败：只读根中不存在 `/data/ws/<tenant>`，gofer 无法创建挂载点 | **修订**：改为把 `instr/` 整体只读挂到 `/data/ws`（其中只有本租户一个目录），工作区挂到 `/data/ws/T/S/M/P`，挂载点目录由启动器在 `instr/T/S/M/P` 预建。沙箱可见内容不变 |
| seccomp 增量 | 镜像中没有 strace，且不为实验联网安装。改为在缺省拒绝的 `plugin-runner.json` 下完整执行启动器流程：cgroup 委派、tmpfs 挂载与卸载、`setpriv` 降权、`fchown` / `fchmod`、SCM_RIGHTS 传递描述符、`runsc run / kill / delete`，除 runsc 自身容忍的 `io_uring_setup`（明确拒绝项）外没有任何失败 | **增量为空**。`runtime-personal.json` 由同一生成器以 6 项能力生成（与 `plugin-runner.json` 的差异只来自能力条件） |
| tmpfs 页计入 | 沙箱写入 120 MiB：沙箱 cgroup `shmem` +240 MiB（gofer 写 tmpfs 的页加 Sentry 页缓存）；启动器写入 40 MiB：计入启动器所在的 `launcher` 叶子；沙箱停止（保留数据）后，其 tmpfs 页转到父 cgroup `guling-personal`；卸载后归零 | 运行中实例的数据计入沙箱的 768 MiB（开发配额 512 MiB 在其内）；保留数据计入容器。容器 `mem_limit` = `MAX_INSTANCES` × 768 + `HOST_DATA_BUDGET_MIB` + 512 = **5632 MiB**（初值 4g 不够） |
| 降权宿主进程 | `setpriv --reuid=10010 … --no-new-privs` 后：uid / gid 10010，CapEff / CapPrm / CapInh / CapAmb 全零，`NoNewPrivs 1`，`Seccomp 2`；能监听自己目录中的套接字与 `up/model.sock`（0666，沙箱内可连）；读 runsc 状态、写 cgroup、读实例数据、读 root 0400 的密钥文件均 `EACCES` | 成立。**偏差**：`CapBnd` 无法清空（启动器没有 `CAP_SETPCAP`，`--bounding-set=-all` 不生效），仍为容器的 6 项。uid 非 0 且 NNP，边界集不能被获得，可接受；AC2 的"五个能力集为空"改为"有效、许可、可继承、环境四个集为空，边界集不超过容器的 6 项" |
| 属主变更顺序 | 先 `chown` 再 `chmod` 得 `EPERM`（启动器没有 `CAP_FOWNER`） | 启动器对 `up/` 与 `/run/rh/host` 一律先 `fchmod` 再 `fchown` |
| stdio 以描述符交付（N1） | runsc 以 Node `stdio: 'pipe'`（libuv socketpair）运行正常；`subprocess.send(msg, child.stdin)` 与 `child.stdout` 两个句柄经 IPC 交给降权宿主进程，宿主进程收到 `Socket`，双向读写正常；文件系统上的套接字只有启动器私有目录中的 runsc 控制套接字、宿主自己的套接字与 `up/` | 成立。stdin 与 stdout 是两对 socketpair（不是一对），stderr 留在启动器（只作日志） |
| 内核探测 | `/proc/self/uid_map` 为恒等映射（无用户命名空间）、`/proc/sys/kernel/yama/ptrace_scope` 不存在、cgroup2 挂载无 `nsdelegate` | 开发机形态恒为 `dev` |

### AC14 基准（2026-11-17，`pnpm bench:personal`，Docker Desktop linuxkit、arm64，开发形态，栈同时运行全部服务）

| 指标 | 结果 | 目标 |
|---|---|---|
| 冷启动（`DSH_HOME` 已存在：管理员停止并保留数据后，同键新建会话到会话可用），6 次 | P50 3029 ms，P95 3372 ms | P95 ≤ 5 s |
| 首次启动（新实例行、建目录、宿主已固定） | 3187 ms | — |
| 运行中实例上再建会话 | P50 96 ms，P95 127 ms | — |
| 空闲、1 个会话时沙箱 cgroup 的 `memory.current` | 181 MiB | ≤ 400 MiB |
| 中继额外时延 | 未单独测量（从栈外不可分离）；参考 PX 乙部分逐请求新建连接时 P50 2.1 ms，产品改为连接复用 | — |

结论：开发机上两项目标都满足；Linux / 生产形态复测随 ADR-0044"生产与 Linux 前提"。

## 修订记录

- 2026-11-17 初稿（draft）。
- 2026-11-17 按文档审查与安全审查修订（逐项见规格修订记录）：
  - 启动器生成 OCI；宿主进程非 root 且无能力；
  - 每宿主独立网络与密钥；
  - 冷启动复用实例行与宿主；
  - Valkey 客户端与 ACL；
  - 患者数据判定；
  - 名额锁与宿主预算；
  - 触发器与函数权限；
  - `host_id`；
  - 中继收紧；
  - 租户设置接口；
  - 证书移到 `.generated/personal-tls/`；
  - 风险写入 arc42。
- 2026-11-17 按安全复审 N1–N8 修订：stdio 以 SCM_RIGHTS 交付、启动器不在宿主可写目录内操作（N1）；`up/` 权限说明（N2）；红队宿主独立网络 `kernel-prt`、端口探测与清单一致（N3）；以新参数重启重新执行 `create`（N4）；`personal_host_release` 与固定竞争（N5）；密钥由启动器读取后经继承通道交付（N6）；`host_id` 不可变（N7）；MCP `GET` / `DELETE` 的处理（N8）。批准（autonomous, 2026-11-17）。
- 2026-11-17 T001 实测后修订（实施）：说明目录整体挂到 `/data/ws`；seccomp 增量为空；容器 `mem_limit` 5632 MiB；宿主进程边界集不能清空（四个能力集为空）；先 `fchmod` 后 `fchown`；stdio 为两对 socketpair。逐项见"实测"。
- 2026-11-17 实施中修订：`PersonalLaunch` 增加 `profileFiles[]`（内核启动计划写入的 patch 文件；启动器写入 `<实例>/profile/`，只读挂到 `/inst/profile`，参数中的 `${INSTANCE_ROOT}/<文件>` 由 core 改写为 `${INSTANCE_ROOT}/profile/<文件>`），原设计没有放置它们的位置。实施进度见 tasks.md"实施状态"。
- 2026-11-17 实施中修订（第二个实施代理）：说明文件中 preset 目录为 `S/M~p<32 位十六进制>`（与已有 `presetDirName` 一致）；profile 文件名展平（`patches/x` → `patches-x`）；监督进程新增 `SUP_MODE: personal`（宿主容器内有启动器委派的 `launcher/` 与 `guling-personal/`，基线 3 个进程）；启动器读取密钥后以空的 root 0700 tmpfs 覆盖密钥目录（compose 文件 secret 不能保证 root 0400）；runsc 自检只核对版本，探针形态由 `runtime-personal:image:check` 覆盖；中继对携带另一上游凭据头的请求直接 400；保留期清理不删除实例行（应用角色无删除权限），只删数据并置 `data_retained = false`；回合标记写入失败表现为该轮 `turn.failed`；未配置个人宿主时测试运行器沿用共享实例；同一进程内对同一宿主的固定流程串行，宿主重启后的过期固定在首次启动冲突时注销重选；DSH 0.2.2 的 `server/discover` 被回合门控拒绝后回退到 `initialize`（契约测试锁定）。基准结果见"实测"AC14。
- 2026-11-17 按三项审查修订（实施）：
  - 安全 H1：为他租户回收宿主前，server 列出宿主上的实例（有运行中的即放弃），逐个以 `keepData=0` 删除原租户的保留数据并确认宿主为空，之后才调用 `personal_host_release`；M1：`personal_host_release` / `runtime_host_unpin` 带"观察到的登记"（租户与监督实例），在宿主咨询锁下核对，`release` 另在宿主有运行中实例时拒绝；保留数据复用在宿主咨询锁下决定、且要求登记仍固定于本租户（咨询锁先于行锁，与 `personal_host_drop` 同序）。M2：只有宿主返回 `host-pinned-elsewhere` 且已认证的宿主状态确认重启（固定租户不同或监督实例变化）时才注销过期登记并重选；`exists` 等其他 409 各自映射，不注销。M3：`gvisor.binaries.json`（与 `gvisor.lock.json` 并列）记录 .deb 中 runsc 与 `gvisor-bin/*` 的逐文件 SHA-512（arm64 已记录；amd64 首次构建时补记并审查），插件运行器与个人宿主镜像构建时、启动器每次启动时核对，不信任 `GVISOR_IMAGE`；每次 `start` 后启动器读取沙箱 cgroup 的 `memory.max`、`memory.swap.max`、`pids.max`、`cpu.max` 与请求比较，不符即停止沙箱并排空宿主。L1：标注公钥以已认证的 `POST /host/pin` 响应登记，未认证的 `/healthz` 不再返回固定租户与标注密钥。L2：server 在各 `kernel-pN` 上有固定地址 `.10`，冒烟探测该地址。L3：Valkey 缺省用户 `-@dangerous -config -flushall -flushdb`。L4：回合标记清除重试 3 次，仍失败即吊销会话凭据并中断会话；数据库判定空闲时回合标记只在 30 分钟内有效；`clear_all_turn_markers` 只适用于单个 server 进程，多副本前须重新设计（随 7.1）。L5：红队宿主在清单中标为 `placement: false`，不进入 `RUNTIME_HOSTS_PERSONAL`。
  - 内核边界：`Live.plan` 保留真实的启动计划；`PersonalLaunch` 增加 `dirs`、`stateDirs`、`launchDir`，启动器只接受固定允许清单（`home`、`dsh-home`、`agents-home`、`launch`），OCI 挂载与沙箱工作目录由它们派生，重启（含保留数据后冷启动）时只保留 `stateDirs` 与工作区，其余目录清空（ADR-0017）；每个 profile 文件必须恰好被一个参数引用，否则 `launch-invalid`；镜像检查与启动器测试夹具不再写死 DSH 的入口与环境变量名；回合门控允许清单由 core `PERSONAL_OUTSIDE_TURN_METHODS` 提供，契约测试用的清单（kernel-contract）由等值测试锁定。可选项（假内核记录 initialize）未做。
  - 文档：补记此前未写入的实施偏差——`exec.entry` 对照 `ALLOWED_COMMANDS`、`args[0]` 对照 `ALLOWED_ENTRIES`；空内容的 `AGENTS.md` 表示删除；服务器 EKU 的客户端证书在 TLS 握手即被拒；租户行锁 `for no key update`；冒烟在开始时调高演示租户名额、停止遗留实例，恢复检查改为 `runsc kill` 个人实例沙箱。PX-E14 用例 1 的完整栈测试经脚本化模型的请求记录端点观察（只在 compose 开启 `SIM_MODEL_DEBUG=1`，镜像缺省 `NODE_ENV=production` 时拒绝开启）。
- 2026-11-17 按内核边界复审与安全复审修订：
  - 内核（合并条件）：待生效组合换了内核版本时不原地重启——停止实例、删除保留数据，在运行新版本的宿主上经 `startPersonal` 重新放置（2.1）；同版本重启后 `Live.plan` 换成待生效的计划；`reserve` 的保留数据复用要求实例的内核版本相同且宿主在该版本的宿主清单中（`ReserveRequest.versionHosts`）。
  - 安全 NL1：宿主 `DELETE /instances/{id}` 增加 `onlyIfRetained=1`，实例运行时 409 `instance-running` 且不做改动；回收前的清除只用它（`PersonalHosts.removeRetained`）。NL2：启动器在沙箱 cgroup 上限核对通过之后才把 stdio 交给宿主进程，核对失败 `start` 返回 `sandbox-unavailable`。NL3：清除之后登记释放失败时，已删除的实例在原租户下记为数据已清除（`evicted`：不再保留、会话中断、审计）。NL4：Valkey 缺省用户没有任何键与频道，只有 `ping`、`info`。NL5：脚本化模型的请求记录只在 `NODE_ENV` 为 `development` 或 `test` 时可开启。
