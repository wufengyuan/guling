---
status: approved (autonomous, 2026-11-16)
spec: 038-connector-plugins
adrs: [ADR-0043, ADR-0003, ADR-0009, ADR-0010, ADR-0013, ADR-0014, ADR-0016, ADR-0017, ADR-0018, ADR-0019, ADR-0020, ADR-0022, ADR-0024, ADR-0030, ADR-0033, ADR-0039]
---

# 连接器插件的开发、草稿试跑与发布 设计

- ADR-0022 不变：PDP 的函数与策略表不变。试跑会话的白名单输入增加绑定的草稿工具；这是会话属性，与规格 036 的 `preset_tools` 同类。
- 不新增 DSH 接触面。
- 新增应用 `apps/plugin-runner`，理由见"被否决的更简单方案"第 2–5 项。
- 试跑底座的决策在 ADR-0043 中，不依赖 ADR-0041。

## 方案

### 1. 总览

```
开发者本机：pnpm plugin:new → 编写 → pnpm plugin:try / 测试 → pnpm plugin:pack → p-xxx-<hash>.gplugin.json
                                                                                      │ 工作台上传
server ─ PluginService（草稿 / 检查 / 提交 / 审核 / 版本 / 停用）
       ─ RunnerPool（按租户固定的分配、加载、移出确认后回收、生产对账；控制接口 + 类别密钥；gVisor 自检与用户命名空间前提）
             │ plugin-t1 / plugin-t2 / plugin-p1 / plugin-p2（每个运行容器独占的 internal 网络）
             ▼
       plugin-runner-*（受信运行器，容器内 root：6 项能力 + 定制 seccomp；生产要求 userns；同一时刻只服务一个租户）
       plugin-runner-*-sup（外部监督进程，独立 PID / 网络命名空间：cgroup inode、进程数、残留 cgroup 与卷 → Verdict，供 server 与 data-plane 判定）
             ├─ 控制接口 :7171（server）       ├─ MCP :8080（data-plane；运行器校验令牌 aud = 插件 uuid、租户、杂凑）
             └─ 每次 tools/list / tools/call：runsc --network=none run → 新的 gVisor 沙箱
                  （只读根、/plugin 只读、uid 65534、无能力、每沙箱 cgroup；node --permission + 钩子；stdin → stdout）
                  → runsc delete + 残留核对
data-plane ─ PluginCatalog（作用范围、规则、清单杂凑核对、移出确认）
           ─ PluginInvoker（禁止重定向、按流字节上限、超时、并发；参数检查；结果的 sensitiveFindings 与令牌拦截）
           ▲ MCP（kernel-np 监听，监听类别核对）
runtime-dsh-np（试跑池 DSH 实例，按租户固定）── kernel-np ── model-gateway（kernel-np 监听，非生产并发上限）
```

### 2. 开发套件（`packages/mcp-kit`、`packages/core`）

- **共用检查**（`packages/core/src/plugins/rules.ts`）：
  - `toolIntakeProblem(connector, tool, guard)`：从 `apps/data-plane/src/catalog.ts` 抽出，行为不变；
  - `pluginToolProblem(tool)`：只读、≤ L2、无 `identifiers` / `handleParams`、≤ 16 个工具；
  - `pluginBundleProblems(bundle)`：格式、名称、只允许 `.ts`、文件数与大小、路径、UTF-8、行长、双向与零宽字符、入口；
  - `bundleHash(bundle)`：SHA-256，按路径排序后依次对 `path \0 content \0` 计算；
  - `manifestHash(tools)`：对规范化工具清单（名称、标题、描述、参数结构、`_meta.guling`）计算；
  - `bundleAdvisories(bundle)`：提示项及其位置；
  - `pluginArgsProblem(args)`：序列化后 ≤ 16 KiB；递归检查字符串值是否为句柄形态（规格 012 的句柄格式）；
  - `pluginResultProblem(result, token)`：
    - 标识规则：复用 `packages/core/src/workspace.ts` 已有的 `sensitiveFindings`（工作区与指令文本已在用的同一套规则），不另写一份；
    - 令牌原文；
    - 只返回规则名。
- **mcp-kit**：
  - `defineConnector(def)`：纯定义；
  - `createConnector` 接受它的结果；
  - `mcp-kit/dev` 的 `tryTool(dir, tool, args, opts)`：
    - 以与沙箱相同的 stdin / stdout 协议在本机子进程中执行；本机不启用 gVisor 与钩子，只做格式一致；
    - 依次执行收录检查、插件规则、`pluginArgsProblem`、`pluginResultProblem`；
    - 按 `purpose` 裁剪并展示结果。
- **模板**（`packages/mcp-kit/template/`）：
  - `package.json`：依赖只有 `@guling/mcp-kit` 与 `zod`；
  - `src/main.ts`、`src/tools.ts`、`src/reference.ts`（合成）；
  - `test/tools.test.ts`、`README.md`。
- **命令**（`tools/plugin/src/cli.ts`，根 `package.json` 登记 `plugin:new` / `plugin:try` / `plugin:pack`）：
  - `pack` 依次运行检查、该目录的 `vitest run`，再只取 `src/**/*.ts` 写出源码包；
  - `plugins/` 加入 `pnpm-workspace.yaml` 与 `.gitignore`。
- **示例**：`packages/mcp-kit/examples/plugin-bmi/`（`p-bmi`，按合成参考表计算 BMI 分级，L0）。

### 3. 插件运行容器（`apps/plugin-runner`）

形态与规格 034（ADR-0039）的形态 A 相同：受信的运行器在自身容器内调用 `runsc`，为每次调用启动一个新的 gVisor 沙箱。不使用 Docker 级 `runtime: runsc`，因为 Docker Desktop 没有受支持的安装方式（协调者 2026-11-16 决定）。

- **文件**：
  - `src/main.ts`：运行器，PID 1，容器内 root，受信代码；
  - `src/control.ts`：控制接口；
  - `src/mcp.ts`：MCP Streamable HTTP，从 mcp-kit 的 `createConnector` 抽出共用部分；
  - `src/oci.ts`：生成 OCI 规格；
  - `src/runsc-args.ts`：固定的 `runsc` 参数，与规格 034 共用同一模块或同一份约束；
  - `sandbox/child.ts`：沙箱内引导；
  - `sandbox/hooks.ts`：模块钩子；
  - `image/`：`Dockerfile`、`gvisor.lock.json`、`seccomp-plugin-runner.json`。
- **启动**：
  1. 读取 `RUNNER_CLASS`、`RUNNER_ID`、`LISTEN_HOST`、总线公钥文件与控制密钥文件。
  2. 控制密钥文件 `fstat`：要求 `uid === 0` 且 `(mode & 0o777) === 0o400`，否则以码 78 退出（M2）。
  3. **`runsc` 自检**：
     - `runsc --version` 等于 `gvisor.lock.json` 中的版本；
     - 以探针 OCI 规格运行一次沙箱，确认：只有回环接口；uid 为 65534；根文件系统只读；`/tmp` 与 `/dev/shm` 不可写；每沙箱 cgroup 生效（`memory.max`、`pids.max`）；
     - 结果写入 `/state.sandbox`，失败时为 `'unavailable'`，server 不使用该运行容器。
  4. **用户命名空间**：读 `/proc/self/uid_map` 写入 `/state.userns`，只作诊断；判定依据是安装前检查（第 3a 节）。
  5. 生成 `bootNonce`，清空 `/run/plugin`，监听 7171 与 8080。
- **`POST /load`**（每次启动只接受一次）：
  1. 请求 `{ tenantId, pluginId, pluginName, bundle, bundleHash }`。
  2. 校验杂凑与 `pluginBundleProblems`，固定租户与插件 uuid。
  3. 写 `/run/plugin/src/**`（root，0444）。
  4. 以一次 `list` 沙箱验证可加载（≤ 20 秒），把清单缓存在运行器内存中。
  5. 返回 `{ bootNonce, ready }`；失败时返回固定原因，随后运行器退出。
- **MCP 接口**（运行器实现）：
  - **令牌校验**：
    - `verify(token, { aud: pluginUuid, sub: 'data-plane' })`；
    - `runner = RUNNER_ID`，`bundle = 已加载杂凑`，`tenantId = 固定的租户`；
    - `typ` 为 `catalog` 或 `connector`（绑定工具）。
  - **请求体**：≤ 32 KiB，不支持批量。
  - **`initialize` / `tools/list`**：返回加载时的清单，不含任何调用数据。
  - **`tools/call`**：
    1. 新建沙箱：`/run/plugin/calls/<callId>/` 下写 `config.json` 与只读的请求文件。
    2. 执行 `runsc --network=none --root=/run/plugin/runsc run --bundle … <callId>`，参数由 `runsc-args.ts` 固定。
    3. 沙箱进程的 stdout（≤ 256 KiB）为一个 JSON 响应。
    4. 超时 10 秒即 `runsc kill <callId> KILL`。
  - **清场**（N1，每次调用后）：
    1. `runsc kill` → `runsc delete --force` → 删除沙箱 cgroup 与 `calls/<callId>`。
    2. 核对：`runsc list` 为空；沙箱 cgroup 不存在；运行器容器的进程表中没有 uid 65534 的进程（扫描 `/proc/*/status` 的 `Uid`）。
    3. 有残留即拒绝下一次调用并退出（换新容器），日志 `plugin.runner-residue`（`warn`）。
  - 连续 5 次沙箱异常时，运行器退出。
  - 令牌从不写入沙箱的输入、环境或文件。
