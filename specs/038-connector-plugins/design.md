---
status: approved (autonomous, 2026-11-16；修订已复审通过（autonomous, 2026-11-16）)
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
       plugin-runner-*（受信运行器，容器内 root：4 项能力 + 定制 seccomp；生产要求 userns；同一时刻只服务一个租户）
       plugin-runner-*-sup（外部监督进程，独立 PID / 网络命名空间：cgroup inode、进程数、残留 cgroup 与卷 → Verdict，供 server 与 data-plane 判定）
             ├─ 控制接口 :7171（server）       ├─ MCP :8080（data-plane；运行器校验令牌 aud = 插件 uuid、租户、杂凑）
             └─ 每次 tools/list / tools/call：runsc --network=none run → 新的 gVisor 沙箱
                  （专用只读沙箱根、/plugin 只读、uid 65534、无能力、每沙箱 cgroup；node --permission + 钩子；stdin → stdout）
                  调用前与调用后各一次残留核对；调用后 runsc delete
data-plane ─ PluginCatalog（作用范围、规则、清单杂凑核对、移出确认）
           ─ PluginInvoker（禁止重定向、按流字节上限、超时、并发；参数检查；结果的 sensitiveFindings 与令牌拦截）
           ▲ MCP（kernel-np 监听，监听类别核对）
