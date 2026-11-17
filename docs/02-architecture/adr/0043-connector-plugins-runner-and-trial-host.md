---
status: accepted
date: 2026-11-16
related: [REQ-FAC-004, REQ-FAC-002, REQ-DP-003, REQ-DP-008, REQ-SES-002, REQ-KER-005, REQ-KER-008, REQ-EGR-001, NFR-AVL-002, NFR-SEC-001, NFR-PRIV-002, ADR-0003, ADR-0009, ADR-0013, ADR-0014, ADR-0016, ADR-0017, ADR-0018, ADR-0019, ADR-0020, ADR-0024, ADR-0030, ADR-0033, ADR-0039, ADR-0041]
amends: [ADR-0003, ADR-0009, ADR-0013, ADR-0014, ADR-0017, ADR-0018, ADR-0020, ADR-0024, ADR-0030, ADR-0033]
---

# ADR-0043 连接器插件：源码包由按租户固定的插件运行容器在容器内调用 gVisor（`runsc`），每次调用一个新的无网络沙箱执行，只提供只读、≤ L2、不含标识的工具；草稿试跑的 DSH 实例在按租户固定的非生产运行时宿主与 `kernel-np` 网络中运行

## 背景

步骤 6.4（[规格 038](../../../specs/038-connector-plugins/spec.md)）有两部分要求：

- **REQ-FAC-004**："带新插件代码时临时起独立实例，网络只放通模型网关与工具总线；用完回收；崩溃不影响空间实例"；
- **协调者 2026-11-16 的范围调整**：开发者用 `packages/mcp-kit` 编写连接器插件，在空间中登记草稿，在隔离的试跑实例上试跑，经非作者的空间负责人批准后发布到空间。

现状：

- 连接器是运维部署的 mcp-kit 服务，挂在共享的 `connectors` 网络上，经 `CONNECTORS` 登记（规格 010 / 011）。开发者没有自助运行代码的途径。
- 所有 DSH 实例都在同一个 runtime-host 容器中，内存、pids、CPU、名额与宿主密钥共用。实例还能经 `kernel` 网络访问 runtime-host 的控制端口。
- 插件代码不能进入 DSH 实例：DSH 插件 API 属"明确不碰"，在实例中加载代码等同于开启 `run_code`。
- 规格 036 的试跑池设计（ADR-0041）仍为 proposed，接受前还有 E1 闸门；本 ADR 不依赖它，所需的试跑决策在本 ADR 中自行给出。
- 规格 034（ADR-0039）已在本机 Docker Desktop 上实测"在容器内直接调用 `runsc`"可行。Docker Desktop 不支持安装 Docker 级的 `runsc` 运行时。

## 决策驱动因素

- 宪章 4：插件代码一律不可信；隔离前提不满足时停用插件，不降级运行。
- 宪章 5：不引入构建流水线、镜像仓库、Docker 套接字或第三方依赖；复用规格 034 已实测的 gVisor 形态与加固方式。
- 开发机可用：插件必须能在开发者的本机 Docker Desktop 上运行。
- 数据不出域：插件没有任何网络。
- 故障域：插件、试跑实例与空间实例互不影响；不同租户的不可信代码不共用同一容器或进程空间。

## 考虑过的方案

1. **交付形态**：
   - 开发者推送镜像：需要镜像仓库、镜像审查，每次迭代都要运维介入。否决；
   - 平台构建：需要域内构建环境与依赖下载。否决；
   - **源码包**（选定）：上传一个 JSON 文件，只含 `src/**/*.ts`，由固定镜像中的 Node 加载。依赖只有镜像内的 `@guling/mcp-kit` 与 `zod`。