- **OCI 规格**（`oci.ts`）：
  - `process`：
    - `user` 为 65534:65534，`noNewPrivileges: true`，能力集合为空；
    - `args` = `node --permission --allow-fs-read=/opt/app --allow-fs-read=/plugin --disallow-code-generation-from-strings --import /opt/app/apps/plugin-runner/sandbox/hooks.ts /opt/app/apps/plugin-runner/sandbox/child.ts`；
    - `env` 只有 `GULING_CRYPTO`。
  - `root`：运行器镜像的根文件系统，`readonly: true`。
  - `mounts`：
    - `/plugin` ← `/run/plugin/src`，`ro`；
    - `/tmp` 与 `/dev/shm` 为只读的空 tmpfs（`ro,nosuid,nodev,noexec`）；
    - 不挂载控制密钥、总线公钥或任何其他目录。
  - `linux`：
    - 命名空间全新（pid、ipc、uts、mount、network）；
    - `cgroupsPath` = `/guling-plugin/<callId>`；
    - `resources`：内存 256 MiB（swap 等于 memory）、pids 32、CPU 0.5 核，由 E1 校准。
  - 每沙箱 cgroup 为必需（同规格 034 M1）；E1 验证在嵌套容器中可用，不可用即插件停用。
- **沙箱内引导**：
  - `hooks.ts`：以 `module.registerHooks({ resolve })` 拒绝以下导入：
    - 内置模块 `vm`、`inspector`、`net`、`http`、`https`、`http2`、`tls`、`child_process`、`worker_threads`、`cluster`、`dgram`、`dns`、`fs`、`fs/promises`、`module`、`v8`、`repl`（含 `node:` 前缀与子路径）；
    - `data:`、`http:`、`https:`；
    - 不在 `/plugin` 或白名单包（`@guling/mcp-kit`、`zod`）之下的导入。
  - `child.ts`：
    - 导入插件代码之前删除 `process.getBuiltinModule`、`process.binding` 与 `process._linkedBinding`（N2）；
    - `import('/plugin/main.ts')` 取默认导出，校验名称与 `pluginToolProblem`；
    - 从 stdin 读请求：`list` 输出清单（`z.toJSONSchema`）；`call` 以 zod 校验参数后执行 `handler`，输出 `{ structured | text | failure }`；
    - 完成后退出。
  - 这些只是纵深防御；主要边界是 gVisor 沙箱（无网络、独立内核与进程表、只读根、uid 65534、每沙箱 cgroup）。