runtime-dsh-np（试跑池 DSH 实例，按租户固定）── kernel-np ── model-gateway（kernel-np 监听，非生产并发上限）
```

### 2. 开发套件（`packages/mcp-kit`、`packages/core`）

- **共用检查**（`packages/core/src/plugins/rules.ts`）：
  - `toolIntakeProblem(connector, tool, guard)`：从 `apps/data-plane/src/catalog.ts` 抽出，行为不变；
  - `pluginToolProblem(tool)`：只读、≤ L2、无 `identifiers` / `handleParams`、≤ 16 个工具；
  - `pluginBundleProblems(bundle)`：格式、名称、只允许 `.ts`、文件数与大小、路径、UTF-8、行长、双向与零宽字符、入口；静态导入只允许相对路径、`@guling/mcp-kit/plugin`、`zod` 与沙箱的内置模块允许清单（第 3 节；与钩子一致，提前给出问题项，钩子仍是运行时的判定）；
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
  - **插件入口 `@guling/mcp-kit/plugin`**（T001 修订第 9 条）：`package.json` 的 `exports` 增加 `./plugin`，只导出 `defineConnector` 与 `ToolFailure`，只依赖 `zod`，不导入任何 `node:` 内置模块。插件代码只能从这个入口导入 mcp-kit；主入口 `@guling/mcp-kit` 含 HTTP 服务（导入 `node:http`），在沙箱中不可导入。主入口从 `./plugin` 再导出这两个名称，运维连接器不受影响；
  - `createConnector` 接受它的结果；
  - `mcp-kit/dev` 的 `tryTool(dir, tool, args, opts)`：
    - 以与沙箱相同的 stdin / stdout 协议在本机子进程中执行；本机不启用 gVisor 与钩子，只做格式一致；
    - 依次执行收录检查、插件规则、`pluginArgsProblem`、`pluginResultProblem`；
    - 按 `purpose` 裁剪并展示结果。
- **模板**（`packages/mcp-kit/template/`）：
  - `package.json`：依赖只有 `@guling/mcp-kit` 与 `zod`；
  - `src/main.ts`、`src/tools.ts`、`src/reference.ts`（合成）；`src/**` 只从 `@guling/mcp-kit/plugin` 与 `zod` 导入，内置模块只用沙箱允许清单内的（第 3 节）；`plugin:pack` 的检查对其他导入给出问题项，与沙箱钩子一致；
  - `test/tools.test.ts`、`README.md`。
- **命令**（`tools/plugin/src/cli.ts`，根 `package.json` 登记 `plugin:new` / `plugin:try` / `plugin:pack`）：
  - `pack` 依次运行检查、该目录的 `vitest run`，再只取 `src/**/*.ts` 写出源码包；
  - `plugins/` 加入 `pnpm-workspace.yaml` 与 `.gitignore`。
- **示例**：`packages/mcp-kit/examples/plugin-bmi/`（`p-bmi`，按合成参考表计算 BMI 分级，L0）。

### 3. 插件运行容器（`apps/plugin-runner`）

形态与规格 034（ADR-0039）的形态 A 相同：受信的运行器在自身容器内调用 `runsc`，为每次调用启动一个新的 gVisor 沙箱。不使用 Docker 级 `runtime: runsc`，因为 Docker Desktop 没有受支持的安装方式（协调者 2026-11-16 决定）。

- **文件**：
  - `src/main.ts`：运行器，由容器 init（`init: true`，PID 1）启动，容器内 root，受信代码；
  - `src/control.ts`：控制接口；
  - `src/mcp.ts`：MCP Streamable HTTP，从 mcp-kit 的 `createConnector` 抽出共用部分；
  - `src/oci.ts`：生成 OCI 规格；
  - `src/runsc-args.ts`：固定的 `runsc` 参数，与规格 034 共用同一模块或同一份约束；
  - `src/hardening.ts`：运行时加固自检（启动第 3 步）；
  - `src/cgroup.ts`：cgroup 委派（启动第 4 步）；
  - `src/residue.ts`：残留核对与降权清除辅助进程（N1）；
  - `sandbox/child.ts`：沙箱内引导；
  - `sandbox/hooks.ts`：模块钩子；
  - `image/`：`Dockerfile`、`gvisor.lock.json`、`seccomp-plugin-runner.json`、`build-sandbox.ts`（构建专用沙箱根，见"沙箱根与冷启动"）；
  - `image/helpers/seccomp-canary`：启动第 3 步的金丝雀（冒烟的 `PTRACE_POKEDATA` 探针复用它）。这是唯一一个构建阶段的 C 小程序：只在镜像的构建阶段用发行版的 `gcc` 编译，运行阶段只有二进制，不复制进沙箱根。需要它是因为 Node 不能调用 `ptrace`；
  - `runsc` 的 `oom_score_adj` 由 util-linux 的 `choom` 设置（发行版签名 apt 仓库安装，镜像基础已含 util-linux），见"OCI 规格"（复审 L7，协调者决定）。
- **启动**：
  1. 读取 `RUNNER_CLASS`、`RUNNER_ID`、`LISTEN_HOST`、`RUNNER_KEY_CHECK`、总线公钥文件与控制密钥文件。
  2. **控制密钥文件**（M2，T001 修订第 1 条；复审 L1、D2、D3、L3）：
     - **读取**：`open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`，对得到的文件描述符 `fstat`：普通文件、`(mode & 0o022) === 0`（组与其他人不可写）、大小 32 B–4 KiB；然后从同一描述符读出并关闭。任一不满足即以码 78 退出。`O_NOFOLLOW` 使符号链接直接失败；检查与读取作用于同一个已打开的文件，没有检查与使用之间的竞争；`O_NONBLOCK` 防止 FIFO 使启动挂起；
     - 只读取一次，内容保存在内存中，此后不再访问该文件；
     - **检查模式**：`RUNNER_KEY_CHECK` 缺省为 `strict`：在上述检查之外还要求属主 uid 0、权限恰为 0400。compose 显式设置 `RUNNER_KEY_CHECK=shape`，只做上述形态检查：compose 的文件 secret 是绑定挂载，属主与权限位照搬宿主文件，Docker Desktop 上属主还随访问者变化（E1 (c)），严格检查在 compose 中只会误拒。其他取值即码 78。4.6 的 `chart:check` 禁止 chart 渲染 `shape`；
     - **机密性**：在**所有** compose 形态中（本机 Docker Desktop、Linux 主机、单机生产），文件都是 0444，运行容器内任何 uid 都能读取。机密性只靠结构，不靠权限位：沙箱根是不含 `/run/secrets` 的专用目录（见"沙箱根与冷启动"，E1 实测 `ENOENT`）；Sentry 与 gofer 在 `pivot_root` 之后的空根中；运行容器中只有 init、运行器与每次调用的 `runsc` 进程；密钥只授权本运行容器自己的控制接口（每个运行容器一份）。残余风险见 R95、R102；
     - **宿主侧文件**由 `stack:up` 生成在 `deploy/compose/.generated/plugin-runner/`（由 `.gitignore` 的 `.generated/` 忽略）：目录 0700、属主为执行 `stack:up` 的用户，文件 `<id>.key` 0444。Linux 主机上运行器的 root 没有 `DAC_OVERRIDE`，读不了其他宿主用户的 0400 / 0600 文件，所以文件必须是其他人可读的，宿主上限制访问的是 0700 的上级目录。目录不是 0700、属主不是执行者，或任一文件组 / 其他人可写时，`stack:up` 拒绝继续；
     - **Kubernetes（随 4.6 交接）**：投射的 Secret 卷中，条目是指向 `..data/` 的符号链接，与 `O_NOFOLLOW` 冲突。4.6 二选一：以 `subPath` 挂载单个密钥文件（得到普通文件）；或运行器先解析路径、要求解析结果位于该挂载目录内，再对目标按上述方式打开并要求 uid 0、0400。两种都在 `strict` 模式下运行；
     - 被否决的方案见"被否决的更简单方案"第 13 项。
  3. **运行时加固自检**（复审 M1，在 `runsc` 自检之前）：
     - 读 `/proc/self/status`：`Seccomp` 为 2；`NoNewPrivs` 为 1；`CapEff` 与 `CapBnd` 恰为 4 项能力的掩码 `00000000002400c0`（`SYS_ADMIN`、`SYS_CHROOT`、`SETUID`、`SETGID`）；
     - 金丝雀：运行镜像内的探针 `seccomp-canary`，它对自己派生的子进程执行 `ptrace(PTRACE_PEEKDATA)`，必须得到 `EPERM`。这一请求只被定制清单拒绝（moby 默认清单与 `unconfined` 都允许），从而证明加载的是定制清单，而不只是"有某个 seccomp"；
     - 任一不满足即 `/state.sandbox = 'unavailable'`，不再接受 `load`。
  4. **cgroup 委派**（T001 修订第 5 条，E1 实测的做法；复审 M3）：
     - compose 为运行容器设 `cgroup: private`（独立 cgroup 命名空间）；
     - 运行器以 `SYS_ADMIN` 执行 `mount -o remount,rw,nosuid,nodev,noexec /sys/fs/cgroup`；
     - 重新挂载后确认运行容器不能放宽自身的上限：`/proc/self/mountinfo` 中 cgroup2 挂载带 `nsdelegate`，或者向命名空间根的 `memory.max` 写入当前值得到 `EPERM`。两者都不成立即不可用（运行容器的 `memory.max` 等上限另由监督进程从外部核对，第 3a 节）；
     - 把自身的全部进程移入叶子 cgroup `runner/`（cgroup v2 的"无内部进程"规则要求根下有进程时不能启用子树控制器）；
     - 在根与 `guling-plugin/` 上写 `cgroup.subtree_control` = `+memory +pids +cpu`，并读回核对；
     - 任一步失败即 `/state.sandbox = 'unavailable'`，不再接受 `load`（每沙箱 cgroup 为必需）。
  5. **`runsc` 自检**：
     - `runsc --version` 等于 `gvisor.lock.json` 中的版本；
     - 以探针 OCI 规格（与正式规格同一个 `oci.ts` 生成，只换探针脚本）运行一次沙箱，确认：只有回环接口；uid 为 65534；根文件系统只读；`/tmp` 与 `/dev/shm` 不可写；每沙箱 cgroup 生效（`memory.max`、`pids.max`、`cpu.max` 等于设定值）；
     - 探针列出沙箱内 `/` 的顶层条目，必须恰为构建时登记的集合（复审 L8）；并逐项确认 `/run/secrets`、`/run/plugin`、调用卷与 `runsc` 状态卷的挂载点、运行器代码目录都不存在；
     - 结果写入 `/state.sandbox`，失败时为 `'unavailable'`，server 不使用该运行容器。
  6. **用户命名空间**：读 `/proc/self/uid_map` 写入 `/state.userns`，只作诊断；判定依据是安装前检查（第 3a 节）。
  7. 生成 `bootNonce`，清空 `/run/plugin`，监听 7171 与 8080。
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
    1. **调用前残留核对**（T001 修订第 8 条）：与调用后的核对相同（见"清场"第 2 步）；有残留即 503 并退出，不启动沙箱。
    2. 新建沙箱：`/run/plugin/calls/<callId>/`（目录 0700）下写 `config.json` 与请求文件（文件 0600，复审 L5）。
    3. 执行 `choom -n 1000 -- runsc --network=none --root=/run/plugin/runsc run --bundle … <callId>`，`runsc` 参数由 `runsc-args.ts` 固定。`choom` 不经 shell，直接 `exec` `runsc`；写 `oom_score_adj` 失败时以非零码退出、不执行 `runsc`，本次调用按沙箱异常失败（失败即拒绝，复审 L7）。
    4. 沙箱进程的 stdout（≤ 256 KiB）为一个 JSON 响应。
    5. 超时 10 秒即 `runsc kill <callId> KILL`。
  - **清场**（N1，每次调用后）：
    1. `runsc kill` → `runsc delete --force` → 删除沙箱 cgroup 与 `calls/<callId>`。
    2. 核对：`runsc list` 为空；沙箱 cgroup 不存在；运行器容器的进程表（`/proc/*`）中除 PID 1（init）、运行器自身与正在运行的清除辅助进程外没有任何进程，不论 uid（复审 L4，与监督进程的基线 2 一致）。
    3. 有残留时：
       - 拒绝下一次调用，日志 `plugin.runner-residue`（`warn`）；
       - 运行器没有 `CAP_KILL`，不能直接向 uid 65534 的进程发信号（E1 实测 `EPERM`）。改为派生一个固定的辅助进程：环境为空、标准输入输出全部忽略、不继承任何文件描述符，`setgroups([])` 后 `setgid` / `setuid` 降到 65534，执行 `kill(-1, SIGKILL)`，清除同 uid 的全部残留进程（gofer 为 uid 0，已由 `runsc delete` 结束）；运行器最多等待它 2 秒（复审 L4）；
       - 不论清除是否成功、辅助进程是否按时结束，运行器随后都退出，由 `restart: always` 换成新容器；清除只用于缩短残留存在的时间，结果以监督进程的观察为准（第 3a 节）。
  - 连续 5 次沙箱异常时，运行器退出。
  - 令牌从不写入沙箱的输入、环境或文件。
- **OCI 规格**（`oci.ts`，T001 修订第 4 条）：
  - `process`：
    - `user` 为 65534:65534，`noNewPrivileges: true`，能力集合为空；
    - `args` = `node --permission --allow-fs-read=/opt/app --allow-fs-read=/plugin --disallow-code-generation-from-strings --import /opt/app/sandbox/hooks.js /opt/app/sandbox/child.js`（路径在沙箱根内，`.js` 为镜像构建时擦除类型的产物，见"沙箱根与冷启动"）；
    - `env` 只有 `GULING_CRYPTO` 与 `NODE_COMPILE_CACHE=/opt/app/compile-cache`（只读，镜像构建时生成）；
    - **不设 `oomScoreAdj`**：`runsc` 要以 root 写沙箱进程的 `/proc/<pid>/oom_score_adj`，而该文件属于 uid 65534，运行器没有 `DAC_OVERRIDE`，写入被拒，沙箱无法启动（E1 实测）。改为由 `choom -n 1000 --` 在 `exec` `runsc` 之前把自身的 `oom_score_adj` 调到 1000：调高是非特权操作，预期由 `runsc`、Sentry 与 gofer 继承（E1 (g) 实测非 root、无能力的进程能调高自身与子进程的值）。不在沙箱内（`child.ts`）设置，因为 gVisor 内的 `/proc` 由 Sentry 模拟，不作用于宿主的 OOM 选择。Sentry 与 gofer 确实继承该值，由镜像检查 `pnpm plugin-runner:image:check` 中的命名测试在真实 `runsc` 上核对（验证方式 AC5）。每沙箱 cgroup 的 `memory.max` 仍是主要的内存边界（E1 (g)：沙箱 OOM 不影响运行器）。
  - `root`：**镜像内专用的只读沙箱根** `/opt/plugin-sandbox/rootfs`，`readonly: true`；不使用运行器的根文件系统（E1 实测以 `/` 为根时，沙箱能列出 `/run/secrets/control_key`、运行器脚本与两个卷）。
  - `mounts`：
    - `/plugin` ← `/run/plugin/src`，`ro`；挂载点 `/plugin` 在沙箱根中预先建好（只读根中 gofer 不能 `mkdir`，E1 实测）；
    - `/tmp` 与 `/dev/shm` **显式**挂只读的空 tmpfs（`ro,nosuid,nodev,noexec`）。不写时 `runsc` 会自动挂一个可写的 `/tmp`（E1 实测），因此这两项必需，由 `oci.test.ts` 锁定；
    - 不挂载控制密钥、总线公钥或任何其他目录。
  - `linux`：
    - 命名空间全新（pid、ipc、uts、mount、network）；
    - `cgroupsPath` = `/guling-plugin/<callId>`（相对运行容器的 cgroup 命名空间根，即启动第 4 步委派的子树）；
    - `resources`（T001 修订第 6 条，E1 校准）：内存 256 MiB（swap 等于 memory，即 `memory.swap.max` 0；插件可用约 200 MiB）、pids 64（gVisor 自身占 25–26 个宿主任务，32 的余量过小）、CPU 1 核（`cpu.max` 100000/100000；每个运行容器并发为 1，0.5 核只增加时延）。
  - 每沙箱 cgroup 为必需（同规格 034 M1）；E1 已验证在嵌套容器中可用，不可用即插件停用。
- **沙箱根与冷启动**（T001 修订第 4、10 条）：
  - 镜像构建时生成 `/opt/plugin-sandbox/rootfs`（只读），只含：
    - Node 运行时（与运行器同一版本）及其动态库；
    - `/opt/app/sandbox/hooks.js`、`/opt/app/sandbox/child.js`、`@guling/mcp-kit/plugin` 的 `.js` 与 `zod`（`/opt/app/node_modules` 下，不是符号链接）；
    - `/opt/app/compile-cache/`：Node 编译缓存；
    - 空的挂载点 `/plugin`、`/tmp`、`/dev/shm`；
    - 不含 `/run/secrets`、运行器代码、`runsc`、mcp-kit 主入口与其他工作区包。
  - **冷启动时延的处理（协调者决定）**：先用不增加依赖的办法缩短冷启动：
    - 类型擦除前移到镜像构建：`build-sandbox.ts` 以 Node 自带的 `module.stripTypeScriptTypes` 把 `hooks.ts`、`child.ts` 与 `@guling/mcp-kit/plugin` 的源文件转为 `.js`。这三个文件不使用相对导入（`child.ts` 只导入 `@guling/mcp-kit/plugin` 与 `zod`；`hooks.ts` 只导入 `node:module`；插件入口只导入 `zod`），因此不需要改写导入路径；
    - 编译缓存：构建时在与沙箱相同的路径上，以与运行时完全相同的 `node` 参数（第 3 节 OCI `args`），对合成示例插件 `plugin-bmi`（`packages/mcp-kit/examples/plugin-bmi/`，只含合成参考表）执行一次 `list` 与 `call` 的预热，用 `NODE_COMPILE_CACHE` 生成 `child.js`、`hooks.js`、插件入口与 `zod` 的编译缓存，随后整个目录只读。构建阶段不注入任何密钥或额外环境变量（只有 `NODE_COMPILE_CACHE`），缓存中不会有平台数据（复审 L9）。沙箱中缓存只读，插件自身的 `.ts` 不进缓存（每次调用的源码只导入一次，E1 实测约 10 ms）；
    - Node 在只读缓存目录下的行为（命中、写入失败不影响运行）由镜像检查 `pnpm plugin-runner:image:check` 核对；不能命中时只损失时延，不影响隔离；
  - **镜像检查**（复审 D4）：`pnpm plugin-runner:image:check`（同规格 034 的 `sandbox:image:check`）构建运行器镜像，在容器中以真实 `runsc` 运行 `apps/plugin-runner/test/image/*.test.ts`：沙箱根的顶层清单与禁止项、只读编译缓存、`choom` 与 Sentry / gofer 继承 `oom_score_adj`、`seccomp-canary`。依赖镜像与 `runsc` 的测试只在这里运行，不进 `pnpm test`；T006 的验证与发布前都运行它。
    - 打包工具（例如 esbuild）是新增依赖，现在不采用。只有在上述办法实施后，E3 仍不能在目标条件下达到 p95 ≤ 1.5 s 时，才另行提出，并按宪章第 5 条写明理由与被否决的更简单方案。
  - **时延目标**：`p-bmi` 一次 `tools/call` 的端到端 p95 ≤ 1.5 s（含沙箱启动、清场与两次残留核对），由 E3 在完整栈上测量，条件为每沙箱 1 核、宿主空闲。宿主有负载时的超出（E1 实测宿主负载下 p95 最高 2.66 s）记录在 E3 结果中，v1 不作为阻断条件：插件只读，用于试跑与低频调用。
- **沙箱内引导**（T001 修订第 9 条）：
  - `hooks.ts`：以 `module.registerHooks({ resolve })` 判定**全部**导入，对所有导入方生效（包括 `child.ts`、`zod` 与插件入口自身），只放行：
    - **内置模块允许清单**（含 `node:` 前缀，其余一律拒绝；理由逐项如下，都是纯计算、不访问文件、网络、进程或解释器内部）：
      - `buffer`：二进制与 base64 / hex 转换；
      - `crypto`：散列与 HMAC（例如计算稳定的编号）；不提供 I/O；
      - `util`、`util/types`：格式化与类型判断；
      - `url`：URL 解析（`URL` 本已是全局对象）；
      - `events`：进程内的事件对象；
      - `string_decoder`：按编码解码字节；
      - `timers`、`timers/promises`：定时，受每次调用的 10 秒超时约束；
      - `path`、`path/posix`：路径字符串计算，不访问文件；
      - `assert`、`assert/strict`：参数断言；
    - 拒绝清单不再使用：E1 实测清单之外的 `wasi`、`sqlite`、`trace_events`、`test`、`os` 等都能导入；
    - **包**：只有 `@guling/mcp-kit/plugin` 与 `zod`（含 `zod` 的子路径导出）；解析结果必须位于沙箱根 `/opt/app/node_modules` 下对应包的目录中；
    - **文件**：`/plugin` 之下的 `.ts`，以及上述包目录中的文件；
    - 拒绝 `data:`、`http:`、`https:` 与其他一切导入。
  - `child.ts`：
    - 导入插件代码之前删除 `process.getBuiltinModule`、`process.binding` 与 `process._linkedBinding`（N2），并删除 `globalThis.WebAssembly`（E1 实测 `WebAssembly.compile` 可用；`--disallow-code-generation-from-strings` 不覆盖 WebAssembly）。删除后插件没有其他途径取得 `WebAssembly` 对象；`--jitless` 也能关闭 WebAssembly，但会让全部 JS 只走解释器，与冷启动目标冲突，因此不采用；
    - `import('/plugin/main.ts')` 取默认导出，只校验它是 `defineConnector` 的结果且名称一致；`pluginToolProblem` 等规则由沙箱外的 data-plane 收录检查执行（第 5 节），`child.ts` 不导入 `packages/core`，使沙箱内的导入图只有两个包；
    - 从 stdin 读请求：`list` 输出清单（`z.toJSONSchema`）；`call` 以 zod 校验参数后执行 `handler`，输出 `{ structured | text | failure }`；
    - 完成后退出。
  - 这些只是纵深防御；主要边界是 gVisor 沙箱（无网络、独立内核与进程表、专用只读根、uid 65534、每沙箱 cgroup）。
- **运行器的能力**（审查意见：运行器持有 `runsc` 需要的能力，必须写明）：
  - `cap_drop: [ALL]`，只加回 **4 项**：`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`（T001 修订第 2 条：E1 逐项去掉验证，缺任一项 `runsc run` 失败；`SETPCAP` 与 `SETFCAP` 是规格 034 起草时 `runsc do` 所需，`runsc run` 不需要）；
  - 这些能力只属于受信的运行器；沙箱内的插件进程能力集合为空；
  - **外层定制 seccomp 允许清单**（`seccomp-plugin-runner.json`，T001 修订第 3 条）：
    - 以 moby 默认允许清单为基础，按上述 4 项能力展开，再去掉规格 034 C1 的显式拒绝项（`bpf`、`perf_event_open`、`keyctl`、`userfaultfd`、`io_uring_*`、模块装载、`kexec` 等）；
    - 另外允许 `pivot_root`（`runsc` 建立沙箱根所需）；
    - `ptrace`：systrap 平台需要，属于规格 034 第 4.1 节的例外。只按参数允许 7 种请求：`PTRACE_ATTACH`、`PTRACE_DETACH`、`PTRACE_CONT`、`PTRACE_SETOPTIONS`、`PTRACE_GETREGSET`、`PTRACE_SETREGSET`、`PTRACE_SETSIGMASK`（E1 由 16 种候选逐项去掉得出），其他请求一律拒绝；
    - 允许清单仍偏宽（392 个名称）。Docker Desktop 没有审计日志，`SCMP_ACT_LOG` 不产生记录，逐调用的最小化只能在 Linux 主机上做（规格 034 E11）；
    - 生产形态的安装前检查要求宿主 Yama `ptrace_scope` **恰为 1**（复审 M4；值 2 / 3 会使 systrap 无法附加，插件保持停用；值 0 不限制附加对象），使 `ptrace` 只能跟踪自身后代。读取方式：安装前检查在宿主上读 `/proc/sys/kernel/yama/ptrace_scope`；文件不存在（没有 Yama）即不满足。本机开发形态（Docker Desktop）没有 Yama，不能做这项检查，残余风险登记为 R102；
    - 请求类型过滤只限制 `ptrace` 能做什么，不能阻止附加并劫持一个可附加的同 uid 进程；真正的控制是内核的 uid 与能力检查（运行器没有 `CAP_SYS_PTRACE`）以及（生产）Yama（复审 M2，R102）；
    - Docker Desktop 守护进程的默认 seccomp 为 `unconfined`（E1 (i)），定制清单漏配时容器不会自动得到默认清单。因此：运行器启动时自检（启动第 3 步）；冒烟 `runnerLimitsCheck` 断言运行器进程的 `Seccomp: 2`，以 `docker inspect` 核对 `security_opt` 引用的是定制清单，并在运行容器中运行 `seccomp-canary` 的 `PTRACE_POKEDATA` 探针，断言 `EPERM`；
    - 单元测试 `seccomp-profile.test.ts` 检查清单文件本身：没有无条件允许 `ptrace` 的规则；7 种请求都以 `SCMP_CMP_EQ` 比较第 0 个参数；规格 034 C1 的显式拒绝项不出现在任何允许规则中；含 `pivot_root`；
    - **生产形态的最小化与收紧**（T001b，阻断生产类别）：在 Linux 主机上得到最小化的允许清单（规格 034 E11）；若 `runsc run` 不需要，再以 `clone` / `unshare` 的参数过滤拒绝 `CLONE_NEWUSER`，并让 `clone3` 返回 `ENOSYS`（使调用方回退到可过滤的 `clone`）。最小化清单是启用生产类别运行容器的前提；
  - `no-new-privileges`、只读根文件系统、默认 AppArmor；
  - 生产形态必须启用用户命名空间（`userns-remap`），预期使这些能力只作用于命名空间内的资源（同规格 034 C1）。这一点与 cgroup 委派、0444 密钥文件的可读性、`ptrace_scope = 1` 下的 systrap 在 `userns-remap` 主机上都未实测，由 T001b 验证；T001b 通过之前生产类别运行容器保持停用（第 4 节"启用前提"）。
- **`runsc` 的供应链**：
  - `image/gvisor.lock.json` 记录版本、各架构的下载地址、SHA-512 与发布签名；
  - 构建时校验签名与摘要，失败即构建失败（同规格 034）；
  - 升级按 `gvisor.lock.json` 的变更评审。
- **容器参数**：

  | 项 | 试跑 `plugin-runner-t{1,2}` | 生产 `plugin-runner-p{1,2}` |
  |---|---|---|
  | `user` / `cap_drop` / `cap_add` | `0:0` / `ALL` / `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT` | 同左 |
  | `security_opt` | `no-new-privileges:true`、`seccomp=./seccomp/plugin-runner.json` | 同左 |
  | `read_only` | 是 | 是 |
  | tmpfs | `/run/plugin`（`size=32m,mode=0755,nosuid,nodev`，源码包目录）、`/tmp`（`size=4m,mode=0755,noexec,nosuid,nodev`）；调用目录与 `runsc` 状态目录为命名卷（第 3a 节） | 同左 |
  | cgroup | `cgroup: private`；`cgroup_parent` 为该运行容器独有的 `guling-plugin-<id>.slice`（第 3a 节）；运行器启动时按启动第 4 步委派 | 同左 |
  | `mem_limit` / `cpus` / `pids_limit` | 768m / 1 / 256（E1：足够容纳运行器、`runsc` Sentry 与 gofer，以及一个沙箱） | 1g / 1 / 256（E3 复核） |
  | `restart` / `init` | `always` / `true`（容器 init 为 PID 1，运行器为其子进程，与监督进程的基线 2 一致） | 同左 |
  | 网络 | 独占 `plugin-t{n}` | 独占 `plugin-p{n}` |
  | secrets | 本运行容器自己的控制密钥（`stack:up` 生成，0700 目录、0444 文件）、总线公钥 | 同左 |
  | 监督容器 | `plugin-runner-t{n}-sup`（第 3a 节） | `plugin-runner-p{n}-sup` |
  | compose profile | `plugins` | 同左 |

  数值由 E1 校准（T001 修订第 6 条），E3 在完整栈上复核。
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
  - 运行器的每次调用目录与 `runsc` 状态目录改为该运行容器独有的命名卷（`plugin-<id>-calls`、`plugin-<id>-runsc`），采用规格 034 的 tmpfs 驱动命名卷（`nosuid,nodev,noexec`），调用参数永不落盘；以只读方式挂给监督容器。运行器启动时清空这两个卷；结果只有在调用后的监督 `verify` 通过后才放行；源码包目录 `/run/plugin/src` 仍为 tmpfs。
  - 两个卷的选项为 `uid=0,gid=<监督进程 gid>,mode=0750`（T001 修订第 7 条）；监督进程的 gid 不得为 65534（沙箱与 Sentry 的 gid），由 server 启动检查与冒烟核对（复审 L5）；卷内每次调用的目录为 0700、文件为 0600，监督进程只能列出卷的顶层：运行器（root）读写，uid 10002 的监督进程经组权限只读列出；规格 034 的 0700 会使监督进程读不到。这一点按访问控制规则推断，T006 的测试与冒烟核对监督进程确实能列出卷内容。沙箱根中没有这两个卷（E1 实测 `ENOENT`）。
  - 每个运行容器的 slice 由 `cgroup_parent` 创建，删除栈后仍留在宿主（Docker Desktop 上在 VM 中）。`stack:reset` 负责删除本项目前缀 `guling-plugin-*.slice` 的空 slice（只 `rmdir` 空目录，不处理其他前缀），具体做法在 T010 中实测确定。
- **`Verdict`**（`GET /v1/verify`，见接口改动）：
  - `clean`：
    - 进程数等于基线 2（init 与运行器，位于叶子 `runner/`）。进程数按运行容器 cgroup 子树**递归**统计各级 `cgroup.procs` 的行数（委派后进程不在根上，E1 实测）；
    - 没有残留的子 cgroup（`guling-plugin/<callId>`）；
    - 调用卷为空；
    - `runsc` 状态卷为空，唯一的例外是 `null-netns`：`runsc` 在第一次调用后常驻的 0 字节文件。只在卷的顶层、名称恰为 `null-netns`，且 `lstat` 结果为 0 字节的普通文件（不是符号链接、目录或其他类型）时才放过；子目录中的同名文件、非 0 字节、其他名称都算残留（T001 修订第 7 条，复审 L6）；
    - 运行容器 cgroup 的 `memory.max`、`memory.swap.max`、`pids.max`、`cpu.max` 等于登记的配置值（复审 M3：运行器把 cgroup 重新挂载为可写后，失陷的运行器可能放宽自身上限）；
  - `processCount`、`residualCgroups`、`callsDirEmpty`、`runscStateEmpty`、`limitsMatch`；
  - `runnerInstance`：运行容器 cgroup 目录的 inode 号。
- **谁据此做什么**：
  - **每次调用之后**（data-plane）：
    - 每个运行容器的并发上限改为 1（`PLUGIN_INFLIGHT = 1`），这样调用之间的基线是严格的；
    - 调用返回后，data-plane 向该运行容器的监督进程取 `verify`；不 `clean`，或 `runnerInstance` 与分配时记录的值不同，即把该运行容器移出目录、拒绝后续调用，并通知 server 回收（`plugin.runner-anomaly`，原因 `residue` / `instance-changed`）；
    - 下一次调用要等这次 `verify` 通过之后才放行。运行器自己的残留核对（设计第 3 节）保留为纵深防御。
  - **加载之前**（server）：`verify` 为 `clean`，并记录 `runnerInstance`；分配行保存这个值，不再保存运行器的 `bootNonce`。
  - **回收、换绑与解除租户固定**（server）：
    1. 移出目录并收到确认后，先取 `verify`，再 `POST /recycle`。请求未送达（运行容器已自行重启、控制接口在启动自检期间尚未监听）且监督仍观察到同一实例时，重发直到送达；已送达的请求不重发（E2）。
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
  运行容器一侧的控制密钥文件由 `stack:up` 生成并播种到 OpenBao：写在权限 0700 的目录中，文件 0444，以 compose 文件 secret 交给对应的运行容器（第 3 节启动第 2 步）。
- **启用前提**（AC14），任一不满足时插件功能 503 `plugins-unavailable`，并告警：
  - 每个运行容器 `/state.sandbox = 'gvisor'`（`runsc` 自检通过，含每沙箱 cgroup），且类别与配置一致；
  - 生产形态（`NODE_ENV=production`）要求用户命名空间：安装前检查 `docker info` 的 `SecurityOptions` 含 `name=userns`，并核对 compose `security_opt`（同规格 034 第 4.4 节的生产条件）；同时要求宿主 Yama `ptrace_scope` 恰为 1（安装前检查在宿主上读 `/proc/sys/kernel/yama/ptrace_scope`，文件不存在即不满足；第 3 节 seccomp 的 `ptrace` 例外）。不满足时停用**全部**插件运行容器，包括试跑与生产两类；
  - **T001b 之前生产类别保持停用**（复审 M4，协调者决定）：生产形态在 Linux 主机上的行为未实测。server 配置 `PLUGIN_PRODUCTION_CLASS` 缺省为 `disabled`：此时不向生产类别运行容器（p1 / p2）分配，已批准的插件在对账中为 `pending-capacity`（原因 `production-class-disabled`），生产形态（`NODE_ENV=production`）下全部插件停用。只有 T001b 通过、并据其结果修订本设计之后，才把缺省改为 `enabled`。试跑类别与本机开发形态不受影响；
  - 每个运行容器都有可用的监督进程，且 `verify` 为 `clean`（第 3a 节）；
  - 按租户固定（替代原"单租户"约束）：分配只选空闲、或已固定为同一租户且加载了同一杂凑的运行容器；固定为其他租户的运行容器须先按回收流程重启。
- **`RunnerPool`**：
  - **分配**：定义者函数 `plugin_runner_claim(p_class, p_candidates)` 以咨询锁原子地选出未分配的运行容器并插入分配行（`loading`）。函数只返回运行容器 id。
  - **加载**：
    - 监督 `verify` 为 `clean`，且 `GET /state` 是 `loaded = null`、`sandbox = 'gvisor'`，否则先回收，并等监督观察到新实例（≤ 90 秒，见修订记录）；
    - 然后 `POST /load`，成功即记下监督观察到的 `runner_instance` 并置为 `ready`；
    - 最后调用 data-plane 的 `refreshPluginCatalog(runnerId)`，取得清单与问题列表。
  - **回收与换绑**（M1）：
    1. `evictPluginRunner(runnerId)`：data-plane 移出目录、拒绝新调用、等待进行中的调用（≤ 15 秒，超时即中止），然后确认。
    2. 收到确认后才 `POST /recycle`（未送达且实例未变时重发，见第 3a 节）。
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
- **T001b（Linux 主机上的生产形态实测，阻断生产类别；复审 M4，协调者决定）**：在启用 `userns-remap`、Yama `ptrace_scope = 1` 的 Linux 主机上验证：
  - cgroup 委派（启动第 4 步，含 `nsdelegate` 或 `EPERM` 判定）在 `userns-remap` 下可行；
  - 重映射后的容器 root 能读取 0444 的控制密钥文件（宿主目录 0700）；
  - `ptrace_scope = 1` 下 systrap 正常（运行器自检与 `p-bmi` 调用）；
  - `runsc run` 是否需要 `CLONE_NEWUSER`；不需要时以 `clone` / `unshare` 参数过滤拒绝它、`clone3` 返回 `ENOSYS`，并实测 `runsc` 仍正常；
  - 按规格 034 E11 得到最小化的 seccomp 允许清单，作为生产类别的门槛；
  - 判定：全部成立后修订本设计并把 `PLUGIN_PRODUCTION_CLASS` 的缺省改为 `enabled`；任一不成立，生产类别保持停用并向协调者报告。试跑类别与本机开发形态不等待 T001b。
- **E2**（随 T012）：`stack:fault` 连续 3 次结论一致。
- **E3**（随 T012）：
  - 两个试跑运行容器满速调用（含 256 KiB 边界），加上非生产 DSH 实例满速运行，测量生产 p95 与 data-plane / server 的资源占用，校准各项上限；
  - 插件调用时延：在完整栈上、每沙箱 1 核、宿主空闲时，`p-bmi` 一次 `tools/call` 的 p95 ≤ 1.5 s（第 3 节"沙箱根与冷启动"的目标，含类型擦除前移与编译缓存）。宿主有负载时的超出只记录，v1 不阻断；空闲条件下仍超出时，按第 3 节另行提出打包方案。

#### T001 实测（E1，2026-11-16）

**环境**：
- 本机 Docker Desktop 27.4.0，aarch64，LinuxKit 6.10.14，cgroup v2（cgroupfs 驱动），未启用 `userns-remap`；
- 同一 Docker Desktop 上还有其他项目的容器在运行，时延数据受宿主负载影响，下面按多轮给出区间；
- gVisor `release-20261102.0`，复用规格 034 的下载物：SHA-512 与规格 034 设计第 3 节的记录值一致，重新解压后与已解压的二进制逐字节相同。这只证明完整性，来源校验仍按第 3 节的签名 apt 仓库；
- 运行器镜像以本地 mcp-kit 应用镜像为基础，另含一个专用的只读沙箱根目录；
- 脚本在 `experiments/plugins-6.4/`（入口 `run.sh`），结果在 `.tmp/plugins-probe/`（不进仓库）。4 项能力的结论来自实验的 `caps` 步骤（逐项去掉）；为了能复现该步骤的起点，`experiments/plugins-6.4/compose.yml` 的 `cap_add` 与 `gen-seccomp.ts` 的 `RUNNER_CAPS` 仍列 6 项，产品以本设计第 3 节的 4 项为准（复审 L11）。实验用的 Docker 资源（compose 项目 `guling-plugins-probe*`、镜像与 VM 内的 cgroup slice）已全部删除。

**逐项结论**：

| 项 | 结论 | 实测 |
|---|---|---|
| (a) 运行器容器内调用 `runsc`（形态 A）、最小能力、定制 seccomp、每沙箱 cgroup | **成立**，但需修订能力集合、seccomp 与 OCI（见下文"需要修订的设计"第 2–5 条） | 能力逐项去掉：缺 `SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT` 中任一项都失败；缺 `SETPCAP` 或 `SETFCAP` 仍成功（规格 034 起草时它们是 `runsc do` 所需，`runsc run` 不需要）。最小集合为 4 项，实测通过。<br>定制 seccomp 生效（运行器 `Seccomp: 2`）：反向对照中拒绝 `mount` 或拒绝 `ptrace` 后都失败。<br>每沙箱 cgroup 生效：`memory.max` 268435456、`memory.swap.max` 0、`pids.max` 32、`cpu.max` 50000/100000。 |
| (b) 沙箱内 uid 65534、无能力、看不到运行器、无网络 | **成立**（前提：沙箱根是专用目录，见第 4 条） | 沙箱内为 uid/gid 65534，`CapEff`/`CapBnd` 为 0，`NoNewPrivs` 为 1，内核为 `4.19.0-gvisor`。<br>网络接口只有 `lo`：HTTP 1.1.1.1、DNS、`169.254.169.254`、`host.docker.internal`、回环 8080 全部失败。<br>进程表只有自身（pid 1）。对运行器 pid 发信号实际命中的是自身的线程（`Tgid 1`），运行器不在沙箱的 PID 命名空间内。<br>`/run/secrets`、运行器脚本与两个卷都不存在（`ENOENT`）。 |
| (c) compose secrets 挂载呈现为 uid 0、0400 | **不成立**，需修订 ADR-0043 与本设计（第 1 条） | compose v2.31 对文件来源的 secret 忽略 `uid`/`gid`/`mode`（告警 "not supported, they will be ignored"），文件以绑定挂载呈现：<br>– 权限位：照搬宿主文件；<br>– 属主：在 Docker Desktop 上取决于最近一次访问该文件的非 root 容器 uid（新文件先由 root 访问显示 0:0，再被 uid 65534 的容器访问后变为 65534:65534 且保持）；在 Linux 主机上为宿主文件的属主。<br>Docker Desktop 上任何 uid 都能读取 0400 的挂载文件。`environment` 来源的 secret 与 `read_only` 冲突（"container rootfs is marked read-only"）。<br>运行器"非 0400 即退出码 78"的路径本身工作正常。 |
| (d) `--permission`、`--disallow-code-generation-from-strings`、`registerHooks` 下加载 mcp-kit | **成立**，但需修订入口与拒绝清单（第 9 条） | 经符号链接的 `node_modules` 与 `.ts` 类型擦除能加载 zod 与插件，钩子在沙箱中生效。<br>实测的 13 个清单内模块（`fs`、`fs/promises`、`child_process`、`net`、`http`、`vm`、`worker_threads`、`module`、`inspector`、`v8`、`dns`、`tls`、`repl`，含 `node:` 前缀）、`data:` / `https:` 导入、`/plugin` 以外的路径、未列入白名单的包都被拒绝。<br>`process.getBuiltinModule` / `binding` / `_linkedBinding` 已删除；`process.dlopen` 返回 `ERR_DLOPEN_DISABLED`；`eval`、`new Function` 与 `AsyncFunction` 构造都被禁止；`fetch` 失败；`process.permission` 对 `fs.write`、`fs.read`、`child` 都返回 false。<br>但是：钩子按全局拒绝时，`@guling/mcp-kit` 主入口因导入 `node:http` 而加载失败（只对 `/plugin` 下的导入方拒绝时可以加载）；清单之外的 `node:wasi`、`node:sqlite`、`node:trace_events`、`node:test`、`node:os` 等可以导入；`WebAssembly.compile` 可用。 |
| (e) 每次调用一个新沙箱的时延（简单 `defineConnector` 工具，含清场与残留核对） | **p95 可能超过 1.5 秒，按规定向协调者报告** | 每沙箱 1 核：多轮 p50 0.38–0.80 s，p95 0.54–2.66 s（宿主空闲时 p95 0.54 s）。<br>每沙箱 0.5 核：p50 0.58–1.09 s，p95 1.13–3.46 s。<br>对照：只运行 `/bin/true` 的沙箱 p50 76–118 ms；不带钩子的 `node -e` p50 123–264 ms。<br>节点内耗时（1 核，p50）：node 启动加钩子 180–240 ms，导入 zod 235–300 ms，插件导入约 10 ms。<br>清场 p50 8–23 ms，运行器残留核对 p50 4–8 ms。 |
| (f) 监督进程形态 A | **成立**（需修订卷权限与判定，第 7 条） | 监督容器有独立的 PID 与网络命名空间，uid 10002，无能力，只读绑定 VM 内 `/sys/fs/cgroup/<项目>-r1.slice`（Docker Desktop 允许绑定 VM 路径）与两个卷。<br>进程数基线为 2（init 与运行器，位于叶子 `runner/`，按子树递归计数）；`verify` p50 1.6 ms、p95 7.2 ms（另一轮 5.3 / 56.9 ms）。<br>未重启时 cgroup inode 不变（5 次与 55 次调用期间各只有一个值）。运行器退出、由 `restart: always` 拉起后 inode 必变：0.8–2.6 s 观察到新 inode，2.3–6.8 s 后 `clean`，之后调用正常。<br>人为制造的残留都被监督进程发现：多出一个 uid 65534 进程 → 进程数 3；未删除的 `--detach` 沙箱 → 残留子 cgroup、调用目录与 `runsc` 状态文件。 |
| (g) cgroup OOM 不跨容器；非 root 调高 `oom_score_adj` | **成立** | 沙箱内申请到约 208 MiB 时被 OOM 终止（退出码 137），运行器（同一 pid）与容器不受影响。<br>非 root、无能力的进程能把自身与子进程的 `oom_score_adj` 调到 900。<br>OCI `oomScoreAdj` 不可用（第 4 条）。 |
| (h) 资源上限校准 | 部分完成（第 6 条） | 每沙箱宿主任务数 25–26（`pids.max` 32 只剩 6 个余量，沙箱内再起子进程即 `ENOMEM`）；运行器容器 768m 足够；CPU 见 (e)。 |
| (i) 用户命名空间的安装前检查 | **本机只验证了"未启用"的识别**；生产形态仍需 Linux 主机 | `docker info` 的 `SecurityOptions` 为 `["name=seccomp,profile=unconfined","name=cgroupns"]`，没有 `name=userns`，检查正确判定为"未启用"。<br>另一发现：本机 Docker Desktop 守护进程的默认 seccomp 为 `unconfined`，普通容器 `Seccomp: 0`；没有 Yama（`/proc/sys/kernel/yama` 不存在）。 |
| (j) N1：`/tmp`、`/dev/shm`、`/plugin` 不可写；残留核对 | **成立**（需补两处，第 4、8 条） | 只读 tmpfs 下写 `/tmp`、`/dev/shm` 得 `EROFS`，写 `/plugin`、`/`、`/opt`、`/app` 得 `EACCES`；对照：挂可写 tmpfs 时可写。<br>不挂 `/tmp` 时 runsc 会自动挂一个**可写**的 tmpfs（实测可写），所以显式挂只读 tmpfs 是必需的。<br>`runsc list`、子 cgroup 与 uid 65534 进程扫描能发现两类残留，并拒绝下一次调用（503）；清理后恢复。<br>调用期间运行器视角有 uid 65534 进程（Sentry，`CapEff` 0），gofer 为 uid 0、只有 `CAP_SYS_CHROOT`；调用结束后全部消失。<br>运行器（root，无 `CAP_KILL`）直接 `kill` uid 65534 进程得 `EPERM`；派生一个降到 uid 65534 的辅助进程执行 `kill(-1, SIGKILL)` 能清除。 |
| (k) N2 | **成立** | 见 (d)：删除之后插件无法经 `process.*` 取得 `fs`、`net`、`child_process`。 |
| (l) 换租户重启由监督确认 | 运行容器部分成立；非生产宿主未测 | 运行容器见 (f)。`runtime-dsh-np` 的 `POST /host/recycle` 依赖 T007 的实现，同一机制（重启后 cgroup inode 变化）在 T012 的 H1 中验证。 |
| E2、E3 | **未运行** | 依赖 T012 的 `stack:fault` 与完整栈。 |

**需要修订的设计**（下列 10 条已于 2026-11-16 写入本设计第 2、3、3a、4 节、"安全与隐私影响"、"被否决的更简单方案"、"风险"、"验证方式"与规格 AC5 / AC14、ADR-0043，已复审通过（2026-11-16）。以下保留为实测时的原始记录）：

1. **控制密钥交付（(c) 不成立，修订 ADR-0043"运行器"一条与本设计第 3 节启动第 2 步、AC5）**：compose 的文件 secret 无法保证"uid 0、0400"。在 Docker Desktop 上，属主随访问者变化，而且任何 uid 都能读取；在 Linux 主机上，属主是生成文件的宿主用户，而运行器的 root 没有 `DAC_OVERRIDE`，读不了其他用户 0600 / 0400 的文件。建议改为：
   - 运行器启动时 `lstat` 检查：普通文件、不是符号链接、非空、`(mode & 0o022) === 0`（组与其他人不可写），否则退出码 78。读入内存后不再访问该文件；
   - 容器内的机密性改由结构保证：沙箱根是不含 `/run/secrets` 的专用目录（第 4 条，实测 `ENOENT`）；Sentry 与 gofer 在 `pivot_root` 之后的空根中；
   - 宿主侧由 `stack:up` 生成文件：放在 0700 目录中，文件 0444（Linux 主机上运行器才能读取）；
   - Kubernetes 的 Secret 卷（`defaultMode: 0400`，属主为 root）仍可按"uid 0、0400"检查，随 4.6 交接；
   - 被否决的方案：`environment` 来源的 secret 与只读根冲突；从 OpenBao 拉取需要另一份引导凭据，问题相同；增加 `DAC_READ_SEARCH` 能力会扩大运行器权限。
2. **能力集合**：6 项改为 4 项（`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`）。同步 ADR-0043、本设计第 3 节容器参数表与冒烟 `runnerLimitsCheck`（"恰为 4 项"）。规格 034 的副本在 `runsc run` 形态下同样可以去掉 `SETPCAP` / `SETFCAP`，由规格 034 T001 确认。
3. **定制 seccomp**：
   - 在 moby 默认允许清单的基础上，按 4 项能力展开，去掉规格 034 C1 的显式拒绝项，另需：
     - `pivot_root`；
     - `ptrace`：systrap 需要，属于规格 034 第 4.1 节的例外。只按参数允许 7 种请求：`ATTACH`、`DETACH`、`CONT`、`SETOPTIONS`、`GETREGSET`、`SETREGSET`、`SETSIGMASK`，由 16 种候选逐项去掉得出。
   - 允许清单仍偏宽（392 个名称）。Docker Desktop 没有审计日志，`SCMP_ACT_LOG` 不产生任何记录，因此逐调用的最小化只能在 Linux 主机上做（规格 034 E11）。
   - Docker Desktop 没有 Yama，"`ptrace_scope ≥ 1`"不能作为本机开发形态的安装前检查。登记为开发形态的残余风险：`ptrace` 只受运行器自身 PID 命名空间与同 uid 规则约束。
   - 守护进程默认不加 seccomp，因此冒烟必须断言运行器 `Seccomp: 2`，并核对 `security_opt` 引用的是定制清单。
4. **OCI 规格（本设计第 3 节 `oci.ts`）**：
   - `root` 改为镜像内专用的只读目录（同规格 034 的 `/opt/sandbox/rootfs`），不使用运行器的根文件系统。实测以 `/` 为根时，沙箱能列出 `/run/secrets/control_key`（读取只被权限位挡住，而 Docker Desktop 上权限位不可靠）、运行器脚本与两个卷；
   - 只读根中必须预建挂载点 `/plugin`，否则 gofer `mkdir` 失败；
   - 删除 `oomScoreAdj`：运行器没有 `DAC_OVERRIDE`，runsc 写 `/proc/<pid>/oom_score_adj` 被拒，沙箱无法启动。规格 034 第 4.3 节同样受影响；
   - `/tmp` 与 `/dev/shm` 必须显式挂只读 tmpfs（已在设计中），测试锁定这一点。
5. **cgroup 委派的做法**：
   - compose 使用 `cgroup: private`；
   - 运行器启动时以 `SYS_ADMIN` 执行 `mount -o remount,rw /sys/fs/cgroup`，把自身全部进程移入叶子 `runner/`，再在根与 `guling-plugin/` 上启用 `+memory +pids +cpu`；
   - 做不到即 `/state.sandbox = 'unavailable'`（每沙箱 cgroup 为必需）。
6. **资源上限**：
   - 每沙箱 CPU 从 0.5 核改为 1 核（每个运行容器并发为 1，0.5 核只增加时延）；
   - `pids` 从 32 改为 64：gVisor 自身占 25–26 个宿主任务，32 的余量过小；
   - 内存 256 MiB 不变（插件可用约 200 MiB）；
   - 运行器容器 768m / 1 CPU / 256 pids 不变。
7. **监督进程（第 3a 节）**：
   - 两个 tmpfs 卷改为 `uid=0,gid=<监督进程 gid>,mode=0750`。按规格 034 的 0700，uid 10002 的监督进程读不到，这一点按访问控制规则推断，未单独实测；
   - 进程数按运行容器 cgroup 子树递归计数，基线 2；
   - `runsc` 状态卷在第一次调用后常驻一个 0 字节、0444 的普通文件 `null-netns`，判定 `runscStateEmpty` 时只放过这一个文件（且须是 0 字节的普通文件）；
   - 每个运行容器的 slice 由 `cgroup_parent` 创建，删除栈后会留在 VM 中，`stack:reset` 要负责清理。
8. **残留清场（N1）**：
   - 运行器在调用**前**也核对一次残留（不只在调用后），有残留即 503 并退出；
   - 清除 uid 65534 进程不能直接 `kill`（root 没有 `CAP_KILL` 时为 `EPERM`），改用降权到 65534 的辅助进程执行 `kill(-1, SIGKILL)`。按设计，清除后运行器仍然退出、换新容器，清除只用于缩短窗口。
9. **钩子与开发套件（第 2、3 节）**：
   - 新增只导出 `defineConnector` / `ToolFailure`、只依赖 zod 的入口 `@guling/mcp-kit/plugin`（实验以替身验证可行）。沙箱只允许插件导入这个入口与 zod，钩子对所有导入方生效；
   - 内置模块改为**允许清单**（如 `buffer`、`crypto`、`util`、`url`、`events`、`string_decoder`、`timers`、`path`、`assert`），不再使用拒绝清单。实测拒绝清单之外的 `wasi`、`sqlite`、`trace_events`、`test`、`os` 等都能导入。
10. **时延（(e)，报告协调者）**：
    - p95 在宿主有负载时超过 1.5 s，主要成本是 node 启动与导入 zod；
    - 建议在镜像构建时把 `child.ts`、钩子、`@guling/mcp-kit/plugin` 与 zod 预先打包为一个已擦除类型的 JS 文件（去掉沙箱内的类型擦除与逐模块解析），并用 E3 复测。CPU 1 核且宿主空闲时 p95 为 0.54 s；
    - 上限是否放宽由协调者决定。
    - **协调者决定（2026-11-16）**：先用不增加依赖的办法（镜像构建时以 `module.stripTypeScriptTypes` 擦除类型、只读的 Node 编译缓存）缩短冷启动；打包工具是新增依赖，只有零依赖的办法经 E3 证明不够时才另行提出。"p95 ≤ 1.5 s"保留为 E3 目标，条件为完整栈、每沙箱 1 核、宿主空闲；宿主有负载时的超出只记录，v1 不阻断（插件只读，用于试跑与低频调用）。已写入第 3 节"沙箱根与冷启动"。

#### T012 实测（E2、E3，2026-11-16，本机 Docker Desktop，宿主同时运行其他项目的容器）

- **E3 时延**（`pnpm plugin-runner:image:check` 的 `latency.test.ts`：与 compose 相同的运行容器设置、每沙箱 1 核、编译缓存已预热；每次 = `p-bmi` 一次 `tools/call`（新沙箱、调用前后残留核对、清场）+ 一次监督 `verify`；40 次）：p50 512 ms、p95 1109 ms、最大 1473 ms；测量时宿主 1 分钟负载 11.4 → 16.6（非空闲）。在宿主负载下 p95 仍 ≤ 1.5 s，满足目标；不需要另提打包方案。2026-11-17 复测（独立审查修复后重建的镜像，宿主负载 5.5–6.3，接近空闲）：p50 396 ms、p95 664 ms、最大 713 ms。2026-11-17 第二次复测（同一镜像，`plugin-runner:image:check --no-build`，宿主负载 7.5–7.9）：p50 392 ms、p95 505 ms、最大 794 ms。完整栈上经模型回合的端到端时延未单独统计（含脚本化模型与 DSH 回合，远大于插件调用本身）；资源占用与满速负载下的生产 p95（E3 第一部分）未测，记为未完成。
- **E2（`pnpm stack:fault --runs 3`，结果 `.tmp/fault/2026-11-16T11-51-16.926Z.json`）**：三轮共 36 项中 34 项通过，**结论不一致，E2 未达成**。
  - 每一轮都成立的：G1 死循环（约 16 s 内被 10 秒超时终止）、G4 标识外泄被拦截、G5 沙箱没有网络、G6 异常、G7 递归、G8 句柄参数在调用前被拒绝、F1 运行器进程崩溃（容器重启、监督确认后试跑恢复，22–70 s）、F2 试跑内核进程全部崩溃（16–17 s 内可重新开始试跑）；每一项之后 P1（空间会话照常应答）与 P5（试跑路径恢复）都成立；P2 生产运行时宿主三轮都未重启，P3 空间会话最后仍可用。
  - 不一致的两项：第 1 轮 G2（内存耗尽）、第 3 轮 G3（超大输出）判为"未拦截"，同一项在其他两轮通过；两次的 P1、P5 都成立（空间会话与后续试跑不受影响）。判定依据是回复文本是否含固定文本，失败的两次回复文本当时没有记录（之后已在 `fault.ts` 中补记回复摘要，未再跑完一轮）；推测是运行器在沙箱被杀或输出超限后自行退出（残留）时，data-plane 的调用落在运行器重启窗口内，回复为其他固定文本，而不是隔离失效。需在 Docker 恢复正常后重跑三轮确认。
  - 此前几次运行暴露并已修正的问题（见修订记录）：运行容器的 compose 健康检查进程被计为残留；`docker kill` 使重启策略失效；回收等待 30 秒过短；端到端用例遗留的试跑会话使非生产宿主固定在 e2e 租户（R92 的预期行为）。其中"回收等待改为 90 秒"的 server 改动因 Docker Desktop 严重降级（一次 231 kB 的构建上下文传输用了 3138 秒，宿主负载约 79）未能部署到本机栈，尚未在完整栈上验证。
- **E2 复验（2026-11-17，独立审查修复与"回收等待 90 秒"均已部署）**：
  - 第一次 `--runs 3`（`.tmp/6.4/v/fault1.log`）：第 1、2 轮 12/12 通过；第 3 轮 G1–G8 通过后，F1 的试跑会话一直得到 503 `plugins-unavailable`，运行至超时前由验证者中止（第 3 轮 F1、F2 未完成）。server 日志显示两个试跑运行容器先后因 `recycle-unobserved` 被移出池，各发生在运行器自行重启（F1 的 SIGKILL 与前一项故障后的重启）之后恰好 90 秒。
  - **原因（真实缺陷，不是预期的 503）**：运行器自行重启后，监督进程已经观察到新实例（cgroup inode 已变），而运行器还在启动自检、控制接口尚未监听。此时 server 的回收以"监督当前观察到的实例"为要被替换的实例，`POST /recycle` 因连接被拒而失败（此前被当作"已死的运行器会自行重启"而忽略），运行器随后在同一实例上就绪、不会再重启，90 秒后判为未观察到重启而移出池。被移出池的运行容器在 server 重启之前不再分配（L4，状态在进程内存中），两个都被移出即全部试跑 503。此前几次 E2 中 G2 / G3 / G4 偶发的"工具不存在或暂不可用"与同一机制一致（一个运行容器被移出池，重试的试跑会话落在另一个上或仍不可用）。
  - **修复**（`packages/core/src/plugins/runner-pool.ts` 的 `restartObserved`）：回收请求未送达、且监督仍观察到同一实例时重发，直到送达；已送达的请求不重发，接受请求却不重启的运行器仍在超时后移出池（失败即拒绝不变）。测试 `packages/core/test/plugins/runner-pool.test.ts` · `NFR-SEC-001 运行器已自行重启、控制接口尚未监听时，回收重发直到监督观察到新实例（E2）`（先红后绿）。不变量 P4 / P5 不放宽。
  - 确认运行（修复后重建 server 镜像，`.tmp/fault/2026-11-17T03-07-55.994Z.json`）：**三轮 36/36 通过，结论一致，E2 达成**。G1 约 14–17 s 被超时终止；F1 每轮 22 s 恢复，F2 每轮 16 s；G5 在第 2、3 轮因前一项故障后的重启按脚本新开试跑会话后通过（`retried-after-recycle`，预期行为）；运行期间 server 没有 `plugin.runner-anomaly` / `recycle-unobserved`；P2 三轮都未重启。
  - E2 只覆盖已实现的 G1–G8、F1、F2 与 P1–P5；G9、生产会话中的 G8、真实栈上的 H1、P6 / P7 与宿主内故障脚本仍未实现（T012 部分）。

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
  - `GET /v1/verify` 返回 `Verdict { clean, processCount, residualCgroups, callsDirEmpty, runscStateEmpty, limitsMatch, runnerInstance, observedAt }`；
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
  - "插件参数过大"（参数序列化后超过 16 KiB）；
  - "插件返回了不允许的内容，已拦截"；
  - "插件暂不可用，请重新开始试跑"。
- 运行 `pnpm gen:contracts`。

## 数据改动

迁移 `packages/db/migrations/0022_plugins.sql`（起草时预计 0035，实施时取下一个空号 0022），随后运行 `pnpm db:docs`。全部表带 `tenant_id`，RLS enable + force；只授予 `guling_app`。data-plane 只经定义者函数读取。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `plugins (id, tenant_id, space_id, name, title, description, author_id null, status, current_version_id null, suspended_reason null, created_at, updated_at)` | 唯一（`tenant_id`, `name`）；名称约束；`status in ('active','suspended','retired')` | L1 加密:否 |
| `plugin_drafts (id, tenant_id, plugin_id unique, author_id, bundle jsonb, bundle_hash, state, check_status, checked_bundle_hash, check_manifest, check_manifest_hash, check_problems, check_advisories, checked_at, submitted_at, synthetic_only, review_note, updated_at)` | 状态约束；大小约束 | L1 加密:否（源码与合成或参考数据，R97） |
| `plugin_versions (id, tenant_id, plugin_id, version, bundle, bundle_hash, manifest, manifest_hash, author_id null, approved_by null, fallback, approved_at, created_at)` | 唯一（`plugin_id`, `version`）；不可变触发器（人员列只允许置空）；`approved_by <> author_id` 检查 | L1 加密:否 |
| `plugin_runner_assignments (runner_id primary key, tenant_id, class, plugin_id, draft_id null, version_id null, author_id null, bundle_hash, runner_instance text null, status, reloads, reload_window_start, assigned_at, last_used_at)` | `status in ('loading','ready','restarted','evicting')` | L1 加密:否 |
| `sessions.plugin_drafts jsonb null` | `[{ draftId, bundleHash, runnerId }]`，写入后不可修改 | L1 加密:否 |
| `kernel_instances.trial boolean not null default false` | 试跑底座；规格 036 已交付时跳过 | L0 加密:否 |
| 函数 | `plugin_runner_claim`（另带插件、草稿 / 版本、作者与杂凑）、`plugin_sweep_tenants`（server 后台循环）、`plugin_catalog_assignments` 与 `plugin_runner_mark_anomalous`（授予 data-plane 角色）；重建 `auth_tool_context`（`plugin_drafts`）与 `auth_model_instance`（`trial`，授予网关角色）；`member_erase` 与下线登记表属暂停的 5.3，迁移头部写明恢复时的登记内容 | — |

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
| 宿主内核 | 沙箱逃逸 | 插件代码只在每次调用新建的 gVisor 沙箱中运行（独立 Sentry、专用只读根、uid 65534、能力为空、每沙箱 cgroup）；运行器容器 `cap_drop: [ALL]` 后只有 `runsc` 需要的 4 项能力，由定制 seccomp 约束（`ptrace` 只按参数允许 7 种请求；冒烟断言 `Seccomp: 2`）；`no-new-privileges`；生产要求用户命名空间（宿主上不出现 root）；`runsc` 自检失败即停用（AC14） |
| 网络 | 外传、攻击内部服务 | 沙箱 `--network=none`（只有回环）；运行器容器独占 internal 网络；钩子拒绝网络模块；冒烟与 G6 |
| 平台凭据 | 读控制密钥、令牌、私钥 | 控制密钥文件在所有 compose 形态（含 Linux 主机与单机生产）中为 0444，运行容器内任何 uid 都能读取，机密性只靠结构：沙箱根是不含 `/run/secrets`、运行器代码与卷的专用目录，不挂载任何密钥或运行器目录（E1 实测 `ENOENT`，自检核对顶层清单）；运行容器中只有 init、运行器与 `runsc` 进程；密钥每个运行容器一份、只授权本容器的控制接口（R95、R102）；启动时以 `O_NOFOLLOW` 打开并 `fstat` 同一描述符（普通文件、组与其他人不可写、32 B–4 KiB），只读一次入内存；Kubernetes 缺省严格检查 uid 0、0400；令牌由运行器校验，从不进入沙箱；沙箱环境只有 `GULING_CRYPTO`；结果含令牌原文即拦截 |
| 令牌重放 | 用于其他连接器、插件或租户 | `aud` = 插件 uuid，绑定运行容器、杂凑、租户与工具，60 秒；网络上也不可达 |
| 调用之间与租户之间的数据 | 读到前一次调用、其他会话或其他租户的输入 | 每次调用一个新沙箱，结束后 `runsc delete` 与残留核对；清单在加载时得出且不含调用数据；运行容器按租户固定，换租户即重启 |
| 真实数据 | 获取或回传标识 | 不能声明标识与句柄；参数中的句柄形态值被拒绝；结果按标识规则检查；级别 ≤ L2 的声明不可验证，残余风险见 R98 |
| 资源 | fork 炸弹、内存与 CPU 耗尽、挂起、超大输出 | 每次调用的超时与输出上限；容器的 pids / 内存 / CPU 上限；data-plane 的字节、时间与并发上限；连续异常即换新容器 |
| 运行器与回收 | 失陷的运行器伪报已回收、阻止退出、隐瞒残留 | 外部监督进程（规格 034 形态 A，独立 PID 与网络命名空间）以 cgroup inode、进程数、残留 cgroup 与卷判定；每次调用后由 data-plane 核对；回收与解除租户固定只认监督观察到的实例变化；不能核对即不用 |
| 动态代码 | `eval`、`vm`、`data:` 导入、WebAssembly、混淆 | `--disallow-code-generation-from-strings`；钩子对全部导入方生效，内置模块只允许清单内的 9 组，包只允许 `@guling/mcp-kit/plugin` 与 `zod`；导入插件前删除 `globalThis.WebAssembly`；只允许 `.ts`、行长、双向与零宽字符拒绝、提示项（纵深防御，非主要边界） |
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
13. **控制密钥的其他交付方式**（T001 修订第 1 条）：
    - 坚持"uid 0、0400"：compose 文件 secret 忽略 `uid` / `gid` / `mode`，Docker Desktop 上属主随访问者变化，做不到；
    - `environment` 来源的 secret：与运行容器的只读根冲突（E1 实测）；
    - 运行器从 OpenBao 拉取：需要另一份引导凭据，交付问题相同；
    - 给运行器加 `DAC_READ_SEARCH` 或 `DAC_OVERRIDE` 以读取 0400 / 0600 文件：扩大受信但可能失陷的运行器的权限，而机密性已经由专用沙箱根保证。
14. **OCI `oomScoreAdj` 加回 `DAC_OVERRIDE`**：只为调高一个数值就扩大运行器权限；改为 `runsc` 启动包装自行调高并由子进程继承（第 3 节）。
15. **`--jitless` 关闭 WebAssembly**：同时关闭 JIT，全部 JS 变慢，与冷启动目标冲突；删除 `globalThis.WebAssembly` 更简单。
16. **打包工具（esbuild 等）缩短冷启动**：新增依赖；先用 Node 自带的类型擦除与编译缓存，E3 证明不够时再提出（协调者决定）。
17. **内置模块拒绝清单**：E1 实测清单之外的 `wasi`、`sqlite`、`trace_events`、`test`、`os` 等都能导入，拒绝清单无法穷尽；改为允许清单。
18. **自写 C 程序 `oom-exec` 设置 `oom_score_adj`，或用 shell 包装**（否决，协调者决定）：已有组件 util-linux 的 `choom` 能直接 `exec` 目标、写入失败即非零退出，按宪章第 5 条选它；shell 包装引入解释器与引号问题（复审 L7）。`seccomp-canary` 仍是构建阶段的 C 小程序，因为 Node 不能调用 `ptrace`，也没有现成组件只做这一探针。
19. **控制密钥在 compose 中也严格检查 uid 0、0400**：compose 的文件 secret 做不到（E1 (c)）。改为缺省严格、compose 显式 `shape`，chart 禁止 `shape`（复审 D2）。

## 风险

| 编号 | 风险 | 缓解 | 跟进 |
|---|---|---|---|
| R92 | 非生产宿主内部同容器同 uid：同一租户内不同作者的试跑 DSH 实例可互读凭据与状态目录、挂载的工作目录（只读）与非生产宿主密钥；非生产宿主与空间实例同一基线，只读挂载了含全部租户工作目录的卷 `workspaces`，DSH 逃逸后可读其他租户的工作目录（内核边界审查） | 不能触达生产宿主；按租户固定，换租户须等实例全部停止并重启宿主，因此凭据与状态目录的影响限于同一租户；实例凭据可吊销；上限与空闲停止；冷却；其他租户在宿主被占用时得到 503；DSH 的文件与 bash 工具保持禁用；收窄工作目录挂载随 7.1 | 7.1 |
| R93 | 共同故障域：server、data-plane、model-gateway、PostgreSQL、宿主机总内存；运行容器池静态（每部署 2 个已发布插件、2 个并行试跑） | 各项上限；`stack:up` 容量检查；E3；`pending-capacity` 可见 | 7.1 |
| R94 | 配置错误导致类别混用 | 启动检查；宿主与运行器报告类别并核对；监听类别核对；不回退；冒烟拓扑与 `docker inspect` | — |
| R95 | 运行器容器持有 `runsc` 需要的 4 项能力（含 `SYS_ADMIN`）；开发形态（本机 Docker Desktop）中这些能力属于宿主 VM 内的 root；gVisor 或 `runsc` 的漏洞可能导致沙箱逃逸并取得运行器的能力 | 插件代码不在运行器进程中；定制 seccomp 拒绝高风险系统调用；`no-new-privileges`、只读根；生产形态要求用户命名空间，否则全部插件停用；外部监督进程（规格 034 形态 A）确认重启、残留与租户解除，失陷的运行器无法伪报；按租户固定；零网络；`runsc` 签名校验与版本锁定，随安全公告更新。另：所有 compose 形态（含单机生产）中控制密钥文件为 0444，逃逸到运行容器即可读到本容器的控制密钥（只能控制本容器：加载与回收，回收由监督进程确认）；生产形态的 `userns-remap`、cgroup 委派与 systrap 在 T001b 之前未实测，生产类别保持停用 | 运维手册；T001b |
| R96 | 已批准插件的语义风险：计算错误、误导、输出中的注入、时间炸弹；发布前没有监督否决（4.4 暂停，规格 036 的 `pr1` 同样推迟） | 非作者审核全部源码与提示项；版本不可变、杂凑与清单核对；输入防护；级别 ≤ L2；停用与暂停；按插件的工具审计 | 4.4、6.3 恢复后加入复核与闸门 |
| R97 | 真实数据进入插件：开发者写进源码包（以 L1 明文入库），或成员在参数中输入敏感文本 | 声明与审核；模板只放合成数据；零出站、不收日志、每次调用后进程退出；参数句柄拒绝；结果的标识规则检查；误入时由平台管理员按运维手册清除 | 运维手册 |
| R98 | "只读、≤ L2、不含标识"是插件自己的声明，无法从代码上验证：插件可能返回超出声明级别的内容（例如回显成员输入的敏感文本，或返回不符合标识规则形态的个人信息） | 结果的标识规则检查（形态之外的个人信息查不出）；参数句柄拒绝；级别裁剪按声明级别；插件拿不到真实数据源（零出站、无句柄解析），能返回的只有源码中的内容与本次参数；人工审核；试跑只对作者本人 | 若引入上游访问，必须先有结果级别的运行时判定 |
| R102 | 插件运行容器在开发形态与 compose 形态下的残余：（1）本机 Docker Desktop 没有 Yama，定制 seccomp 允许的 `ptrace`（7 种请求）只受运行器自身 PID 命名空间与内核 uid / 能力检查约束。请求类型过滤只限制 `ptrace` 能做什么，不能阻止附加并劫持一个可附加的同 uid 进程，例如逃逸到运行容器中的 uid 65534 进程附加同 uid 的 Sentry；（2）守护进程默认 seccomp 为 `unconfined`，定制清单漏配时不会退回默认清单；（3）在所有 compose 形态（含 Linux 主机与单机生产）中，控制密钥文件为 0444，运行容器内任何 uid 都能读取；Docker Desktop 上文件 secret 的属主还随访问者变化；（4）没有用户命名空间（同 R95）；（5）LinuxKit 的 cgroup2 没有 `nsdelegate`，运行器重新挂载后能改写自身容器的上限（试跑类别以 `RUNNER_CGROUP_ROOT_LIMITS=supervised` 运行） | 运行器没有 `CAP_SYS_PTRACE`，不能附加其他 uid 的进程（真正的控制是内核的 uid 与能力检查）；每个运行容器并发为 1，同一时刻只有一个沙箱的 Sentry；`ptrace` 只按参数允许 7 种请求；运行器启动时自检 `Seccomp: 2`、`NoNewPrivs`、能力掩码与金丝雀，冒烟再断言 `Seccomp: 2`、`security_opt` 与 `PTRACE_POKEDATA` 被拒；控制密钥的机密性靠结构：专用沙箱根（不含 `/run/secrets`，自检核对顶层清单）、运行容器中只有 init、运行器与 `runsc` 进程、密钥每容器一份且只授权本容器的控制接口；开发形态只承载合成数据；生产形态的安装前检查要求 `userns-remap` 与 Yama `ptrace_scope` 恰为 1，T001b 之前生产类别停用；（5）运行器在 `/state.rootLimits` 报告 `supervised`，server 只在 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 时使用；监督进程在每次调用后核对 `limitsMatch`，不符即持久标记并回收（调用后的时点核对） | 运维手册（开发形态说明）；T001b；4.12（控制接口改 mTLS 后密钥文件退出） |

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
  - `11`：R92–R98、R102，R11 的影响面改为"同一宿主类别、同一租户内"。
- **规格注记**：
  - 规格 010：插件目录、RPC 收紧、日志截断；
  - 规格 011：运维部署的连接器仍是访问上游系统的途径；
  - 规格 009：按宿主单飞；
  - 规格 034：插件运行容器复用 C1 的 seccomp 与用户命名空间要求；T001 的发现（`runsc run` 只需 4 项能力、`oomScoreAdj` 在没有 `DAC_OVERRIDE` 时使沙箱无法启动、不显式挂载时 `/tmp` 自动挂为可写）已注记到规格 034 修订记录，待 034 恢复时确认；
  - 规格 036：试跑底座由 ADR-0043 决定；对暂停步骤依赖的处理表（规格"依赖与顺序"），在 6.2 重新规划时采纳。本次不修改规格 036。
- **接触面清单**"已知行为"：非生产宿主使用同一启动基线。
- **mcp-kit README**：编写插件；运行时的参数与结果检查。
- **运维**：
  - `runsc` 由镜像内置（签名校验），宿主不需安装；嵌套 cgroup 委派的前提与检查（`cgroup: private` 与运行器的委派步骤）；`stack:reset` 清理遗留的 `guling-plugin-*.slice`；
  - 开发形态的残余风险（R102）与控制密钥文件的生成位置和权限；
  - 生产 `userns-remap`（缺少时全部插件停用）；监督进程的部署与处置（`plugin.runner-anomaly`）；
  - 容量表；
  - 插件暂停与停用；
  - 误入真实数据的清除；
  - `pnpm stack:fault`。
- **CLAUDE.md** 常用命令：`pnpm plugin:new`、`plugin:try`、`plugin:pack`、`stack:fault`、`plugin-runner:image:check`。
- **路线图**：
  - 6.4 的内容改为"连接器插件的开发、草稿试跑与发布；试跑实例"；
  - REQ 列改为 `REQ-FAC-004, REQ-DP-003, REQ-DP-008`；
  - 进展日志记录范围调整。

## 验证方式

| AC | 测试（文件 · 名称） |
|---|---|
| AC1 | `packages/mcp-kit/test/plugin-template.test.ts` · `REQ-DP-008 模板生成的插件可打包并通过检查`；`tools/plugin/test/cli.test.ts` · `REQ-DP-008 plugin:try 按总线规则校验并裁剪结果` |
| AC2 | `packages/core/test/plugins/rules.test.ts` · `REQ-DP-003 插件工具只读且不超过 L2`、`REQ-DP-003 插件不得声明标识与句柄参数`、`REQ-DP-008 源码包只允许 .ts 且限制行长`、`NFR-SEC-001 双向与零宽字符被拒绝`、`REQ-DP-008 数据块与动态代码列为提示项`、`NFR-SEC-001 源码包导入只允许相对路径、@guling/mcp-kit/plugin、zod 与内置模块允许清单`（模板与 `plugin:pack` 共用同一检查）；`apps/data-plane/test/catalog.test.ts` · `REQ-DP-003 CONNECTORS 中 p- 前缀被拒绝`（原有收录用例保持通过） |
| AC3 | `apps/server/test/fixtures/plugin-visibility.json`；`apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-002 插件草稿对他人不可见` |
| AC4 | `apps/server/test/plugins.isolation.test.ts` · `REQ-DP-003 检查记录清单与问题，杂凑变化即失效`；`apps/data-plane/test/plugin-catalog.test.ts` · `REQ-DP-003 插件目录按规则收录` |
| AC5 | `apps/plugin-runner/test/runner.test.ts` · `NFR-SEC-001 控制密钥以 O_NOFOLLOW 打开，符号链接、非普通文件、组与其他人可写、短于 32 B 或长于 4 KiB 即以码 78 退出`、`NFR-SEC-001 0444 的普通密钥文件在 shape 模式下通过`、`NFR-SEC-001 缺省 strict 模式要求 uid 0、0400`、`NFR-SEC-001 控制密钥只读取一次`、`NFR-SEC-001 seccomp/NNP/能力集合不符即 sandbox 为 unavailable`、`REQ-FAC-004 cgroup 委派失败或运行容器能改写自身 memory.max 即 sandbox 为 unavailable`、`REQ-FAC-004 每次启动只加载一次并固定租户`、`NFR-SEC-001 令牌 aud 为插件 uuid 并绑定运行容器、杂凑与租户`、`NFR-SEC-001 令牌不进入沙箱`、`REQ-FAC-004 每次调用一个新沙箱，调用前与调用后都核对残留，有残留即拒绝下一次调用`、`REQ-FAC-004 残留进程扫描计入除 init、自身与辅助进程外的全部进程`、`REQ-FAC-004 残留的 uid 65534 进程由降权辅助进程（空环境、无继承描述符、setgroups([])、限时等待）清除，之后运行器无论成败都退出`、`REQ-FAC-004 runsc 经 choom 启动，写 oom_score_adj 失败即中止本次调用`、`NFR-SEC-001 每次调用的目录 0700、文件 0600`、`REQ-FAC-004 沙箱超时与输出上限`；`apps/plugin-runner/test/oci.test.ts` · `NFR-SEC-001 OCI 规格无网络、专用只读沙箱根、uid 65534、能力为空、每沙箱 cgroup`、`NFR-SEC-001 /tmp 与 /dev/shm 显式挂只读 tmpfs`、`REQ-FAC-004 OCI 规格不含 oomScoreAdj`、`REQ-FAC-004 每沙箱资源为 256 MiB、pids 64、CPU 1 核`、`NFR-SEC-001 runsc 参数固定`；`apps/plugin-runner/test/seccomp-profile.test.ts` · `NFR-SEC-001 seccomp 只按参数允许 7 种 ptrace 请求且不含显式拒绝项`；`pnpm plugin-runner:image:check`（镜像与真实 `runsc`）· `apps/plugin-runner/test/image/sandbox-image.test.ts` · `NFR-SEC-001 沙箱根顶层清单与登记一致，不含 /run/secrets、/run/plugin、两个卷、运行器代码与 mcp-kit 主入口，预建 /plugin`、`REQ-FAC-004 只读编译缓存可用且不影响运行`、`NFR-SEC-001 自检探针确认沙箱内看不到密钥、卷与运行器代码`；`apps/plugin-runner/test/image/oom.test.ts` · `REQ-FAC-004 Sentry 与 gofer 继承 choom 设置的 oom_score_adj 1000`；`apps/plugin-runner/test/image/canary.test.ts` · `NFR-SEC-001 seccomp-canary 在定制清单下得到 EPERM，在默认清单下不是 EPERM`；`apps/plugin-runner/test/sandbox.test.ts` · `NFR-SEC-001 钩子对所有导入方生效，内置模块只放行允许清单`、`NFR-SEC-001 包只允许 @guling/mcp-kit/plugin 与 zod，data: 与远程导入被拒`、`NFR-SEC-001 插件无法经 process.getBuiltinModule 或 process.binding 取得内置模块`、`NFR-SEC-001 导入插件前 WebAssembly 已不可用`；`packages/mcp-kit/test/plugin-entry.test.ts` · `REQ-DP-008 插件入口只导出 defineConnector 与 ToolFailure，只依赖 zod`；冒烟 · `runnerLimitsCheck`（能力集合恰为 4 项、运行器 `Seccomp: 2`、`security_opt` 引用定制清单、`PTRACE_POKEDATA` 探针得到 `EPERM`、监督进程 gid 不是 65534） |
| AC6 | `apps/data-plane/test/plugin-catalog.test.ts` · `REQ-FAC-002 草稿工具只在绑定它的试跑会话中可见`、`NFR-SEC-001 试跑会话的白名单只增加绑定的草稿工具`；`apps/data-plane/test/trial-session.test.ts` · `REQ-FAC-002 试跑会话中的写工具不执行且无待办`、`NFR-SEC-001 试跑实例与会话种类不一致即拒绝`；`apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-002 插件试跑会话在试跑池实例上`、`REQ-FAC-002 不同作者不共用运行容器` |
| AC7 | `packages/core/test/runtime-pool.test.ts` · `REQ-FAC-004 试跑池只在非生产宿主上启动，不回退`；`apps/server/test/config.test.ts` · `REQ-FAC-004 非生产宿主与运行容器配置检查`；`apps/runtime-host/test/host.test.ts` · `REQ-FAC-004 HOST_CLASS 与实例上限`；`apps/data-plane/test/listener-class.test.ts`、`apps/model-gateway/test/listener-class.test.ts` · `NFR-SEC-001 监听类别与实例类别不一致即拒绝`；冒烟 · `REQ-FAC-004 非生产容器只能到达模型网关与工具总线`、`REQ-KER-005 两类运行时宿主的启动策略相同`；`apps/server/test/composition.test.ts` · `REQ-KER-005 非生产启动计划只有模型网关地址不同` |
| AC8 | `packages/core/test/runtime-pool.test.ts` · `REQ-SES-002 试跑实例放弃后不做路由重启并进入冷却`、`NFR-AVL-001 挂起的非生产宿主不推迟生产健康检查`、`REQ-SES-002 远程启动超时`；`packages/core/test/plugins/runner-pool.test.ts` · `REQ-FAC-004 生产插件 10 分钟内重载 3 次即暂停` |
| AC9 | `apps/data-plane/test/rpc.test.ts` · `NFR-SEC-001 连接器 RPC 不跟随重定向且按流限制字节数`（含 `initialize` 与 `tools/list`）；`apps/data-plane/test/plugin-invoker.test.ts` · `NFR-AVL-001 插件调用超时与并发上限`、`NFR-PRIV-002 参数含句柄形态即拒绝`、`NFR-PRIV-002 结果命中标识规则或含令牌即拦截`、`NFR-AVL-001 运维连接器不受插件上限影响`；`apps/data-plane/test/catalog.test.ts` · `NFR-SEC-001 日志中插件字符串被截断并去掉控制字符`；`apps/model-gateway/test/nonprod-inflight.test.ts` · `NFR-AVL-001 非生产实例并发超限 429` |
| AC10 | `apps/server/test/plugins.isolation.test.ts` · `REQ-FAC-004 非作者的空间负责人批准后上线`、`REQ-FAC-004 兜底审核人为作者时拒绝`、`REQ-FAC-004 批准杂凑不一致即拒绝`、`REQ-FAC-004 清单杂凑不一致不收录`、`REQ-DP-003 已发布插件只在所属空间可见且须写入白名单`、`REQ-AUD-001 批准审计失败即回滚`；`packages/db/test/plugins.isolation.test.ts` · `NFR-SEC-001 插件表 RLS、版本不可变、批准人不等于作者` |
| AC11 | `packages/core/test/plugins/runner-pool.test.ts` · `NFR-SEC-001 回收与换绑前先移出目录并等待确认`、`REQ-FAC-004 试跑运行容器空闲回收`、`NFR-SEC-001 回收只在监督观察到实例变化且 clean 后生效`、`NFR-SEC-001 运行器自报的 bootNonce 不作判定`、`NFR-SEC-001 运行器已自行重启、控制接口尚未监听时，回收重发直到监督观察到新实例（E2）`、`REQ-FAC-004 server 启动回收全部试跑运行容器`；`apps/data-plane/test/plugin-catalog.test.ts` · `NFR-SEC-001 移出后拒绝新调用并在进行中调用结束后确认`；`apps/data-plane/test/plugin-invoker.test.ts` · `NFR-SEC-001 每次调用后监督 verify 不通过即移出目录` |
| AC12 | `pnpm stack:fault` · `REQ-FAC-004 插件与试跑故障不影响空间实例（F1 终止）` … `（G9 标识与句柄拦截）` |
| AC13 | `packages/kernel-dsh/test/dsh.contract.test.ts` · `REQ-KER-005 非生产 profile 的启动组合与空间实例相同`；`packages/core/test/plugins/rules.test.ts` · `REQ-KER-005 源码包不能携带入口、技能或挂载字段` |
| AC14 | `apps/server/test/plugins-preconditions.test.ts` · `NFR-SEC-001 runsc 自检失败即停用插件`、`NFR-SEC-001 生产形态无用户命名空间、Yama ptrace_scope 不为 1 或文件缺失即停用全部插件（含试跑）`、`NFR-SEC-001 PLUGIN_PRODUCTION_CLASS 缺省 disabled 时不分配生产类别运行容器`、`NFR-SEC-001 监督进程不可用即不使用该运行容器`；`packages/core/test/plugins/runner-pool.test.ts` · `REQ-TEN-002 插件运行容器按租户固定，换租户先重启且由监督确认`；`packages/core/test/runtime-pool.test.ts` · `REQ-TEN-002 非生产宿主按租户固定，有实例时其他租户 503，空闲时重启并经监督确认后换租户`；`apps/runtime-host/test/host.test.ts` · `REQ-TEN-002 host/recycle 只在无实例时退出`；`apps/plugin-runner/test/supervisor.test.ts` · `NFR-SEC-001 Verdict 以 cgroup inode、进程数、残留 cgroup 与卷判定`、`NFR-SEC-001 进程数按子树递归计数，基线为 2`、`NFR-SEC-001 runsc 状态卷只放过顶层 0 字节普通文件 null-netns`、`NFR-SEC-001 null-netns 非 0 字节、为符号链接、为目录、位于子目录或名称不同都算残留`、`NFR-SEC-001 运行容器 cgroup 上限与配置不符即不 clean`；`apps/server/test/plugins.isolation.test.ts` · `REQ-TEN-002 演示租户与 e2e 租户先后试跑与使用插件`；冒烟 · `NFR-SEC-001 runsc 自检通过且每沙箱 cgroup 生效`、`NFR-SEC-001 监督进程能只读列出两个卷`、`NFR-SEC-001 监督容器与运行容器分处不同 PID 与网络命名空间`；`pnpm stack:fault` · H1 换租户 |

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
- 2026-11-16 T001 实测（E1）：结论写入第 11 节"T001 实测"。(a)(b)(d)(f)(g)(j)(k) 成立；(c) 不成立（compose 文件 secret 无法呈现为 uid 0、0400）；(e) p95 在宿主负载下超过 1.5 s，已报告协调者；需修订 10 处（控制密钥交付、4 项能力、seccomp 增补 `pivot_root` 与按参数过滤的 `ptrace`、专用沙箱根并删除 `oomScoreAdj`、cgroup 委派做法、资源上限、监督卷权限与 `null-netns`、调用前残留核对、`@guling/mcp-kit/plugin` 入口与内置模块允许清单、时延优化）。这些修订尚未写入第 3、3a 节，待 ADR-0043 修订并重新评审（随后已写入，见下一条）。
- 2026-11-16 按 T001 实测修订（第 11 节"需要修订的设计"1–10，协调者决定），修订待复审：
  - 控制密钥：启动时 `lstat` 检查（普通文件、非符号链接、非空、组与其他人不可写），只读一次入内存；机密性由专用沙箱根保证；`stack:up` 在 0700 目录中生成 0444 文件；Kubernetes Secret 卷仍按 uid 0、0400 严格检查（4.6）；被否决方案第 13 项；
  - 运行器能力 6 项改为 4 项（`SYS_ADMIN`、`SETUID`、`SETGID`、`SYS_CHROOT`），冒烟"恰为 4 项"；
  - 定制 seccomp 增加 `pivot_root` 与按参数只允许 7 种请求的 `ptrace`；冒烟断言 `Seccomp: 2` 与 `security_opt`；生产要求 Yama `ptrace_scope ≥ 1`；开发形态残余风险 R102；
  - OCI：专用只读沙箱根 `/opt/plugin-sandbox/rootfs`（预建 `/plugin`）；删除 `oomScoreAdj`，改由 `runsc` 启动包装调高自身 `oom_score_adj` 并由子进程继承；`/tmp`、`/dev/shm` 显式只读 tmpfs 由测试锁定；
  - cgroup 委派：`cgroup: private`、重新挂载为可写、进程移入叶子 `runner/`、启用控制器，失败即 `sandbox = 'unavailable'`（启动第 3 步）；
  - 每沙箱 CPU 1 核、pids 64、内存 256 MiB；
  - 监督卷 `uid=0,gid=<监督 gid>,mode=0750`；进程数递归计数、基线 2；`null-netns` 例外；`stack:reset` 清理遗留 slice；
  - 调用前也核对残留；残留进程由降到 uid 65534 的辅助进程 `kill(-1, SIGKILL)` 清除，之后运行器仍退出；
  - 新增插件入口 `@guling/mcp-kit/plugin`；钩子对所有导入方生效；内置模块改为允许清单；删除 `globalThis.WebAssembly`；`child.ts` 不再导入 `packages/core`；
  - 冷启动：镜像构建时 `module.stripTypeScriptTypes` 擦除类型与只读编译缓存，不引入打包工具；"p95 ≤ 1.5 s"为 E3 在完整栈、每沙箱 1 核、宿主空闲下的目标，负载下的超出只记录；
  - 更新安全表、被否决方案第 13–17 项、R95、R102、验证方式 AC5 / AC14、同步清单。
- 2026-11-16 按复审（文档：修复后批准；安全：修复后通过）修订，协调者决定：
  - 控制密钥：改为 `open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` + 对同一描述符 `fstat`（普通文件、组与其他人不可写、32 B–4 KiB）；`RUNNER_KEY_CHECK` 缺省 `strict`（uid 0、0400），compose 显式 `shape`，`chart:check` 禁止 `shape`；Kubernetes 投射卷的符号链接以 `subPath` 或"解析后须在挂载内"交接 4.6；0444 在所有 compose 形态中都可被容器内任何 uid 读取，机密性只靠结构（安全表、R95、R102）；宿主目录 `deploy/compose/.generated/plugin-runner/`，`stack:up` 校验目录与文件权限（D2、D3、L1、L3）；
  - 启动第 3 步运行时加固自检：`Seccomp: 2`、`NoNewPrivs: 1`、能力掩码恰为 4 项、`seccomp-canary`；cgroup 委派改为第 4 步并要求 `nsdelegate` 或写根 `memory.max` 得 `EPERM`；监督 `clean` 增加运行容器上限核对 `limitsMatch`（M1、M3）；
  - seccomp 清单单元测试与冒烟 `PTRACE_POKEDATA` 探针；R102 写明请求过滤挡不住附加同 uid 进程（M2）；
  - 新增 T001b（Linux 主机，阻断生产类别）；`PLUGIN_PRODUCTION_CLASS` 缺省 `disabled`；Yama 改为恰为 1，缺失即不满足；生产形态的结论改写为"预期，由 T001b 验证"（M4、D6）；
  - 清除辅助进程的约束与全进程扫描；每次调用目录 0700 / 文件 0600；监督 gid 不得为 65534；`null-netns` 只在顶层、`lstat`（L4、L5、L6）；
  - `oom-exec` 与 `seccomp-canary` 为构建阶段编译的静态小程序，写 `oom_score_adj` 失败即中止调用；镜像检查 `pnpm plugin-runner:image:check` 承担依赖镜像与真实 `runsc` 的测试（D4、L7）；
  - 自检探针核对沙箱根顶层清单（L8）；编译缓存以合成示例插件、相同参数预热（L9、D10）；
  - 第 11 节注明 4 项能力来自实验 `caps` 步骤，实验文件仍列 6 项（L11）；AC2 增加导入允许清单的命名测试（D5）；被否决方案第 18、19 项；旧修订记录补注（D8）。
- 2026-11-16 协调者决定（复审 L7、宪章第 5 条）：`oom_score_adj` 改用 util-linux 的 `choom -n 1000 -- runsc …`（不经 shell，写入失败即非零退出、调用中止），自写的 C 程序 `oom-exec` 列为被否决方案；`seccomp-canary` 是唯一的构建阶段 C 程序，不进沙箱根；`PLUGIN_PRODUCTION_CLASS` 在 ADR-0043 范围内，不另立 ADR。修订已复审通过（autonomous, 2026-11-16）。
- 2026-11-16 实施（T002–T011、T013 部分；步骤 6.4）记录的偏离（协调者已决定的 1–3 项，其余为实施中的决定，均失败即拒绝或只收紧）：
  1. **没有 `CryptoSuite`**（4.3c 暂停在分支 `wip/4.3c-part1`）：`bundleHash`、`manifestHash` 直接用 `node:crypto` 的 SHA-256；4.3c 合入时统一迁移。
  2. **迁移编号 0022**（不是 0035）：`packages/db/migrations/0022_plugins.sql`。`member_erase` 与下线登记表属暂停的 5.3，尚不存在：迁移头部写明 5.3 恢复时要登记的内容（四张表 `delete`、人员列置空），在此之前的缺口同规格 036 的 R101（源码包只含合成或参考数据，R97）。`kernel_instances.trial` 已由 0021 交付。
  3. **试跑底座的宿主**：试跑池从生产 runtime-host 移到 `runtime-dsh-np`（`kernel-np`，按租户固定，`runtime-dsh-np-sup` 确认重启）。`TRIAL_MAX_INSTANCES` 在配置了非生产宿主时缺省 2，未配置时为 0 且试跑一律 503 `trial-unavailable`（不回退）。R84、R92 与规格 036 的过渡说明相应更新。
  4. **函数与接口的细节**：`plugin_runner_claim` 另带插件、草稿 / 版本、作者与杂凑参数（写分配行所需）；新增 `plugin_sweep_tenants()`（后台循环在 RLS 下看不到其他租户，同 `preset_sweep_tenants` 的做法）；重建 `auth_model_instance` 增加 `trial`（网关的监听类别核对需要实例类别，只授予 `guling_gateway`）。接口另有 409 `plugin-published`（删除发布过的插件）、审核路径以插件 id 为键、`createSession` 同时带已发布 preset 与 `pluginDraftIds` 时 400、检查状态含 `checking`。
  5. **监督接口的线上形式**：`residualCgroups` 为数量；观察失败（没有实例、读不到 slice）返回 503，调用方按不可用处理（原实现返回 200 + `clean: false`）。端口 9444。
  6. **Docker Desktop 上的 cgroup 委派**：LinuxKit 的 cgroup2 挂载没有 `nsdelegate`，重新挂载后写命名空间根的 `memory.max` 不会得到 `EPERM`，按第 3 节启动第 4 步运行器只能停用。实施为 `RUNNER_CGROUP_ROOT_LIMITS`：缺省 `strict`（按设计停用）；`supervised` 只允许试跑类别，此时运行容器自身上限的唯一控制是监督进程每次调用后的 `limitsMatch`（失陷的运行器放宽上限会在下一次 `verify` 时被发现并移出目录）。生产类别始终 `strict`。本机 compose 的 t1 / t2 设 `supervised`；登记进 R102（开发形态残余）。
  7. **生产形态的安装前检查结果**：server 以 `PLUGIN_HOST_PRECONDITIONS=verified`（安装前检查确认 `userns-remap` 与 Yama `ptrace_scope = 1` 后写入）判定；`NODE_ENV=production` 且没有它时全部插件停用（含试跑）。本机 compose 同样是 `NODE_ENV=production`，以显式的 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 接受开发形态（每次启动告警 `plugin.dev-host-allowed`；与 `PLUGIN_PRODUCTION_CLASS=enabled` 同时出现即拒绝启动），同 `GULING_ALLOW_INSECURE_COOKIE` 的做法。新增配置 `PLUGINS_ENABLED=1`、`PLUGIN_SUPERVISOR_GID`（启动检查不得为 0 或 65534）。
  8. **compose profile**：试跑运行容器 t1 / t2、它们的监督进程、`runtime-dsh-np` 与 `runtime-dsh-np-sup` 不设 profile（本机开发要能走完整条路径）；生产运行容器 p1 / p2 及其监督进程放在 profile `plugins-production`（T001b 之前生产类别停用，不启动）。slice 名为 `guling-plugin-<t1|t2|p1|p2>.slice` 与 `guling-runtime-np.slice`。
  9. **调用后监督异常**：data-plane 没有通知 server 的新接口；它把该运行容器移出自己的目录，直到分配行上监督观察到的实例改变；server 的 10 秒状态轮询（同样以监督为准）发现不 `clean` 或实例改变即回收。
  10. **生产重载计数**：分配行在回收时删除，计数保存在 server 进程内（按租户、插件，10 分钟窗口）；server 重启即重新开始计数。
  11. **runtime-host 的非生产补充**：非生产宿主启动时清空自己的实例目录；`INSTANCE_MAX_RSS_MB` 缺省 768、`INSTANCE_MAX_STDOUT_BYTES_PER_SEC` 缺省 1 MiB。
  12. **沙箱 node 参数**：另加 `--allow-fs-write=/opt/app/compile-cache`：Node 的权限模型在缓存目录不可写时完全不使用 `NODE_COMPILE_CACHE`；该目录在只读沙箱根上，真实写入仍为 `EROFS`，插件也取不到 `fs`（钩子）。
  13. **端到端用例**：生产类别停用期间，已发布插件不能在成员会话中调用；`e2e/browser/plugins.spec.ts` 覆盖上传 → 检查 → 试跑（试跑会话中真实调用 gVisor 沙箱）→ 提交 → 非作者负责人批准，并断言控制台显示"等待上线"与原因。写入白名单与成员会话调用由 data-plane 单元测试（`plugin-catalog.test.ts`）覆盖，T001b 之后补入端到端。
  14. **测试位置**：`REQ-FAC-002 不同作者不共用运行容器` 同时在 `runner-pool.test.ts` 与 `plugins.isolation.test.ts`；`REQ-FAC-004 清单杂凑不一致不收录`、`REQ-DP-003 已发布插件只在所属空间可见且须写入白名单` 在 `apps/data-plane/test/plugin-catalog.test.ts`（收录判定在 data-plane）。
- 2026-11-16 按实施后的审查修订（安全审查：有条件通过，M1 / M2 与 L1–L3 已修复；内核边界审查：通过，低项已修复）：
  - **M1**：调用后监督 `verify` 不通过不再只由 data-plane 在内存中拦截：新增定义者函数 `plugin_runner_mark_anomalous(runner_id, instance)`（只授予 `guling_dataplane`，只把该实例上的分配置为 `restarted`），server 的状态轮询对 `restarted` 一律按回收流程处理（运行器事后"恢复干净"也不会被重新使用）；data-plane 的拦截只在分配行上监督观察到的实例改变后才解除（`refreshPluginCatalog` 不再无条件解除）。上一条第 9 项相应修订。
  - **M2**：运行器在 `/state.rootLimits` 报告 `strict` / `supervised`；server 只在 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 时使用 `supervised` 的运行容器（`RunnerPool.allowSupervisedRootLimits`），否则该运行容器不可用。R102 (5) 改写为"调用后的时点核对"。
  - **L1**：移出只认 `200 { evicted: true }`（data-plane 未启用插件目录时也返回确认）。**L2**：试跑会话绑定的草稿与同名已发布插件同时可见时，只保留草稿条目。**L3**：试跑会话的按成员上限不再因缺少 preset 服务而跳过（没有即拒绝）。L4（`chart:check` 拒绝 `GULING_ALLOW_DEV_PLUGIN_HOST` 与 `RUNNER_KEY_CHECK=shape`）随 4.6 交接；L5（生产重载计数持久化）在 T001b 之前完成。
  - 内核边界低项：契约用例断言每个禁用行恰好出现一次并清理临时目录；runtime-host 注释改正；R92 补记非生产宿主只读挂载全部租户的工作目录卷（收窄随 7.1）。
- 2026-11-16 按文档一致性审查修订：数据改动表改为 0022 并列出实际的函数；接口改动补"插件参数过大"；风险表 R92、R102 (5) 与 arc42 对齐；冒烟名称以 `tools/stack/src/plugin-checks.ts` 的 `runtimeClassesCheck`、`runnerLimitsCheck`、`runnerNetworkCheck` 为准（验证方式表中的冒烟名称是这三项的组成部分）。
  - **T012 未完成（部分）**：`pnpm stack:fault`（`tools/stack/src/fault.ts`）实现了 G1–G8（死循环、内存耗尽、超大输出、标识外泄、网络、异常、递归、句柄参数，均在试跑会话中）、F1（终止两个试跑运行容器）、F2（终止非生产运行时宿主）与不变量 P1–P5（空间会话始终应答、生产运行时宿主未重启、故障被固定文本拦截、试跑路径恢复）。尚未实现：`tools/stack/fault/host/*` 与 `docker-compose.fault.yml`（宿主内故障改为 `docker kill` 注入）、G9 与生产会话中的 G8（生产类别在 T001b 之前停用，已发布插件不能在成员会话中调用）、H1 换租户（由 `apps/server/test/plugins.isolation.test.ts` · `REQ-TEN-002 演示租户与 e2e 租户先后试跑与使用插件` 以假运行容器覆盖，真实栈上的 H1 待补）、P6 / P7。第 10 节、AC12 与 AC14 中这些项在补齐之前不视为已验证；路线图 6.4 保持 `doing`。
- 2026-11-16 T012 运行中发现并修正（`pnpm stack:fault`）：
  - 运行器调用后的残留核对在宿主负载下偶尔把刚删除的沙箱仍在退出的进程（`runsc` / gofer / Sentry）记为残留，运行器随即退出（失败即拒绝，但使插件检查与试跑间歇失败）。调用后核对改为最多约 1 秒内重查 5 次，仍在即残留（调用前核对不放宽；监督进程的调用后 `verify` 不变）。
  - 回收时运行容器已在自行重启（残留、崩溃）而监督进程暂时观察不到时，回收以分配行记录的实例为"要被替换的实例"，仍须观察到新实例且 `clean` 才解除租户固定；此前会把运行容器误判为监督不可达并移出池。
  - 端到端用例结束时关闭作者的试跑会话：非生产宿主按租户固定（R92），留下的试跑会话会在其有效期内阻止其他租户试跑（`stack:fault` 等待最多 8 分钟后报告）。
  - 运行容器不设 compose `healthcheck`，`stack:up` 也不再 `docker exec` 进运行容器：健康检查在容器内周期性启动的 `node` 进程会被运行器的残留核对（容器内只允许 init 与运行器）与监督进程的进程数基线（2）计为残留，使运行器间歇退出。`stack:up` 改为从 server 容器（在每个运行容器的网络上）以标准输入传入密钥查询 `/state`；冒烟 `runnerLimitsCheck` 仍进入运行容器核对，只在没有插件调用时运行。
  - 故障注入以进程崩溃代替 `docker kill`：`docker kill` 算手动停止，重启策略不再生效。F1 在运行容器内 SIGKILL 运行器（容器 init 的唯一子进程），F2 在非生产宿主内 SIGKILL 全部 DSH 进程（`kill -1` 不影响 PID 1 的 runtime-host）。
  - 回收等待监督观察到新实例的上限由 30 秒改为 90 秒：运行器崩溃后 Docker 的重启退避加上运行器启动自检（`runsc` 探针沙箱）在宿主负载下会超过 30 秒，超时即移出池（运维处置之前不再分配），过短会把正常重启误判为异常。
- 2026-11-17 按独立安全审查修订（有条件通过，无高危）：
  - **M1**：宿主前提检查不再只在 `NODE_ENV=production` 时生效：`PLUGIN_HOST_PRECONDITIONS=verified` 或 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 之外一律停用全部插件（未设 `NODE_ENV` 也一样）。
  - **M2**：运行器在 `/state.keyCheck` 报告 `strict` / `shape`；server 只在 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 时使用 `shape` 的运行容器，且有运行容器报告 `userns: remapped` 时不接受开发形态。profile `plugins-production` 的 p1 / p2 不再设 `RUNNER_KEY_CHECK=shape`（在 T001b 与 4.6 的交付方式确定前不能使用）。**交接 4.6**：`chart:check` 必须拒绝 `GULING_ALLOW_DEV_PLUGIN_HOST` 与 `RUNNER_KEY_CHECK=shape`。
  - **L1**：调用后的监督 `verify` 与持久异常标记在审计之前、`finally` 中执行，审计失败不能跳过它们。**L2**：server 与 data-plane 读取运行器、监督进程与 data-plane 的响应一律按流限长，不先读全再检查。**L3**：`plugin_runner_mark_anomalous` 对空实例返回 false，只标记 `ready` 且实例一致的分配。
  - **L4（已知约束）**：非生产宿主的租户固定与运行容器的隔离名单（quarantine）在 server 进程内存中，因此 server 只能单副本运行；server 重启即重新开始（启动时回收全部试跑分配，非生产宿主的固定未知即先回收）。**交接 4.6**：`chart:check` 要求 server 副本数为 1，直到这两项状态改为数据库持久化。
  - **L5**：每位作者同时最多占用一个试跑运行容器（在 `plugin_runner_claim` 的咨询锁内判定）。已知限制：一个试跑会话绑定多个草稿插件时，第二个起会得到 503 `plugin-runner-unavailable`；按租户的公平上限尚未实现。
  - **I1**：运行器自检探针另核对 `/dev` 与 `/opt/app/compile-cache` 不可写。**I3**：`putPluginDraft` 路由请求体上限 1.5 MiB（其他路由仍 1,000,000 字节），edge 同一路径 `client_max_body_size 1536k`。**I4**：删除插件先关闭试跑会话并回收其运行容器，回收未确认即 503，不强行删除分配。
- 2026-11-17 复验（T012 / T015）：上述修复逐项核对均已在代码中并有测试；补充单元测试 `apps/server/test/read-bounded.test.ts`、`apps/data-plane/test/supervisor-client.test.ts`（L2 按流限长）与 `apps/plugin-runner/test/selfcheck.test.ts`（I1 探针写检查）。E2 复验发现回收与运行器自行重启的竞态（第 11 节"E2 复验"）：回收请求未送达且实例未变时重发，已送达不重发（第 3a 节第 1 步、第 4 节"回收与换绑"第 2 步）；修复后 `stack:fault --runs 3` 三轮 36/36 一致，E2 达成。加载前等待新实例的上限措辞改为 90 秒（与上文"回收等待"一致）。