2. **运行位置与隔离技术**：
   - DSH 实例内：违反硬规则。否决；
   - data-plane 进程内（`vm`）：`vm` 不是安全边界。否决；
   - 按需创建容器：启动器需要 Docker 套接字或 Kubernetes API 权限（等于宿主 root），属 7.1。否决；
   - 普通容器（runc）加 uid 分离：插件代码直接面对宿主内核。否决；
   - Docker 级运行时 `runtime: runsc`：Docker Desktop 没有受支持的安装方式，开发机上插件会一直停用。否决；
   - **compose 中固定的插件运行容器，由容器内的运行器为每次调用以 `runsc` 启动一个新的 gVisor 沙箱**（选定）。这与规格 034 的形态 A 相同，已在本机实测：沙箱无网络，有独立的 Sentry、进程表与 cgroup，调用结束即销毁。
3. **调用之间的状态**：
   - 常驻进程或常驻沙箱：上一次调用或上一位用户的输入会留在内存中。否决；
   - **每次调用一个新沙箱**（选定）：调用之间、会话之间没有任何状态。
4. **运行器的权限**：
   - `runsc` 需要的能力不可避免。运行器容器以 `cap_drop: [ALL]` 起步，只加回 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT` 4 项（E1 实测的最小集合；规格 034 起草时的 `SETPCAP`、`SETFCAP` 是 `runsc do` 所需，`runsc run` 不需要）。
   - 外层用定制 seccomp 允许清单（显式拒绝项与规格 034 C1 相同；另允许 `pivot_root`，`ptrace` 只按参数允许 systrap 需要的 7 种请求），并设 `no-new-privileges`、只读根文件系统。
   - 生产形态必须启用用户命名空间（`userns-remap`），预期使这些能力只作用于命名空间内的资源，宿主上不出现 root；这在 Linux 主机上尚未实测，由规格 038 的 T001b 验证，此前生产类别运行容器停用。
   - 插件代码只在沙箱内以 uid 65534、无能力运行，接触不到运行器进程、能力与文件。
5. **插件的能力**：
   - 与运维部署的连接器相同（写、标识、句柄、上游网络）：每一项都需要单独的 ADR。否决；
   - **只读、≤ L2、不含标识、零网络**（选定）。这些都是声明，无法验证，因此在运行时检查参数与结果，并登记残余风险 R98。
6. **租户隔离**：
   - 一套部署一个租户：e2e 租户与演示租户无法并存。否决；
   - **按租户固定**（选定，同规格 034 H1）：每个插件运行容器与非生产运行时宿主同一时刻只服务一个租户，换租户时整体重启。
7. **试跑 DSH 实例的位置**：
   - 与空间实例共用宿主。否决；
   - **每个内核版本一个非生产运行时宿主 `runtime-dsh-np`，只接入 `kernel-np`，按租户固定**（选定）；
   - 每实例一个 Pod：属 7.1。
8. **控制密钥的交付**（E1 (c) 不成立后补充）：
   - 坚持"属主 uid 0、权限 0400"：compose 文件 secret 忽略 `uid` / `gid` / `mode`，以绑定挂载照搬宿主文件，Docker Desktop 上属主还随访问者变化。做不到；
   - `environment` 来源的 secret：与只读根文件系统冲突。否决；
   - 运行器从 OpenBao 拉取：需要另一份引导凭据，交付问题相同。否决；
   - 给运行器加 `DAC_READ_SEARCH` / `DAC_OVERRIDE`：扩大运行器权限。否决；
   - **缺省严格检查，compose 显式只检查文件形态，机密性由结构保证**（选定）：以 `O_NOFOLLOW` 打开并对同一描述符 `fstat`（普通文件、组与其他人不可写、32 B–4 KiB）；缺省另要求 uid 0、0400，compose 显式选择只查形态，chart 禁止该模式；所有 compose 形态中文件为 0444、容器内任何 uid 可读，机密性靠不含 `/run/secrets` 的专用沙箱根、容器内只有 init、运行器与 `runsc` 进程、每容器一份密钥；宿主侧文件由 `stack:up` 在 0700 目录中生成；Kubernetes 投射卷的符号链接以 `subPath` 或"解析后须在挂载内"处理，随 4.6 交接。

## 决策

### 插件与源码包

- 插件是空间内的连接器，名称为 `p-<slug>`，以 uuid 标识；`CONNECTORS` 中不得使用 `p-` 前缀。
- **源码包**：
  - 只含 `src/**/*.ts`；≤ 64 个文件、≤ 1 MiB；
  - 每行 ≤ 1000 个字符；
  - 不含双向控制字符与零宽字符；
  - 数据块与动态代码作为提示项列给评审人。
- **工具**：只读、`level ≤ L2`、不声明 `identifiers` / `handleParams`；规格 010 / 014 / 017 的收录检查照常执行。
- 作者提交时声明只含合成或参考数据，由评审人核对。

### 插件运行容器

- **类别与数量**：`trial` 与 `production` 两类，compose 默认各 2 个。
- **容器设置**：
  - 能力：`cap_drop: [ALL]`，只加回 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT` 4 项；
  - 定制 seccomp（允许 `pivot_root`；`ptrace` 只按参数允许 7 种请求）、`no-new-privileges`、只读根文件系统。Docker Desktop 守护进程默认不加 seccomp，因此运行器启动时自检 `Seccomp: 2`、`NoNewPrivs: 1`、能力掩码恰为 4 项，并以金丝雀确认加载的是定制清单，任一不符即不可用；冒烟另断言 `Seccomp: 2`、`security_opt` 引用定制清单与 `PTRACE_POKEDATA` 被拒；
  - cgroup：`cgroup: private`，运行器启动时把自身移入叶子 cgroup 并为每沙箱 cgroup 启用控制器，并确认不能放宽自身上限（`nsdelegate` 或写入被拒），做不到即该运行容器不可用；外部监督进程另核对运行容器的 cgroup 上限等于配置值； 例外（2026-11-16 实施修订）：本机开发形态（Docker Desktop，cgroup2 没有 `nsdelegate`）的试跑类别可设 `RUNNER_CGROUP_ROOT_LIMITS=supervised`：运行器在 `/state.rootLimits` 如实报告，server 只在 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 时使用，容器上限由监督进程在每次调用后核对 `limitsMatch`（时点核对，R102 (5)）；生产类别始终 `strict`。
  - 生产形态必须启用用户命名空间，且宿主 Yama `ptrace_scope` 恰为 1（安装前检查读宿主 `/proc/sys/kernel/yama/ptrace_scope`，缺失即不满足）；本机开发形态没有 Yama，残余风险见规格 038 R102； 安装前检查的结果以 `PLUGIN_HOST_PRECONDITIONS=verified` 交给 server；`NODE_ENV=production` 没有它即全部插件停用。本机 compose（同为 `NODE_ENV=production`）以显式的 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 接受开发形态（每次启动告警；与生产类别同时启用即拒绝启动；4.6 的 chart 禁止它）。
  - **生产类别在 T001b 之前停用**：生产形态（`userns-remap` 下的 cgroup 委派、0444 密钥的可读性、`ptrace_scope = 1` 下的 systrap、`CLONE_NEWUSER` 过滤、最小化 seccomp）在 Linux 主机上未实测，以上生产结论都是预期，由规格 038 的 T001b 验证；此前生产类别运行容器不分配（失败即拒绝），试跑类别与本机开发形态不受影响；
  - `runsc` 二进制按 `gvisor.lock.json` 下载，并校验发布签名与摘要（同规格 034）；
  - 每个容器独占一个 internal 网络，网络上只有它自己监听。