- **运行器的能力**（审查意见：运行器持有 `runsc` 需要的能力，必须写明）：
  - 与规格 034 相同：`cap_drop: [ALL]`，只加回 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`、`SETPCAP`、`SETFCAP`（E1 确认最小集合，多余的删除）；
  - 这些能力只属于受信的运行器；沙箱内的插件进程能力集合为空；
  - 外层定制 seccomp 允许清单（`seccomp-plugin-runner.json`），显式拒绝项与规格 034 C1 相同：`bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_*`、模块装载、`kexec`、跟踪他进程等，允许项由 E1 在调用 `runsc` 时实测得出；
  - `no-new-privileges`、只读根文件系统、默认 AppArmor；
  - 生产形态必须启用用户命名空间（`userns-remap`），使这些能力只作用于命名空间内的资源（同规格 034 C1）。
- **`runsc` 的供应链**：
  - `image/gvisor.lock.json` 记录版本、各架构的下载地址、SHA-512 与发布签名；
  - 构建时校验签名与摘要，失败即构建失败（同规格 034）；
  - 升级按 `gvisor.lock.json` 的变更评审。
- **容器参数**：

  | 项 | 试跑 `plugin-runner-t{1,2}` | 生产 `plugin-runner-p{1,2}` |
  |---|---|---|
  | `user` / `cap_drop` / `cap_add` | `0:0` / `ALL` / `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`、`SETPCAP`、`SETFCAP` | 同左 |
  | `security_opt` | `no-new-privileges:true`、`seccomp=./seccomp/plugin-runner.json` | 同左 |
  | `read_only` | 是 | 是 |
  | tmpfs | `/run/plugin`（`size=32m,mode=0755,nosuid,nodev`，含 `runsc` 状态与每次调用目录）、`/tmp`（`size=4m,mode=0755,noexec,nosuid,nodev`） | 同左 |
  | cgroup | 可委派的 cgroup v2（规格 034 E2 的做法），供每沙箱 cgroup 使用 | 同左 |
  | `mem_limit` / `cpus` / `pids_limit` | 768m / 1 / 256 | 1g / 1 / 256 |
  | `restart` | `always` | `always` |
  | 网络 | 独占 `plugin-t{n}` | 独占 `plugin-p{n}` |
  | secrets | 本运行容器自己的控制密钥、总线公钥 | 同左 |
  | 监督容器 | `plugin-runner-t{n}-sup`（第 3a 节） | `plugin-runner-p{n}-sup` |
  | compose profile | `plugins` | 同左 |

  数值由 E1 校准；内存要容纳运行器、`runsc` Sentry 与 gofer，以及一个沙箱。
- **按租户固定**（同规格 034 H1）：
  - `load` 固定租户；令牌的 `tenantId` 必须等于固定的租户；
  - 换租户只能先回收（容器重启），由 server 在分配时保证；
  - 运行器自身也拒绝第二次 `load`。

### 3a. 外部监督进程（沿用规格 034 设计第 4.2、4.4 节）

运行器持有 `runsc` 需要的能力，沙箱一旦被突破，运行器就可能失陷。因此重启、残留、实例标识与租户固定的解除，一律由外部监督进程从运行器之外观察确认，**从不采用运行器自己报告的值**（安全复审两项高危，协调者决定）。机制与规格 034 设计第 4.2 节相同，这里只列与插件相关的差异：

- **形态**：
  - compose 采用形态 A：每个运行容器配一个独立容器 `plugin-runner-<id>-sup`，有自己的 PID 与网络命名空间，只接入自己的内部网络 `plugin-<id>-sup`（server 与 data-plane 只出站，运行器不在该网络上）；
  - Kubernetes 采用形态 B：同 Pod 边车，需要 `set*id` 参数过滤的 seccomp（uid / gid 只允许 `{0, 65534}`）与不可转储的监督进程，均按规格 034 第 4.2 节，随 4.6 交接；
  - 监督进程 uid 10002，无能力，只观察，不重启。
- **观察对象**（形态 A）：
  - 运行容器的 `cgroup_parent` 固定为该运行容器独有的 `guling-plugin-<id>.slice`，监督容器只读绑定这一个 slice；
  - 运行器的每次调用目录与 `runsc` 状态目录改为该运行容器独有的命名卷（`plugin-<id>-calls`、`plugin-<id>-runsc`），采用规格 034 的 tmpfs 驱动命名卷（`nosuid,nodev,noexec`、模式 0700），调用参数永不落盘；以只读方式挂给监督容器。运行器启动时清空这两个卷；结果只有在调用后的监督 `verify` 通过后才放行；源码包目录 `/run/plugin/src` 仍为 tmpfs。
- **`Verdict`**（`GET /v1/verify`，见接口改动）：
  - `clean`：`cgroup.procs` 行数等于登记的基线（init 与运行器，由 E1 实测确定）、没有残留的子 cgroup（`/guling-plugin/<callId>`）、两个卷为空；
  - `processCount`、`residualCgroups`、`callsDirEmpty`、`runscStateEmpty`；
  - `runnerInstance`：运行容器 cgroup 目录的 inode 号。
- **谁据此做什么**：
  - **每次调用之后**（data-plane）：
    - 每个运行容器的并发上限改为 1（`PLUGIN_INFLIGHT = 1`），这样调用之间的基线是严格的；
    - 调用返回后，data-plane 向该运行容器的监督进程取 `verify`；不 `clean`，或 `runnerInstance` 与分配时记录的值不同，即把该运行容器移出目录、拒绝后续调用，并通知 server 回收（`plugin.runner-anomaly`，原因 `residue` / `instance-changed`）；
    - 下一次调用要等这次 `verify` 通过之后才放行。运行器自己的残留核对（设计第 3 节）保留为纵深防御。
  - **加载之前**（server）：`verify` 为 `clean`，并记录 `runnerInstance`；分配行保存这个值，不再保存运行器的 `bootNonce`。
  - **回收、换绑与解除租户固定**（server）：
    1. 移出目录并收到确认后，先取 `verify`，再 `POST /recycle`。
    2. 再次 `verify`：只有 `runnerInstance` 已改变、且新实例 `clean`，才认为重启生效、租户固定解除，然后删除分配行。
    3. 运行器不退出，或实例标识未变 → 移出池（运维处置之前不再分配），告警 `plugin.runner-anomaly`（原因 `recycle-unobserved`）。
  - **状态轮询与生产对账**：以监督进程观察到的 `runnerInstance` 变化判定重启，不采用运行器的 `/state`。
- **监督进程不可用**：崩溃或不可达时，该运行容器视为不可用（不能核对即不分配、不调用）。全部运行容器都不可用时，插件 503 `plugins-unavailable`。
- **密钥**：每个运行容器一份控制密钥（`platform/server/plugin-runner/<id>`），每个监督进程一份密钥（`platform/server/plugin-supervisor/<id>`），彼此不同，也不按类别共用。监督进程只认 server 与 data-plane 的请求（只读接口）。4.12 恢复后改为 mTLS 身份（同规格 034）。
- **用户命名空间与 seccomp**：与规格 034 形态 A 相同，不从运行器内部读取。由安装前检查核对部署配置（compose `security_opt` 与守护进程 `userns-remap`），并由故障注入 G6 在实际环境中证明。运行器读 `/proc/self/uid_map` 只作诊断，不作判定依据。
- **非生产运行时宿主**：`runtime-dsh-np` 同样配一个形态 A 的监督进程 `runtime-dsh-np-sup`。
  - 换租户时，server 以它观察到的 cgroup inode 变化与进程数基线（只有 runtime-host）确认宿主已重启且没有残留实例，才固定新租户；
  - runtime-host 的 `/healthz.bootNonce` 只作诊断。

### 4. server 编排（`packages/core/src/plugins/`、`apps/server/src/plugins/`）

- **配置**：
  - `PLUGINS_ENABLED`；
  - `PLUGIN_RUNNERS`：`[{ id, class, control, mcp }]`；
  - `PLUGIN_SUPERVISORS`：`[{ runnerId, url }]`，每个运行容器一个；
  - 每个运行容器一份控制密钥（OpenBao `platform/server/plugin-runner/<id>`），每个监督进程一份密钥（`platform/server/plugin-supervisor/<id>`）。
  启动检查：id 唯一、地址互不相同、每个运行容器都有监督进程、密钥 ≥ 16 个字符且两两不同。
- **启用前提**（AC14），任一不满足时插件功能 503 `plugins-unavailable`，并告警：
  - 每个运行容器 `/state.sandbox = 'gvisor'`（`runsc` 自检通过，含每沙箱 cgroup），且类别与配置一致；
  - 生产形态（`NODE_ENV=production`）要求用户命名空间：安装前检查 `docker info` 的 `SecurityOptions` 含 `name=userns`，并核对 compose `security_opt`（同规格 034 第 4.4 节的生产条件）。不满足时停用**全部**插件运行容器，包括试跑与生产两类；
  - 每个运行容器都有可用的监督进程，且 `verify` 为 `clean`（第 3a 节）；
  - 按租户固定（替代原"单租户"约束）：分配只选空闲、或已固定为同一租户且加载了同一杂凑的运行容器；固定为其他租户的运行容器须先按回收流程重启。
- **`RunnerPool`**：
  - **分配**：定义者函数 `plugin_runner_claim(p_class, p_candidates)` 以咨询锁原子地选出未分配的运行容器并插入分配行（`loading`）。函数只返回运行容器 id。
  - **加载**：
    - 监督 `verify` 为 `clean`，且 `GET /state` 是 `loaded = null`、`sandbox = 'gvisor'`，否则先回收，并等监督观察到新实例（≤ 30 秒）；
    - 然后 `POST /load`，成功即记下监督观察到的 `runner_instance` 并置为 `ready`；
    - 最后调用 data-plane 的 `refreshPluginCatalog(runnerId)`，取得清单与问题列表。
  - **回收与换绑**（M1）：
    1. `evictPluginRunner(runnerId)`：data-plane 移出目录、拒绝新调用、等待进行中的调用（≤ 15 秒，超时即中止），然后确认。
    2. 收到确认后才 `POST /recycle`。
    3. 监督观察到 `runnerInstance` 已改变且新实例 `clean` 后，才删除分配行（解除租户固定）。
    没有确认，或监督未观察到重启时，该运行容器移出池并告警（第 3a 节）。
  - **空闲回收**（每 60 秒）：试跑分配满足以下全部条件时回收：
    - 没有绑定它的活动会话；
    - 没有进行中的检查；
    - `last_used_at` 早于 `PLUGIN_TRIAL_IDLE_MINUTES`。
  - **状态轮询**（每 10 秒，向监督进程）：`runnerInstance` 变化、不 `clean`，或运行容器 / 监督进程不可达时，试跑分配置为 `restarted`，随后按回收流程处理；生产分配交给对账。
  - **生产对账**（每 30 秒）：每个 `active` 且有当前版本的插件，必须有一个 `ready` 的生产分配，且杂凑、监督观察到的 `runnerInstance`、清单杂凑都一致。
    - 否则先移出目录，再重新加载；
    - 10 分钟内重新加载 ≥ 3 次即 `suspended` 并告警；
    - 没有空闲运行容器时为 `pending-capacity`。
  - **server 启动**：按回收流程回收全部试跑分配；生产分配进入对账。
- **检查**：
  - 分配试跑运行容器、加载、取得清单与问题；同一事务写回草稿与审计；
  - 结果 `passed` 时保留分配，供紧接着的试跑复用（同一作者、同一杂凑）；否则回收。

### 5. data-plane（`plugin-catalog.ts`、`plugin-invoker.ts`、`rpc.ts`、`catalog.ts`）

- **`mcpRpc` 收紧**（对所有连接器生效，只收紧）：
  - `redirect: 'error'`；
  - 响应按流读取，带字节上限（运维连接器 4 MiB，插件见下）；
  - 非 200 与超限一律按固定错误处理。
- **日志**：`catalog.ts` 写 `catalog.tool-skipped` 等日志前，对插件或连接器提供的字符串（工具名、问题文本）去掉控制字符并截断到 64 个字符（新函数 `logSafe`）。
- **插件目录**：
  - 每 10 秒，以及收到 `refreshPluginCatalog` 时，调用定义者函数 `plugin_catalog_assignments()`，读取运行容器 id、`tenant_id`、`space_id`、类别、插件 uuid 与名称、`draft_id` / `version_id`、`bundle_hash`、期望的清单杂凑与状态；
  - 对 `ready` 的分配，并行执行 `initialize` 与 `tools/list`：
    - 令牌：`typ: catalog`，`aud` = 插件 uuid，`runner`，`bundle`；
    - 上限：5 秒，128 KiB；
  - 收录检查用 `toolIntakeProblem` + `pluginToolProblem`，并计算清单杂凑；生产分配的清单杂凑 ≠ 期望值时不收录，告警 `plugin.manifest-mismatch`；
  - 与运维连接器的 `RegistryCatalog` 分开刷新。
- **`evictPluginRunner`**：
  1. 把该运行容器标为 `evicting`，此后的调用一律返回"插件暂不可用"。
  2. 等待该运行容器的进行中调用计数归零（≤ 15 秒）；超时即中止这些调用。
  3. 删除目录条目，返回确认。
- **会话视图**：
  - `auth_tool_context` 返回会话的 `plugin_drafts`；
  - 可见集合 = 运维连接器条目 ∪ 本租户本空间的生产插件条目 ∪（试跑会话）`plugin_drafts` 中杂凑与运行容器都一致的试跑条目；
  - 试跑会话传给 PDP 的角色白名单 = 空间角色白名单 ∪ 绑定的草稿工具；
  - 试跑会话中，写工具在 PDP 判定之后不执行、不建审批，审计 `tool.write-skipped-trial`（ADR-0043 修订 ADR-0013）。
- **`PluginInvoker`**，依次执行：
  1. `pluginArgsProblem`：超过 16 KiB 或含句柄形态的值即拒绝，不调用插件，审计 `tool.plugin-args-blocked`。
  2. 每运行容器并发上限 1（`PLUGIN_INFLIGHT`，第 3a 节），取不到即"插件繁忙，请稍后再试"。
  3. 签发调用令牌（`aud` = 插件 uuid、`runner`、`bundle`、绑定工具、60 秒）。
  4. 调用：`redirect: 'error'`，按流读取，256 KiB 上限，15 秒超时。
  4b. 调用返回后向监督进程取 `verify`（第 3a 节），不 `clean` 或实例改变即移出目录并通知 server；通过之后才释放并发名额。
  5. `pluginResultProblem(result, token)` 命中即拦截整个结果，返回固定文本，审计 `tool.plugin-result-blocked { rule }`。
  6. 照常经级别裁剪、输入防护（规格 014）与句柄回显检查。
- **监听类别**：data-plane 在 `kernel` 与 `kernel-np` 上各有一个 MCP 监听器。凭据校验之后、PDP 之前比较实例类别（`kernel_instances.trial`）与监听类别，不一致即"身份校验失败"，审计 `tool.identity-mismatch { kind: 'listener' }`。

### 6. 试跑会话与试跑底座

- **试跑底座**（ADR-0043 的"试跑池"一节；本规格与规格 036 中先实施者交付）：
  - `RuntimePool.acquire(..., pool)` 与 `routeKeyOf(..., pool)`，`pool` 缺省时路由键不变；
  - `kernel_instances.trial`；
  - data-plane 核对"试跑实例 ⇔ 试跑会话"，试跑会话 = `plugin_drafts is not null`，规格 036 实施后再加上 `preset_kind = 'draft'`；
  - 写不执行；
  - `TRIAL_MAX_INSTANCES`（2）、`TRIAL_IDLE_MINUTES`（5）、`TRIAL_SESSION_TTL_HOURS`（24）；
  - 作者复核：每次调用复核 `plugin.author`；成员角色变更事务把失去角色的作者的试跑会话列入待关闭；清扫器每 60 秒兜底。
- **建会话**：
  1. 校验 `pluginDraftIds`。
  2. `RunnerPool.ensureTrial(author, draft, hash)`。
  3. 在 `pool = 'trial'` 中取实例（非生产宿主）。
  4. 同一事务写会话行（`plugin_drafts` 快照，不可修改）与 `session.created` 审计。
  5. 激活事务对草稿 `for share` 复核。

### 7. 提交、审核与发布

- **状态**：
  - 草稿：`editing` → `submitted` → 批准（写版本，回到 `editing`）/ 退回 / 撤回（回到 `editing`）；
  - 插件：`active` / `suspended` / `retired`。
- **批准事务**：
  1. 锁草稿行与插件行。
  2. 复核：状态；`bundleHash` = 请求值 = `checked_bundle_hash`；检查 `passed`；审核人资格（非作者的在职 `space_owner`；单负责人且为作者时由租户管理员审核，审核人 ≠ 作者）；作者仍持有 `plugin.author`。
  3. 插入 `plugin_versions`，以写入行重算杂凑，不等即回滚并告警。
  4. 更新当前版本指针与状态。
  5. 写审计，失败即整体失败。
  上线由对账循环完成。
- **授权**：

  | 操作 | 作者 | 本空间其他 developer | space_owner（非作者） | 租户管理员（非作者） | 普通成员 / 临时授权 | 审计员 | 平台管理员 |
  |---|---|---|---|---|---|---|---|
  | 新建、上传、检查、试跑、提交、撤回 | ✓ | — | — | — | — | — | — |
  | 读草稿 | ✓ | 404 | 提交后 ✓ | 单负责人兜底时 ✓ | 404 | 元数据 | 404 |
  | 批准 / 退回 | — | — | ✓ | 兜底 ✓ | — | — | — |
  | 读已发布版本 | ✓ | ✓ | ✓ | ✓ | — | 元数据 | — |
  | 停用、重新启用 | — | — | ✓ | ✓ | — | — | — |

  新增 `Action`：`plugin.author`、`plugin.review`、`plugin.view`、`plugin.operate`。
- **工作台**：
  - Agent 工厂的"插件"标签：新建、上传、检查结果、开始试跑、提交与声明；
  - 审核列表与审核页：源码纯文本，不可见字符以 `\u` 转义显示；清单、检查、提示项与差异；
  - 控制台"插件"页：状态、停用、重新启用、`pending-capacity` / `suspended` / `plugins-unavailable` 提示。

### 8. 非生产运行时宿主与 `kernel-np`

- **运行时池**（`packages/core/src/runtime-pool.ts`）：
  - `HostClass`、`hostClassOf(pool)`、`KernelRegistry.resolve(version, class)` 与 `hosts()`；
  - 不回退；
  - 健康检查按宿主单飞，待删除重试与清扫异步执行；
  - 远程启动超时 `RUNTIME_LAUNCH_TIMEOUT_MS`；
  - 试跑放弃后不做路由重启，冷却 `NONPROD_CRASH_COOLDOWN_MINUTES`；
  - 事件带 `instanceClass`；非生产的 `instance.remove-failed` 持续 10 分钟才升为 `alert`。
- **server**：
  - 配置 `RUNTIME_HOSTS_NONPROD`、`RUNTIME_HOST_SECRET_NONPROD`（OpenBao `platform/server/runtime-host-np`）、`MODEL_GATEWAY_URL_NONPROD`、`TOOL_BUS_URL_NONPROD`；
  - 启动检查：地址不相交、密钥不同、版本为子集；
  - 按租户固定（R92）：server 记录非生产宿主当前固定的租户，以及 `runtime-dsh-np-sup` 观察到的实例标识。其他租户请求试跑时：
    - 宿主上仍有实例 → 503 `trial-unavailable`；
    - 宿主已空闲 → 调用 runtime-host 的 `POST /host/recycle`，等监督观察到实例标识改变且只有基线进程后，再固定新租户；
    - 监督观察到实例标识在有实例时改变 → 视为全部实例失败。
  - profile 与工具挂载按实例类别取地址；生产路由键不变。
- **runtime-host**：
  - `HOST_CLASS` 必填，`/healthz` 返回 `class` 与 `bootNonce`（`bootNonce` 只作诊断，判定以监督为准）；
  - 新增 `POST /host/recycle`（只在非生产宿主上启用，需宿主密钥）：没有运行中的实例时宿主进程退出，由重启策略拉起；有实例时 409；
  - 子进程 `oom_score_adj`；
  - 非生产宿主的常驻内存监视（`/proc/<pid>/status` 的 `VmRSS`，只读操作系统进程信息）与 stdout 速率上限；
  - 退出信息带 `limit`。
- **compose**：
  - `runtime-dsh-np`：同一镜像，`HOST_CLASS=nonprod`，2g / 2 CPU / `cpu_shares` 256 / 256 pids，`MAX_INSTANCES=2`，只接入 `kernel-np`；
  - server 不以 `depends_on` 等待它；
  - `runtime-dsh` 增加 `HOST_CLASS=production`。
- **model-gateway**：
  - `kernel-np` 监听器；
  - 监听类别核对：不一致返回 401（与凭据无效相同）并告警；
  - 非生产实例并发上限 8，超出 429 `instance-busy`。

### 9. 网络

| 网络（internal） | 子网 | 成员与监听 |
|---|---|---|
| `kernel`（不变） | 172.30.20.0/24 | `runtime-dsh`（7070）、model-gateway .40（8090）、data-plane .30（8091）、server（只出站） |
| `kernel-np` | 172.30.21.0/24 | `runtime-dsh-np` .20（7070）、model-gateway .40（8090）、data-plane .30（8091）、server（只出站） |
| `plugin-t1` / `plugin-t2` | 172.30.110.0/24、172.30.111.0/24 | `plugin-runner-t{n}` .10（7171、8080）；data-plane、server 只出站 |
| `plugin-p1` / `plugin-p2` | 172.30.112.0/24、172.30.113.0/24 | 同上 |
| `plugin-<id>-sup`（每个运行容器一个）、`runtime-dsh-np-sup` | 172.30.120.0/24 起，每个一个 /24 | 监督容器 .10（`/v1/verify`）；server、data-plane（只对插件运行容器）只出站；运行容器与宿主不在该网络上 |

- 插件运行容器零出站，彼此不可达，也到不了 `connectors` 网络。gVisor 的网络栈（netstack）只看到本容器的网络。
- `tools/stack/src/network-checks.ts`：`INTERNAL_NETWORKS` 增加五个网络，拓扑检查锁定成员集合；可达性探测：
  - `runtime-dsh-np` 只能到达两个端口；
  - 每个运行容器访问任何目标都失败。
  可达性探测经运行器的诊断入口执行（只在故障注入覆盖文件中启用），或由 G6 覆盖。

### 10. 故障注入（`pnpm stack:fault`）

- **文件**：
  - `tools/stack/src/fault.ts`（`cli.ts` 的 `fault` 子命令）；
  - `tools/stack/fault/host/`：`kill.js`、`oom.js`、`forkbomb.js`、`spin.js`；
  - `tools/stack/fault/p-fault/`：插件源码，只含 `.ts`，运行时以 `plugin:pack` 打包；
  - `deploy/compose/docker-compose.fault.yml`：只为 `runtime-dsh-np` 以只读方式挂入 `tools/stack/fault/host`。
- **准备**：
  - 在演示租户中建合成空间"故障注入"、合成开发者 `fault-dev` 与合成负责人 `fault-owner`；在 e2e 租户中建合成开发者 `fault-dev-2`；
  - 上传、检查并批准 `p-bmi`；
  - 上传并检查 `p-fault`。
- **负载**：
  - 生产侧：空间实例上 3 个会话，每秒 1 回合（脚本化模型，固定 200 ms），其中一个每回合调用 `synth` 与 `p-bmi`；
  - 试跑侧：`fault-dev` 的 2 个试跑会话，分别绑定 `p-fault` 与 `p-bmi` 的草稿。
- **执行与判定**：
  - 每项先测 30 秒基线，再注入，观察到结束后 60 秒，判定 P1–P7；
  - G 类由脚本化模型在试跑会话中调用 `p-fault` 的对应工具；
  - G8 由 `fault-owner` 批准并写入白名单后，在生产会话中调用；
  - **H1 换租户**：`fault-dev-2`（e2e 租户）在演示租户的试跑结束后开始试跑。断言：运行容器与非生产宿主先重启（监督观察到实例变化）再服务新租户；演示租户仍有试跑实例时，e2e 租户得到 503；全程 P1–P7 成立；
  - 结束时停用 `p-fault`、撤销白名单；
  - 输出写到 `.tmp/fault/<时间>.json`，任一不变量失败即退出码 1。
- **运行时机**：完成的定义中改动运行时池、runtime-host、插件运行器、data-plane 插件路径或 compose 运行时服务时，以及发布前。

### 11. 实测

- **E1（ADR-0043 的接受闸门）**，本机 Docker Desktop：
  - (a) 运行器容器内调用 `runsc` 的常驻形态（规格 034 形态 A），在定制 seccomp 与最小能力集合下可行。从 6 项能力起逐项去掉验证，记录最小集合；每沙箱 cgroup 在嵌套容器中生效；
  - (b) 沙箱内进程为 uid 65534、能力为空；看不到运行器的文件、进程与控制密钥；不能向运行器发信号；没有网络接口（只有回环）；
  - (c) compose 的 secrets 挂载呈现为 uid 0、0400；做不到时改用其他交付方式，修订设计并重新评审；
  - (d) `--permission`、`--disallow-code-generation-from-strings` 与 `registerHooks` 下，经符号链接的 `node_modules` 与 `.ts` 类型擦除能加载 mcp-kit；被拒模块与 `data:` 导入均失败；
  - (e) 每次调用一个新沙箱的时延（`p-bmi`，p50 / p95）；p95 > 1.5 秒时向协调者报告；
  - (f) 监督进程形态 A（同规格 034 E13）：只读绑定运行容器独有的 slice 与两个卷，`cgroup.procs` 行数的基线；运行容器重启后 cgroup inode 必变、未重启时不变；每次调用后 `verify` 的耗时；
  - (g) cgroup OOM 不跨容器；非 root 的 runtime-host 能调高 `oom_score_adj`；
  - (h) 校准各项资源上限；
  - (i) 生产形态的用户命名空间：安装前检查（`docker info` 与 `security_opt`）能可靠识别；G6 在 `userns-remap` 主机上证明生效（试点主机复测）；
  - (j) N1：沙箱内进程不能写 `/tmp`、`/dev/shm`、`/plugin`；`runsc delete` 后的残留核对（`runsc list`、cgroup、uid 65534 进程）能发现故意制造的残留，并拒绝下一次调用；
  - (l) 按租户固定：非生产宿主的 `POST /host/recycle` 与运行容器回收后，监督进程观察到的 cgroup inode 都会变化，耗时可接受；
  - (k) N2：删除 `process.getBuiltinModule` / `process.binding` 后，插件无法取得 `fs`、`net`、`child_process` 等内置模块；
  - **判定**：(a) 不成立时插件功能停用（AC14），并向协调者报告；(b)、(c)、(d) 不成立时修订 ADR-0043 并重新评审。
- **E2**：`stack:fault` 连续 3 次结论一致。
- **E3**：两个试跑运行容器满速调用（含 256 KiB 边界），加上非生产 DSH 实例满速运行，测量生产 p95 与 data-plane / server 的资源占用，校准各项上限。

## 接口改动

- **`docs/04-api/openapi/internal.yaml`**（tag `plugins`；`x-req` 为 REQ-FAC-004、REQ-DP-003、REQ-DP-008）：
  - **插件**：
    - `listPlugins` `GET /api/spaces/{spaceId}/plugins`；
    - `createPlugin` `POST …/plugins`；
    - `getPlugin`；`deletePlugin`（只限从未发布的插件）；
    - `retirePlugin` `POST …/{pluginId}/retire`；`resumePlugin` `POST …/{pluginId}/resume`；
    - `listPluginVersions`；`getPluginVersion`（含源码）。
  - **草稿**：
    - `getPluginDraft`；
    - `putPluginDraft`（`{ bundle }`，请求体 ≤ 1.5 MiB）；
    - `checkPluginDraft`（同步，≤ 60 秒）；
    - `submitPluginDraft`（`{ bundleHash, syntheticOnly }`）；
    - `withdrawPluginDraft`。
  - **审核**：`listPluginReviews`；`getPluginReview`；`approvePluginDraft`（`{ bundleHash }`）；`rejectPluginDraft`（`{ note }`）。
  - **会话**：`createSession.pluginDraftIds`（≤ 3）；`Session.pluginDrafts`、`trial`。
  - **实例**：`Instance.pool`（`production` | `release` | `trial`）。
  - **组件**：`PluginBundle`、`Plugin`、`PluginDraft`、`PluginCheck`、`PluginVersion`、`PluginReview`、`PluginToolManifest`。
  - **错误码**：
    - 404：`plugin-not-found`；
    - 400：`plugin-bundle-invalid`、`plugin-name-invalid`；
    - 409：`plugin-name-taken`、`plugin-limit`、`plugin-draft-locked`、`plugin-check-required`、`plugin-hash-mismatch`、`plugin-retired`；
    - 503：`plugin-runner-unavailable`、`plugins-unavailable`、`trial-unavailable`。
- **`docs/04-api/openapi/plugin-runner.yaml`**（新）：
  - `GET /healthz`（无认证，只返回 `{ ok }`）；
  - `GET /state`（`runnerId`、`class`、`bootNonce`、`sandbox`、`userns`、`tenantId`、`loaded`）；
  - `LoadRequest` 含 `tenantId`、`pluginId`、`pluginName`、`bundle`、`bundleHash`；
  - `POST /load`、`POST /recycle`（本运行容器自己的控制密钥）；
  - MCP 端点 `POST /mcp`：说明令牌声明 `aud` = 插件 uuid、`runner`、`bundle`，请求体 ≤ 32 KiB；
  - 错误码 `already-loaded`、`bundle-invalid`、`load-failed`、`not-ready`。
- **`docs/04-api/openapi/plugin-supervisor.yaml`**（新）：与规格 034 的监督接口同形，供插件运行容器与 `runtime-dsh-np` 使用：
  - `GET /v1/verify` 返回 `Verdict { clean, processCount, residualCgroups, callsDirEmpty, runscStateEmpty, runnerInstance, observedAt }`；
  - `GET /healthz`；
  - 带监督进程自己的密钥，只读。
- **`docs/04-api/openapi/data-plane-internal.yaml`**：
  - `refreshPluginCatalog` `POST /internal/plugins/refresh`（`{ runnerId }`，返回清单、问题与清单杂凑）；
  - `evictPluginRunner` `POST /internal/plugins/evict`（`{ runnerId }`，返回 `{ evicted: true, aborted }`）。
- **`docs/04-api/openapi/runtime-host.yaml`**：`/healthz` 增加 `class` 与 `bootNonce`；`Exit.limit`；新增 `POST /host/recycle`（宿主密钥；无运行中实例时宿主退出并由重启策略拉起，有实例时 409 `instances-running`；只在 `HOST_CLASS=nonprod` 时启用，否则 404）。
- **`docs/04-api/openapi/model-gateway.yaml`**：429 `instance-busy`；401 的监听类别说明。
- **`docs/04-api/mcp/guling-tools.md`**：插件工具一节，包括命名、试跑可见性、试跑中写工具不执行，以及固定错误文本：
  - "插件暂不可用"；
  - "插件繁忙，请稍后再试"；
  - "插件返回内容过大"；
  - "插件参数不能包含句柄"；
  - "插件返回了不允许的内容，已拦截"；
  - "插件暂不可用，请重新开始试跑"。
- 运行 `pnpm gen:contracts`。

## 数据改动

迁移 `packages/db/migrations/0035_plugins.sql`（实现时取下一个空号），随后运行 `pnpm db:docs`。全部表带 `tenant_id`，RLS enable + force；只授予 `guling_app`。data-plane 只经定义者函数读取。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `plugins (id, tenant_id, space_id, name, title, description, author_id null, status, current_version_id null, suspended_reason null, created_at, updated_at)` | 唯一（`tenant_id`, `name`）；名称约束；`status in ('active','suspended','retired')` | L1 加密:否 |
| `plugin_drafts (id, tenant_id, plugin_id unique, author_id, bundle jsonb, bundle_hash, state, check_status, checked_bundle_hash, check_manifest, check_manifest_hash, check_problems, check_advisories, checked_at, submitted_at, synthetic_only, review_note, updated_at)` | 状态约束；大小约束 | L1 加密:否（源码与合成或参考数据，R97） |
| `plugin_versions (id, tenant_id, plugin_id, version, bundle, bundle_hash, manifest, manifest_hash, author_id null, approved_by null, fallback, approved_at, created_at)` | 唯一（`plugin_id`, `version`）；不可变触发器（人员列只允许置空）；`approved_by <> author_id` 检查 | L1 加密:否 |
| `plugin_runner_assignments (runner_id primary key, tenant_id, class, plugin_id, draft_id null, version_id null, author_id null, bundle_hash, runner_instance text null, status, reloads, reload_window_start, assigned_at, last_used_at)` | `status in ('loading','ready','restarted','evicting')` | L1 加密:否 |
| `sessions.plugin_drafts jsonb null` | `[{ draftId, bundleHash, runnerId }]`，写入后不可修改 | L1 加密:否 |
| `kernel_instances.trial boolean not null default false` | 试跑底座；规格 036 已交付时跳过 | L0 加密:否 |
| 函数 | `plugin_runner_claim`、`plugin_catalog_assignments`（授予 data-plane 角色）；重建 `auth_tool_context`（`plugin_drafts`、实例 `trial`）、`member_erase`；下线登记表（四张表均为 `delete`） | — |

## 审计

| 事件 | 时机 | 载荷 |
|---|---|---|
| `plugin.created` / `plugin.draft-uploaded` / `plugin.checked` | 草稿 | `pluginId`、`bundleHash`、文件数与字节数 / 状态与问题数、`manifestHash` |
| `plugin.submitted` / `plugin.withdrawn` | 提交 | `bundleHash`、`syntheticOnly` |
| `plugin.approved` / `plugin.rejected` | 审核 | `versionId`、`version`、`bundleHash`、`manifestHash`、`fallback?`、意见长度 |
| `plugin.activated` / `plugin.suspended` / `plugin.resumed` / `plugin.retired` | 运维 | `versionId`、`runnerId`、原因 |
| `plugin.manifest-mismatch` | 清单不一致 | 期望与实际杂凑 |
| `session.created` | 试跑会话 | 增加 `pluginDrafts` |
| 工具审计（`tool.called` 等） | 插件工具 | 增加 `plugin: { id, draftId?, versionId?, bundleHash }`，试跑带 `trial: true` |
| `tool.write-skipped-trial` | 试跑中的写工具 | `sessionId`、`tool`、`decision` |
| `tool.plugin-unavailable` / `tool.plugin-args-blocked` / `tool.plugin-result-blocked` | 插件调用 | `tool`、`runnerId`、原因或规则名（不含内容） |
| `tool.identity-mismatch` | 监听类别 | `kind: 'listener'` |

审计失败即拒绝该次操作（ADR-0016）。停用、暂停与移出目录只收回访问，按 ADR-0016 的例外一定生效，审计以保存点写入，失败即告警。

## 安全与隐私影响

**插件代码的威胁模型**（不可信）：

| 攻击面 | 威胁 | 控制 |
|---|---|---|
| 宿主内核 | 沙箱逃逸 | 插件代码只在每次调用新建的 gVisor 沙箱中运行（独立 Sentry、只读根、uid 65534、能力为空、每沙箱 cgroup）；运行器容器 `cap_drop: [ALL]` 后只有 `runsc` 需要的 6 项能力，由定制 seccomp 约束；`no-new-privileges`；生产要求用户命名空间（宿主上不出现 root）；`runsc` 自检失败即停用（AC14） |
| 网络 | 外传、攻击内部服务 | 沙箱 `--network=none`（只有回环）；运行器容器独占 internal 网络；钩子拒绝网络模块；冒烟与 G6 |
| 平台凭据 | 读控制密钥、令牌、私钥 | 沙箱不挂载任何密钥或运行器目录；控制密钥 root 0400（运行器启动时校验）；令牌由运行器校验，从不进入沙箱；沙箱环境只有 `GULING_CRYPTO`；结果含令牌原文即拦截 |
| 令牌重放 | 用于其他连接器、插件或租户 | `aud` = 插件 uuid，绑定运行容器、杂凑、租户与工具，60 秒；网络上也不可达 |
| 调用之间与租户之间的数据 | 读到前一次调用、其他会话或其他租户的输入 | 每次调用一个新沙箱，结束后 `runsc delete` 与残留核对；清单在加载时得出且不含调用数据；运行容器按租户固定，换租户即重启 |
| 真实数据 | 获取或回传标识 | 不能声明标识与句柄；参数中的句柄形态值被拒绝；结果按标识规则检查；级别 ≤ L2 的声明不可验证，残余风险见 R98 |
| 资源 | fork 炸弹、内存与 CPU 耗尽、挂起、超大输出 | 每次调用的超时与输出上限；容器的 pids / 内存 / CPU 上限；data-plane 的字节、时间与并发上限；连续异常即换新容器 |
| 运行器与回收 | 失陷的运行器伪报已回收、阻止退出、隐瞒残留 | 外部监督进程（规格 034 形态 A，独立 PID 与网络命名空间）以 cgroup inode、进程数、残留 cgroup 与卷判定；每次调用后由 data-plane 核对；回收与解除租户固定只认监督观察到的实例变化；不能核对即不用 |
| 动态代码 | `eval`、`vm`、`data:` 导入、混淆 | `--disallow-code-generation-from-strings`、钩子、只允许 `.ts`、行长、双向与零宽字符拒绝、提示项（纵深防御，非主要边界） |
| 日志 | 日志注入、日志放大 | 插件提供的字符串去掉控制字符并截断到 64 个字符；插件输出不收集 |
| 模型层 | 输出中的注入、误导 | 输入防护；级别裁剪；人工审核源码；停用（R96） |

**其他方面**：
- **租户隔离**：RLS；跨租户只经只返回 id 的定义者函数；插件运行容器与非生产宿主按租户固定，换租户即重启（同规格 034 H1）。
- **PEP**：PDP 函数不变；白名单输入在试跑会话中增加绑定的草稿工具（只读、≤ L2）；PDP 之前核对监听类别与试跑会话种类。
- **出域**：插件零出站；试跑实例经网关的 `kernel-np` 监听器访问模型，EgressGuard 不变。
- **敏感数据**：模板、示例、`p-fault` 与负载都只用合成数据；提交时作者声明，审核人核对（R97）。

## 被否决的更简单方案

1. **运维部署插件**：每次迭代都要运维；保留为访问上游系统的连接器的途径。
2. **data-plane 进程内运行**（`vm`）：`vm` 不是安全边界。
3. **DSH 实例内运行**：违反硬规则，并新增接触面。
4. **按需创建容器**：需要 Docker 套接字（等于宿主 root）或 Kubernetes API 权限，属 7.1。
5. **普通容器（runc）+ uid 分离**：插件代码直接面对宿主内核，逃逸只差一个内核漏洞。改为 gVisor（安全审查 H1）。
5b. **Docker 级运行时 `runtime: runsc`**：Docker Desktop 没有受支持的安装方式，开发机上插件会一直停用。改为规格 034 的容器内调用形态（文档复审，协调者决定）。
5c. **一套部署一个租户**：e2e 租户与演示租户不能并存。改为按租户固定（同规格 034 H1）。
6. **常驻子进程或常驻沙箱**：调用之间、会话之间残留状态（安全审查 H2）。
7. **令牌只在插件进程内校验**：插件可以接受任何请求，也能看到令牌。改为运行器校验，令牌从不交给插件（M1）。
8. **开发者推送镜像 / 平台构建镜像**：需要镜像仓库或构建环境。
9. **允许写、标识与上游访问**：各需单独的 ADR。
10. **发布走 6.3 流水线**：6.3 已暂停。
11. **同一容器内的每实例限额代替非生产宿主**：`RLIMIT_AS` 与 V8 冲突，`RLIMIT_NPROC` 按 uid 计数，cgroup 委派需要特权。
12. **故障注入放进 `stack:smoke`**：耗时约 15 分钟，并会重启容器。

## 风险

| 编号 | 风险 | 缓解 | 跟进 |
|---|---|---|---|
| R92 | 非生产宿主内部同容器同 uid：同一租户内不同作者的试跑 DSH 实例可互读凭据与状态目录、挂载的工作目录（只读）与非生产宿主密钥 | 不能触达生产宿主；按租户固定，换租户须等实例全部停止并重启宿主，因此影响限于同一租户；实例凭据可吊销；上限与空闲停止；冷却；其他租户在宿主被占用时得到 503 | 7.1 |
| R93 | 共同故障域：server、data-plane、model-gateway、PostgreSQL、宿主机总内存；运行容器池静态（每部署 2 个已发布插件、2 个并行试跑） | 各项上限；`stack:up` 容量检查；E3；`pending-capacity` 可见 | 7.1 |
| R94 | 配置错误导致类别混用 | 启动检查；宿主与运行器报告类别并核对；监听类别核对；不回退；冒烟拓扑与 `docker inspect` | — |
| R95 | 运行器容器持有 `runsc` 需要的 6 项能力（含 `SYS_ADMIN`）；开发形态（本机 Docker Desktop）中这些能力属于宿主 VM 内的 root；gVisor 或 `runsc` 的漏洞可能导致沙箱逃逸并取得运行器的能力 | 插件代码不在运行器进程中；定制 seccomp 拒绝高风险系统调用；`no-new-privileges`、只读根；生产形态要求用户命名空间，否则全部插件停用；外部监督进程（规格 034 形态 A）确认重启、残留与租户解除，失陷的运行器无法伪报；按租户固定；零网络；`runsc` 签名校验与版本锁定，随安全公告更新 | 运维手册 |
| R96 | 已批准插件的语义风险：计算错误、误导、输出中的注入、时间炸弹；发布前没有监督否决（4.4 暂停，规格 036 的 `pr1` 同样推迟） | 非作者审核全部源码与提示项；版本不可变、杂凑与清单核对；输入防护；级别 ≤ L2；停用与暂停；按插件的工具审计 | 4.4、6.3 恢复后加入复核与闸门 |
| R97 | 真实数据进入插件：开发者写进源码包（以 L1 明文入库），或成员在参数中输入敏感文本 | 声明与审核；模板只放合成数据；零出站、不收日志、每次调用后进程退出；参数句柄拒绝；结果的标识规则检查；误入时由平台管理员按运维手册清除 | 运维手册 |
| R98 | "只读、≤ L2、不含标识"是插件自己的声明，无法从代码上验证：插件可能返回超出声明级别的内容（例如回显成员输入的敏感文本，或返回不符合标识规则形态的个人信息） | 结果的标识规则检查（形态之外的个人信息查不出）；参数句柄拒绝；级别裁剪按声明级别；插件拿不到真实数据源（零出站、无句柄解析），能返回的只有源码中的内容与本次参数；人工审核；试跑只对作者本人 | 若引入上游访问，必须先有结果级别的运行时判定 |

## 需要同步的文档

- **ADR-0043**（proposed）在 E1 通过后接受。接受时把以下修订写入各 ADR：
  - **ADR-0003**：插件代码在插件运行容器中；草稿试跑在非生产宿主上；
  - **ADR-0009**：新增服务与网络；
  - **ADR-0013**：试跑会话中的写工具不执行；
  - **ADR-0014**：非生产宿主同一启动基线，残余风险范围；
  - **ADR-0017**：试跑放弃与冷却、按宿主单飞；
  - **ADR-0018**：data-plane 的 `kernel-np` MCP 监听器与监听类别核对；只出站接入 `plugin-*` 网络；插件目录、RPC 上限、参数与结果检查、移出确认、试跑白名单输入；
  - **ADR-0020**：网关的 `kernel-np` 监听器、监听类别核对、非生产 429；
  - **ADR-0024**：新平台密钥 `runtime-host-np`、每个运行容器的 `plugin-runner/<id>`、每个监督进程的 `plugin-supervisor/<id>` 的读取策略与轮换；
  - **ADR-0030**：新服务与网络的 Helm / NetworkPolicy / 单机生产形态交接给 4.6；插件运行容器在 Kubernetes 中的形态、监督进程的形态 B 边车（`set*id` 参数过滤的 seccomp、不可转储）与 `hostPath` 规则沿用规格 034 第 4.2 节；单机生产要求 `userns-remap`；
  - **ADR-0033**：新增的三类明文连接交接给 4.12。
- **PRD**：
  - REQ-FAC-004 注记；
  - REQ-DP-008 注记（模板与 `plugin:*` 命令）；
  - REQ-DP-003 注记（插件工具同样经角色白名单）；
  - PRD 总览"不做"改为"插件市场与跨租户共享"。
- **术语表**：试跑实例、插件、源码包、插件运行容器。
- **arc42**：
  - `05`：插件服务与运行容器；
  - `07`：网络表、compose 服务、gVisor 前提；
  - `08`：隔离规则增加插件；
  - `11`：R92–R98，R11 的影响面改为"同一宿主类别、同一租户内"。
- **规格注记**：
  - 规格 010：插件目录、RPC 收紧、日志截断；
  - 规格 011：运维部署的连接器仍是访问上游系统的途径；
  - 规格 009：按宿主单飞；
  - 规格 034：插件运行容器复用 C1 的 seccomp 与用户命名空间要求；
  - 规格 036：试跑底座由 ADR-0043 决定；对暂停步骤依赖的处理表（规格"依赖与顺序"），在 6.2 重新规划时采纳。本次不修改规格 036。
- **接触面清单**"已知行为"：非生产宿主使用同一启动基线。
- **mcp-kit README**：编写插件；运行时的参数与结果检查。
- **运维**：
  - `runsc` 由镜像内置（签名校验），宿主不需安装；嵌套 cgroup 委派的前提与检查；
  - 生产 `userns-remap`（缺少时全部插件停用）；监督进程的部署与处置（`plugin.runner-anomaly`）；
  - 容量表；
  - 插件暂停与停用；
  - 误入真实数据的清除；
  - `pnpm stack:fault`。
- **CLAUDE.md** 常用命令：`pnpm plugin:new`、`plugin:try`、`plugin:pack`、`stack:fault`。
- **路线图**：
  - 6.4 的内容改为"连接器插件的开发、草稿试跑与发布；试跑实例"；
  - REQ 列改为 `REQ-FAC-004, REQ-DP-003, REQ-DP-008`；
  - 进展日志记录范围调整。

## 验证方式

| AC | 测试（文件 · 名称） |
|---|---|
| AC1 | `packages/mcp-kit/test/plugin-template.test.ts` · `REQ-DP-008 模板生成的插件可打包并通过检查`；`tools/plugin/test/cli.test.ts` · `REQ-DP-008 plugin:try 按总线规则校验并裁剪结果` |
| AC2 | `packages/core/test/plugins/rules.test.ts` · `REQ-DP-003 插件工具只读且不超过 L2`、`REQ-DP-003 插件不得声明标识与句柄参数`、`REQ-DP-008 源码包只允许 .ts 且限制行长`、`NFR-SEC-001 双向与零宽字符被拒绝`、`REQ-DP-008 数据块与动态代码列为提示项`；`apps/data-plane/test/catalog.test.ts` · `REQ-DP-003 CONNECTORS 中 p- 前缀被拒绝`（原有收录用例保持通过） |
| AC3 | `apps/server/test/fixtures/plugin-visibility.json`；`apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-002 插件草稿对他人不可见` |
| AC4 | `apps/server/test/plugins.isolation.test.ts` · `REQ-DP-003 检查记录清单与问题，杂凑变化即失效`；`apps/data-plane/test/plugin-catalog.test.ts` · `REQ-DP-003 插件目录按规则收录` |
| AC5 | `apps/plugin-runner/test/runner.test.ts` · `NFR-SEC-001 控制密钥文件不是 root 0400 即拒绝启动`、`REQ-FAC-004 每次启动只加载一次并固定租户`、`NFR-SEC-001 令牌 aud 为插件 uuid 并绑定运行容器、杂凑与租户`、`NFR-SEC-001 令牌不进入沙箱`、`REQ-FAC-004 每次调用一个新沙箱，结束后残留即拒绝下一次调用`、`REQ-FAC-004 沙箱超时与输出上限`；`apps/plugin-runner/test/oci.test.ts` · `NFR-SEC-001 OCI 规格无网络、只读根、uid 65534、能力为空、每沙箱 cgroup、/tmp 与 /dev/shm 只读`、`NFR-SEC-001 runsc 参数固定`；`apps/plugin-runner/test/sandbox.test.ts` · `NFR-SEC-001 钩子拒绝危险模块与 data: 导入`、`NFR-SEC-001 插件无法经 process.getBuiltinModule 或 process.binding 取得内置模块`；冒烟 · `runnerLimitsCheck`（能力集合恰为 6 项、seccomp 为定制清单） |
| AC6 | `apps/data-plane/test/plugin-catalog.test.ts` · `REQ-FAC-002 草稿工具只在绑定它的试跑会话中可见`、`NFR-SEC-001 试跑会话的白名单只增加绑定的草稿工具`；`apps/data-plane/test/trial-session.test.ts` · `REQ-FAC-002 试跑会话中的写工具不执行且无待办`、`NFR-SEC-001 试跑实例与会话种类不一致即拒绝`；`apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-002 插件试跑会话在试跑池实例上`、`REQ-FAC-002 不同作者不共用运行容器` |
| AC7 | `packages/core/test/runtime-pool.test.ts` · `REQ-FAC-004 试跑池只在非生产宿主上启动，不回退`；`apps/server/test/config.test.ts` · `REQ-FAC-004 非生产宿主与运行容器配置检查`；`apps/runtime-host/test/host.test.ts` · `REQ-FAC-004 HOST_CLASS 与实例上限`；`apps/data-plane/test/listener-class.test.ts`、`apps/model-gateway/test/listener-class.test.ts` · `NFR-SEC-001 监听类别与实例类别不一致即拒绝`；冒烟 · `REQ-FAC-004 非生产容器只能到达模型网关与工具总线`、`REQ-KER-005 两类运行时宿主的启动策略相同`；`apps/server/test/composition.test.ts` · `REQ-KER-005 非生产启动计划只有模型网关地址不同` |
| AC8 | `packages/core/test/runtime-pool.test.ts` · `REQ-SES-002 试跑实例放弃后不做路由重启并进入冷却`、`NFR-AVL-001 挂起的非生产宿主不推迟生产健康检查`、`REQ-SES-002 远程启动超时`；`packages/core/test/plugins/runner-pool.test.ts` · `REQ-FAC-004 生产插件 10 分钟内重载 3 次即暂停` |
| AC9 | `apps/data-plane/test/rpc.test.ts` · `NFR-SEC-001 连接器 RPC 不跟随重定向且按流限制字节数`（含 `initialize` 与 `tools/list`）；`apps/data-plane/test/plugin-invoker.test.ts` · `NFR-AVL-001 插件调用超时与并发上限`、`NFR-PRIV-002 参数含句柄形态即拒绝`、`NFR-PRIV-002 结果命中标识规则或含令牌即拦截`、`NFR-AVL-001 运维连接器不受插件上限影响`；`apps/data-plane/test/catalog.test.ts` · `NFR-SEC-001 日志中插件字符串被截断并去掉控制字符`；`apps/model-gateway/test/nonprod-inflight.test.ts` · `NFR-AVL-001 非生产实例并发超限 429` |
| AC10 | `apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-004 非作者的空间负责人批准后上线`、`REQ-FAC-004 兜底审核人为作者时拒绝`、`REQ-FAC-004 批准杂凑不一致即拒绝`、`REQ-FAC-004 清单杂凑不一致不收录`、`REQ-DP-003 已发布插件只在所属空间可见且须写入白名单`、`REQ-AUD-001 批准审计失败即回滚`；`packages/db/test/plugins.isolation.test.ts` · `NFR-SEC-001 插件表 RLS、版本不可变、批准人不等于作者` |
| AC11 | `packages/core/test/plugins/runner-pool.test.ts` · `NFR-SEC-001 回收与换绑前先移出目录并等待确认`、`REQ-FAC-004 试跑运行容器空闲回收`、`NFR-SEC-001 回收只在监督观察到实例变化且 clean 后生效`、`NFR-SEC-001 运行器自报的 bootNonce 不作判定`、`REQ-FAC-004 server 启动回收全部试跑运行容器`；`apps/data-plane/test/plugin-catalog.test.ts` · `NFR-SEC-001 移出后拒绝新调用并在进行中调用结束后确认`；`apps/data-plane/test/plugin-invoker.test.ts` · `NFR-SEC-001 每次调用后监督 verify 不通过即移出目录` |
| AC12 | `pnpm stack:fault` · `REQ-FAC-004 插件与试跑故障不影响空间实例（F1 终止）` … `（G9 标识与句柄拦截）` |
| AC13 | `packages/kernel-dsh/test/dsh.contract.test.ts` · `REQ-KER-005 非生产 profile 的启动组合与空间实例相同`；`packages/core/test/plugins/rules.test.ts` · `REQ-KER-005 源码包不能携带入口、技能或挂载字段` |
| AC14 | `apps/server/test/plugins-preconditions.test.ts` · `NFR-SEC-001 runsc 自检失败即停用插件`、`NFR-SEC-001 生产形态无用户命名空间即停用全部插件（含试跑）`、`NFR-SEC-001 监督进程不可用即不使用该运行容器`；`packages/core/test/plugins/runner-pool.test.ts` · `REQ-TEN-002 插件运行容器按租户固定，换租户先重启且由监督确认`；`packages/core/test/runtime-pool.test.ts` · `REQ-TEN-002 非生产宿主按租户固定，有实例时其他租户 503，空闲时重启并经监督确认后换租户`；`apps/runtime-host/test/host.test.ts` · `REQ-TEN-002 host/recycle 只在无实例时退出`；`apps/plugin-runner/test/supervisor.test.ts` · `NFR-SEC-001 Verdict 以 cgroup inode、进程数、残留 cgroup 与卷判定`；`apps/server/test/plugins.isolation.test.ts` · `REQ-TEN-002 演示租户与 e2e 租户先后试跑与使用插件`；冒烟 · `NFR-SEC-001 runsc 自检通过且每沙箱 cgroup 生效`、`NFR-SEC-001 监督容器与运行容器分处不同 PID 与网络命名空间`；`pnpm stack:fault` · H1 换租户 |

命令：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm stack:fault`、`pnpm e2e`（`e2e/browser/plugins.spec.ts`）。