- **运行器**（受信代码，容器内 root）：
  - 控制密钥文件以 `open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` 打开，对同一描述符 `fstat`：普通文件、`(mode & 0o022) === 0`、大小 32 B–4 KiB，否则以码 78 拒绝启动；从同一描述符只读取一次入内存。缺省严格模式另要求 uid 0、0400；compose 显式只检查形态（compose 文件 secret 无法可靠呈现属主与权限位，E1 (c)），chart 禁止该模式。所有 compose 形态中文件为 0444，容器内任何 uid 可读，机密性只靠结构（专用沙箱根、容器内只有 init、运行器与 `runsc` 进程、每容器一份密钥）；宿主侧文件由 `stack:up` 生成在 `deploy/compose/.generated/plugin-runner/`（0700 目录、0444 文件）。Kubernetes 投射的 Secret 条目是符号链接，以 `subPath` 挂载或解析后须位于挂载内再严格检查，随 4.6 交接；
  - 实现控制接口（只供 server）与 MCP 接口（只供 data-plane）；
  - 自行校验服务令牌：`aud` 为插件 uuid，并绑定运行容器 id 与源码包杂凑；
  - **按租户固定**：每次启动只接受一次 `load`（同时固定租户）；回收或换租户时退出，由 `restart: always` 换成全新容器。
- **外部监督进程**（沿用规格 034 设计第 4.2 / 4.4 节）：
  - 形态：compose 为形态 A，每个运行容器配一个监督容器，有独立的 PID 与网络命名空间，只读绑定该运行容器独有的 cgroup slice 与调用、`runsc` 状态卷，以 cgroup inode 识别实例；Kubernetes 为形态 B 边车，带 `set*id` 参数过滤的 seccomp，监督进程不可转储；
  - 重启、残留、实例标识与租户固定的解除，只认监督进程从外部观察到的结果，运行器自报的值（`bootNonce`、`/state`）只作诊断；
  - 每次调用之后由 data-plane 向监督进程核对（每个运行容器并发为 1）；回收与换租户由 server 核对；
  - 每个运行容器、每个监督进程各一份密钥；
  - 监督进程不可用时，该运行容器不可用。
  - 非生产运行时宿主同样配一个监督进程，用于确认换租户时的重启。
- **沙箱**（每次 `tools/list` / `tools/call` 一个）：
  - 运行器生成 OCI 规格并执行 `runsc --network=none run`；
  - 根文件系统是镜像内专用的只读沙箱根（不含 `/run/secrets`、运行器代码与卷），不是运行器的根文件系统；源码包只读挂载到预建的 `/plugin`；`/tmp` 与 `/dev/shm` 显式挂只读 tmpfs（不写时 `runsc` 会自动挂可写的 `/tmp`）；OCI 规格不设 `oomScoreAdj`（运行器没有 `DAC_OVERRIDE`，设了沙箱无法启动），改由 util-linux 的 `choom -n 1000 -- runsc …` 调高（不经 shell，写入失败即中止调用）并由子进程继承；
  - 进程以 uid 65534、无能力运行，经 stdin / stdout 交换一个 JSON 请求与一个响应；
  - 每个沙箱一个 cgroup（内存 256 MiB、pids 64、CPU 1 核）；
  - 每次调用之前与之后都核对没有残留；结束后执行 `runsc kill` → `runsc delete --force` 并删除 cgroup。有残留即拒绝下一次调用，以降到 uid 65534 的辅助进程清除残留进程，然后退出。
  - 沙箱内的纵深防御（不是主要边界）：
    - `node --permission`、`--disallow-code-generation-from-strings`；
    - `module.registerHooks` 对所有导入方生效：内置模块只放行允许清单（`buffer`、`crypto`、`util`、`url`、`events`、`string_decoder`、`timers`、`path`、`assert`），包只放行 `@guling/mcp-kit/plugin`（只导出 `defineConnector` / `ToolFailure`，只依赖 `zod`）与 `zod`，拒绝 `data:` / 远程导入；
    - 导入插件代码之前删除 `process.getBuiltinModule`、`process.binding` 与 `globalThis.WebAssembly`。
  - 冷启动：镜像构建时以 Node 自带的 `module.stripTypeScriptTypes` 擦除沙箱引导与插件入口的类型，并生成只读的 Node 编译缓存；不引入打包工具。目标为 E3 在完整栈、每沙箱 1 核、宿主空闲时 p95 ≤ 1.5 s，宿主负载下的超出只记录，v1 不阻断。
  - 沙箱看不到令牌、密钥与网络。
- **前提不满足即停用**：以下任一情况，插件功能停用（503 `plugins-unavailable`），不降级运行：
  - `runsc` 校验或自检失败；
  - 每沙箱 cgroup 不可用；
  - 生产形态没有启用用户命名空间，或 Yama `ptrace_scope` 不为 1：停用**全部**插件运行容器，包括试跑（同规格 034）。判定依据是安装前检查，不读运行器的自报值；
  - 运行器的运行时加固自检（seccomp、`no-new-privileges`、能力、金丝雀）失败；
  - T001b 通过之前的生产类别运行容器；
  - 监督进程不可用（只停用对应的运行容器）。