审查：
- `security-reviewer`：威胁模型、gVisor 与 seccomp、运行器、令牌、参数与结果检查、移出确认、网络、RLS 与定义者函数；
- `kernel-boundary-reviewer`：运行时池、runtime-host、启动计划；
- `docs-consistency-reviewer`。

## 修订记录

- 2026-11-16 初稿（draft）。
- 2026-11-16 按安全审查与文档审查修订（协调者决定）：
  - 运行容器改用 gVisor + 定制 seccomp + 用户命名空间（生产）+ 单租户 + 故障即停用；
  - 每次调用一个新子进程，令牌由运行器校验；
  - 参数与结果检查（R98）；
  - RPC 禁止重定向、按流的字节上限（含 `initialize` / `tools/list`）、日志截断；
  - 移出目录并确认后才回收；
  - 控制密钥文件校验；
  - 模块钩子与源码规则；
  - tmpfs `mode=0755`；
  - 兜底审核人不得是作者；
  - 非生产宿主单租户；
  - 同步清单补全 ADR-0013 / 0018 / 0020 / 0024 / 0030 / 0033 与路线图 REQ 列。
- 2026-11-16 安全复审的条件修改：N1 `/tmp` `mode=0755` 与 `/dev/shm` root 0755 或只读、调用后清场全部 uid 65534 进程且残留即拒绝下一次调用；N2 导入插件前删除 `process.getBuiltinModule` / `process.binding`；生产用户命名空间以部署时 `docker info` 检查加运行器 `/proc/self/uid_map` 自检；E1 (i)–(k) 与对应测试。
- 2026-11-16 按文档复审修订（协调者决定）：
  - 第 3 节改为规格 034 的容器内调用形态：每次调用一个 `runsc --network=none` 沙箱；写明运行器的 6 项能力、定制 seccomp、生产用户命名空间、每沙箱 cgroup、签名校验的 `runsc` 下载与残留核对；不再使用 Docker 级 `runtime: runsc`；
  - "单租户"改为按租户固定：插件运行容器在换租户时重启；非生产宿主在换租户时经新增的 `POST /host/recycle` 重启；
  - 同步更新 AC14 测试、`stack:fault` 的 H1 换租户、R92 与 R95；
  - 标识规则改为引用 `packages/core/src/workspace.ts` 的 `sensitiveFindings`。
- 2026-11-16 按安全复审（两项高危，协调者决定）修订：
  - 新增第 3a 节"外部监督进程"，沿用规格 034 第 4.2 / 4.4 节：compose 用形态 A（独立的 PID 与网络命名空间、按 cgroup inode 观察），Kubernetes 用形态 B 边车（`set*id` 参数过滤的 seccomp、不可转储）；
  - 重启、残留、实例标识与租户固定的解除只认监督进程的观察，运行器自报值只作诊断；每次调用后由 data-plane 取 `verify`，每运行容器并发改为 1；
  - 每个运行容器、每个监督进程各一份密钥；
  - 非生产宿主同样配监督进程；
  - 生产形态缺少用户命名空间时停用全部插件（含试跑）；
  - 更新 AC11 / AC14 测试与 R95。
- 2026-11-16（安全复审通过后，协调者）：每次调用目录与 runsc 状态目录明确为 tmpfs 驱动命名卷；结果只在调用后监督 `verify` 通过后放行。