### 目录与调用

- **目录**：data-plane 的插件目录按作用范围划分：已发布插件只在所属空间可见，草稿只在绑定它的试跑会话中可见。
- **白名单**：试跑会话的白名单输入 = 角色白名单 ∪ 绑定的草稿工具；PDP 函数不变。
- **对插件的每次 RPC**（含 `initialize` 与 `tools/list`）：
  - `redirect: 'error'`；
  - 按流读取并设字节上限；
  - 设超时与并发上限；
  - 插件提供的字符串截断后才写日志。
- **参数**：≤ 16 KiB；拒绝句柄形态的值。
- **结果**：
  - 经标识规则检查（`packages/core/src/workspace.ts` 的 `sensitiveFindings`）；
  - 含令牌原文即拦截；
  - 照常经级别裁剪与输入防护。
- **回收与换绑**：先让 data-plane 把该运行容器移出目录，等到确认后再回收或换绑。
- **清单核对**：生产运行容器的清单杂凑必须等于批准时的值。

### 发布

- 草稿检查通过 → 作者提交 → 非作者的在职空间负责人审核。单负责人空间由租户管理员审核，审核人不得是作者。
- 批准时带杂凑，产生不可变版本，由对账循环装入生产运行容器。
- 不依赖 6.3，也不依赖 4.4（R96）。

### 试跑池（本 ADR 自行决定，不依赖 ADR-0041）

- 试跑会话只在 `pool = 'trial'` 的实例上运行，实例标记 `kernel_instances.trial = true`。
- data-plane 在凭据校验之后、PDP 之前核对"试跑实例 ⇔ 试跑会话"。试跑会话 = 绑定了草稿插件的会话；ADR-0041 接受后，也包括绑定了草稿 preset 的会话。
- 角色白名单内的写工具（如 `synth` 的写工具）在试跑会话中可见，但 PDP 判定之后不执行、不建审批，审计 `tool.write-skipped-trial`。
- 上限：`TRIAL_MAX_INSTANCES`、`TRIAL_SESSION_TTL_HOURS`、`TRIAL_IDLE_MINUTES`；空闲停止时删除状态目录。
- 每次调用复核作者仍持有 `plugin.author`；作者失去角色即关闭其试跑会话。

### 非生产运行时宿主

- **宿主类别**：`hostClassOf(pool)`：`trial` → `nonprod`；`''` 与 `release:<id>` → `production`；其他取值拒绝。`KernelRegistry.resolve(version, class)` 不回退。
- **资源与密钥**：独立的 cgroup 上限与宿主密钥（`platform/server/runtime-host-np`）；每实例设常驻内存与输出速率上限。
- **网络**：只接入 `kernel-np`。模型网关与 data-plane 在 `kernel-np` 上各有一个监听器，并核对监听类别。
- **类别声明**：runtime-host 以 `HOST_CLASS` 声明类别，server 核对。
- **按租户固定**：
  - 宿主同一时刻只承载一个租户的实例；
  - 换租户须等现有实例全部停止，再经 runtime-host 新增的 `POST /host/recycle` 让宿主进程退出并由重启策略拉起；由宿主的外部监督进程确认已重启且没有残留；
  - 其他租户在此期间请求试跑，得到 503 `trial-unavailable`。
- **崩溃与健康检查**：
  - 试跑实例放弃恢复后不做路由重启，路由进入冷却期；
  - 健康检查按宿主分开单飞；
  - 网关对非生产实例设并发上限，超出返回 429。

## 后果

- **正面**：
  - 开发者在本机 Docker Desktop 上即可编写、检查、试跑与提交插件；
  - 插件代码只在每次调用新建的无网络 gVisor 沙箱中运行，与运行器、DSH、工具总线、其他插件和其他租户隔离；
  - 调用之间不留状态；
  - 试跑实例与空间实例的故障域分开；
  - 不新增 DSH 接触面或第三方依赖；新增应用 `apps/plugin-runner` 复用 mcp-kit 与规格 034 的 OCI / `runsc` 做法。
- **负面 / 代价**：
  - 运行器容器持有 `runsc` 所需的 4 项能力，安全性依赖定制 seccomp 与（生产）用户命名空间；失陷的运行器由外部监督进程发现（R95）；所有 compose 形态（含单机生产）中控制密钥文件为 0444，逃逸到运行容器即可读到本容器的密钥，机密性只靠结构；本机开发形态没有 Yama，`ptrace` 的请求过滤挡不住附加同 uid 进程（R95、R102）；生产形态在 T001b 之前停用；
  - 每个运行容器多一个监督容器与一份密钥；每次调用多一次监督核对，每个运行容器的调用串行；
  - 每次调用多一次沙箱启动的时延（E1：宿主空闲时 p95 0.54 s，宿主负载下最高 2.66 s）；
  - 运行容器池是静态的；按租户固定使多租户并发试跑互相排队；
  - 插件只能是自包含的只读工具；
  - "≤ L2、只读"是声明，靠运行时检查与人工审核兜底（R98）；
  - 每个内核版本多一个常驻宿主。

## 对既有 ADR 的修订（本 ADR 接受时写入被修订的 ADR）

- **ADR-0003**：插件代码在插件运行容器的 gVisor 沙箱中运行；草稿试跑在非生产宿主的试跑池实例上；两者都按租户固定。
- **ADR-0009**：新增 `runtime-dsh-np`、`kernel-np`、插件运行容器与 `plugin-*` 网络。
- **ADR-0013**：试跑会话中，角色白名单内的写工具不执行、不建审批，审计 `tool.write-skipped-trial`。
- **ADR-0014**：非生产宿主使用同一启动基线；同容器同 uid 的残余风险限定在同一宿主类别，并因按租户固定而限定在同一租户内。
- **ADR-0017**：试跑实例放弃恢复后不做路由重启，路由冷却；健康检查按宿主单飞；非生产宿主换租户时重启。
- **ADR-0018**：
  - data-plane 增加 `kernel-np` 上的 MCP 监听器并核对监听类别；只出站接入 `plugin-*`；
  - 插件目录与作用范围；
  - 插件 RPC 禁止重定向，并设字节、时间与并发上限；
  - 参数与结果检查；回收前移出目录；
  - 试跑会话的白名单输入。
- **ADR-0020**：模型网关增加 `kernel-np` 监听器与监听类别核对；对非生产实例设每实例并发上限（429 `instance-busy`）。
- **ADR-0024**：新增平台密钥 `platform/server/runtime-host-np`、每个运行容器的 `platform/server/plugin-runner/<id>`、每个监督进程的 `platform/server/plugin-supervisor/<id>`，补充读取策略与轮换。
- **ADR-0030**：新服务与网络的 Helm、NetworkPolicy 与单机生产形态，在 4.6 恢复时交接；插件运行容器在 Kubernetes 中的形态与 `hostPath` 规则沿用规格 034（ADR-0039）；单机生产要求 `userns-remap`。
- **ADR-0033**：server → `runtime-dsh-np`、server → 插件运行容器、data-plane → 插件运行容器是新增的明文连接，在 4.12 恢复时交接；此前由独占网络、类别密钥与令牌绑定缓解。

## 验证方式

- **单测**：
  - 运行时池：按类别解析且不回退、冷却、按宿主单飞、非生产宿主按租户固定与换租户重启；
  - 插件运行器：密钥文件的打开与 `fstat` 校验（严格与形态两种模式）、运行时加固自检、cgroup 委派、seccomp 清单内容（7 种 `ptrace` 请求只按参数允许）、单次加载与租户固定、每次调用一个沙箱、残留核对、令牌绑定、OCI 规格（无网络、只读、uid 65534、cgroup）、沙箱内的钩子与 `process` 清理；
  - 监督进程：`Verdict` 只来自外部观察；回收、换租户与每次调用后的核对只认监督结果；
  - data-plane：插件目录、参数与结果检查、RPC 上限、移出确认。
- **隔离测试**：
  - 草稿可见性、作用范围、试跑写不执行；
  - 两个租户（演示租户与 e2e 租户）交替使用插件与试跑时，运行容器与非生产宿主在换租户时重启。
- **冒烟**：
  - 插件运行容器的能力恰为 4 项、运行器 `Seccomp: 2` 且 `security_opt` 引用定制清单、`PTRACE_POKEDATA` 被拒、零出站；
- **镜像检查**：`pnpm plugin-runner:image:check`（沙箱根清单、编译缓存、Sentry 继承 `oom_score_adj`、金丝雀）；
- **生产形态**：规格 038 T001b（Linux 主机，阻断生产类别）；
  - `runsc` 自检；
  - `kernel-np` 只放通两个服务。
- **故障注入**：`pnpm stack:fault`（规格 038 AC12）。
- **接受闸门**：规格 038 的 E1，包括：
  - 容器内 `runsc` 的常驻运行器、每沙箱 cgroup、最小能力集合与 seccomp；
  - 密钥挂载；
  - 每次调用的时延；
  - 残留核对；
  - 监督进程形态 A（同规格 034 E13）；
  - 用户命名空间的安装前检查。

## 修订记录

- 2026-11-16 初稿（proposed），按协调者的范围调整改写为"连接器插件 + 非生产宿主"。
- 2026-11-16 按安全审查（3 高 3 中 4 低）与文档审查（5 项）修订（协调者决定）：
  - 采用 gVisor 加定制 seccomp；生产要求用户命名空间；
  - 每次调用使用新的执行环境；
  - 参数与结果检查（R98）；RPC 上限；
  - 令牌 `aud` 改为插件 uuid；回收前先移出目录；
  - 密钥文件校验；模块钩子；
  - 兜底审核人不得是作者；
  - 试跑池决策写入本 ADR；
  - `amends` 增加 ADR-0013 / 0020 / 0024 / 0030 / 0033。
- 2026-11-16 安全复审的条件修改：
  - 沙箱 `/tmp`、`/dev/shm` 不可写，调用后残留核对；
  - 删除 `process.getBuiltinModule` / `process.binding`；
  - 用户命名空间的部署时检查与自检。
- 2026-11-16 按文档复审修订（协调者决定）：
  - gVisor 改用规格 034 的容器内调用形态（每次调用一个 `runsc` 沙箱），不再使用 Docker 级 `runtime: runsc`，因为 Docker Desktop 没有受支持的安装方式；
  - 明确运行器所需的 6 项能力、定制 seccomp、生产用户命名空间、每沙箱 cgroup 与签名校验的 `runsc` 下载；
  - "一套部署一个租户"改为按租户固定（同规格 034 H1）：插件运行容器与非生产宿主在换租户时重启；
  - 标识规则改为引用 `packages/core/src/workspace.ts` 的 `sensitiveFindings`。
- 2026-11-16 按安全复审（两项高危，协调者决定）修订：
  - 采用规格 034 的外部监督进程（compose 形态 A，Kubernetes 形态 B 边车）；重启、残留、实例标识与租户固定的解除只认监督进程的观察；
  - 每个运行容器与每个监督进程各一份密钥；
  - 生产形态缺少用户命名空间时停用全部插件，包括试跑。
- 2026-11-16 按规格 038 T001（E1）实测修订（协调者决定）：
  - 运行器能力 6 项改为 4 项（`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`）；
  - 控制密钥：E1 (c) 不成立（compose 文件 secret 无法呈现 uid 0、0400），改为 `lstat` 形态检查，机密性由专用沙箱根保证，宿主文件由 `stack:up` 在 0700 目录中生成为 0444；Kubernetes Secret 卷仍严格检查；"考虑过的方案"第 8 项；
  - 定制 seccomp 增加 `pivot_root`、`ptrace` 按参数只允许 7 种请求；冒烟断言 `Seccomp: 2`；生产要求 Yama `ptrace_scope ≥ 1`；开发形态残余风险 R102；
  - 专用只读沙箱根、预建 `/plugin`、不设 `oomScoreAdj`、`/tmp` 与 `/dev/shm` 显式只读；cgroup 委派；每沙箱 256 MiB / pids 64 / 1 核；调用前后残留核对与降权清除；
  - 钩子对所有导入方生效，内置模块改为允许清单，新增 `@guling/mcp-kit/plugin` 入口，删除 `WebAssembly`；
  - 冷启动：构建时擦除类型与只读编译缓存，不引入打包工具；p95 ≤ 1.5 s 为 E3 在宿主空闲时的目标。
- 2026-11-16 按复审（文档：修复后批准；安全：修复后通过）修订，协调者决定：控制密钥改为 `O_NOFOLLOW` 打开并 `fstat` 同一描述符、缺省严格、compose 只查形态、chart 禁止形态模式，Kubernetes 投射卷符号链接交接 4.6；0444 在所有 compose 形态中可被容器内读取，机密性只靠结构；运行器运行时加固自检（seccomp、NNP、能力掩码、金丝雀）；cgroup 委派须确认不能放宽自身上限，监督进程核对运行容器上限；Yama 改为恰为 1；生产形态结论改为"预期，由 T001b 验证"，T001b 之前生产类别停用；增加镜像检查。
- 2026-11-16 修订已复审通过（autonomous, 2026-11-16）；`oom_score_adj` 由 util-linux `choom` 设置；`PLUGIN_PRODUCTION_CLASS`（T001b 之前停用生产类别）属本 ADR 范围。
- 2026-11-16 实施修订（规格 038 设计修订记录"实施"第 6、7 项与审查修订 M2）：开发形态的 `RUNNER_CGROUP_ROOT_LIMITS=supervised`（只限试跑类别，`/state.rootLimits` 报告，server 只在 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 时使用）与生产形态安装前检查结果的交付方式（`PLUGIN_HOST_PRECONDITIONS=verified`）；两者都只放宽本机开发形态（只承载合成数据，R102），生产形态与生产类别不变。
- 2026-11-17 按独立安全审查修订：宿主前提检查与 `NODE_ENV` 无关；`shape` 密钥检查与 `supervised` 上限只在显式接受的开发形态（`GULING_ALLOW_DEV_PLUGIN_HOST=1`）中使用，且不在 `userns-remap` 宿主上；server 只能单副本（非生产宿主的租户固定与运行容器隔离名单在进程内存中）；4.6 的 `chart:check` 必须拒绝 `GULING_ALLOW_DEV_PLUGIN_HOST`、`RUNNER_KEY_CHECK=shape` 并要求 server 单副本。每位作者同时最多占用一个试跑运行容器。

## 修订（ADR-0044 / ADR-0045 / ADR-0047，2026-11-17，开发阶段接受）

- 按 [ADR-0044](0044-personal-instances-gvisor-network-boundary.md)、[ADR-0045](0045-personal-instance-capabilities-and-profile-preparation.md)、[ADR-0047](0047-plugin-markets-review-install-scope-supply-chain.md)"对既有 ADR 的修订"写入。原决策正文保留供追溯；新决策随步骤 9.3、9.5 实施落地，落地前现有实现的行为不变。Linux / 生产形态的前提见上述 ADR 的"前提"一节。
- ADR-0044：试跑池继续承载连接器插件与草稿 preset 的试跑（ADR-0014 基线，不加载 DSH 插件）；DSH 插件的创作与试用在创作实例中，运行于非生产个人宿主 `runtime-dsh-pn-*`，沿用 `hostClassOf` 不回退规则。
- ADR-0045：创作实例的组合 = 个人能力集 + 显式开启的 `tool-plugin-manager` + Creator 随包 skill（PX-E7：没有 Creator 预设与 `tool-cordis`）；规格 038 的连接器插件试跑不变。
- ADR-0047：本 ADR 的草稿 → 试跑 → 非作者审核 → 发布流程被插件市场复用；连接器插件（`.gplugin.json`）本身不变，暂不进入市场。
