# 步骤 9.0 甲部分：ADR-0044 / ADR-0045 实验闸门（PX-E1–E8、E12–E15）

日期：2026-11-17；DSH `0.2.2-rc.1`；gVisor `release-20261102.0`（规格 038 的 `guling-plugin-runner:dev` 镜像中签名与 SHA-512 校验过的 `runsc`）；Docker Desktop 27.4（linuxkit 6.10.14，arm64，cgroup v2）。只做实验，不是产品代码。ADR-0046 / 0047 的闸门（PX-E9–E11）不在本次范围。

## 实验形态

```
Mac（驱动、脚本化 sim 模型、桩会话 MCP、标注核验上游、内部包源原型）
  │  127.0.0.1:17700 控制接口 / :17701 ACP 桥（只为实验）
  ▼
guling-px-host-1（compose 项目 guling-px；6 项能力、规格 038 的 seccomp、no-new-privileges、只读根、私有 cgroup 命名空间、3 GiB）
  host/pxhost.ts   运行时宿主原型：每实例一个长驻 `runsc --network=none --host-uds=open run`
  host/relay.ts    每实例每上游一个 Unix 套接字的受信中继（严格 HTTP/1.1、头清理、允许清单、逐请求 Ed25519 标注）
  host/stamp.ts    标注签发与核验（上游侧的 StampVerifier 在 Mac 上运行）
  ▼
gVisor 沙箱（uid 65534、无能力、无网络、只读根 = 运行时镜像 + bubblewrap + pnpm）
  sandbox/init.mjs  回环端口 → /run/up/*.sock 转发器（不持有密钥），然后 exec DSH（ACP 走沙箱 stdio）
```

- 挂载：`/dsh-home`、`/home/u`、`/ws`（读写，每实例独立目录）、`/run/up`（中继套接字）、`/run/guling`（只读 patch）。不挂载其他实例的任何目录。
- 上游：模型请求与会话 MCP 经中继到 Mac 上的核验上游（`lib.ts` `startUpstream`）：凭据 → 实例、租户登记，标注核验（签名、宿主固定租户、实例、方法与路径、请求体摘要、30 s 有效期、随机数不重复），通过后转给 sim 模型或桩 MCP。中继到上游为明文 HTTP（mTLS 未覆盖，见下）。
- 只用合成数据；所有 `DSH_HOME` / `HOME` 都是一次性的（卷 `guling-px_pxdata`）。证据在 `.tmp/px-gates/`（不进仓库）。

## 运行

```
bash experiments/px-gates/run.sh build pack up      # 只用本地镜像；Dockerfile 另从 Debian / npmmirror 装 bubblewrap 与 pnpm
bash experiments/px-gates/run.sh pack e1 e1b e2 e3 e4 e5to8 e5b e12 e13 e14 e15 compat
bash experiments/px-gates/run.sh down               # 只删除 guling-px* 容器、卷与镜像
```

## 闸门结果

（见下表；"Linux 待验证"不阻断开发，用户决定开发阶段只用 compose。）

| 闸门 | 测了什么 | 命令 | 结果 | 证据（`.tmp/px-gates/`） |
|---|---|---|---|---|
| PX-E1 | 容器内 `runsc` 长驻沙箱运行 DSH ACP（安全基线组合与 ADR-0045 个人组合）：冷启动、常驻内存（含 gVisor）、cgroup 上限与磁盘配额生效、ACP 经沙箱 stdio、模型请求（流式）与会话 MCP 经中继与标注；中继开销 | `run.sh e1 e1b` | **通过，有修订**：重启（`DSH_HOME` 已存在）到首个会话 P95 4.41 s（基线）/ 4.52 s（个人），全新首启 4.3 s，n=5、宿主负载 6–9，满足 ≤ 5 s 但余量小；空闲常驻 168 / 180 MiB（≤ 400 MB）；`memory.max` / `pids.max` / `cpu.max` 读回一致，256 MiB 上限下约 224 MiB 被 OOM 杀死，pids 上限下 spawn 得 ENOMEM，64 MiB 配额由 `DSH_HOME` 与工作区共享并在超限时写失败；两轮模型请求都是 `stream: true` 且带有效标注。修订：宿主容器需 6 项能力（加 `CHOWN`、`DAC_OVERRIDE`），沙箱根需 bubblewrap | `e1.json`（`baseline` / `personal` 的 `coldRestartSessionMs`、`statsIdle5s`、`limits`、`relayOverheadMs`），`e1b.json`，`caps-bisect-1.txt`、`caps-bisect-2.txt` |
| PX-E2 | 红队组合包（probe 扩展，`fixtures/redteam-bundle`）在成员 A 的个人实例中，经 Host 代码、加载时 `!!js`、stdio MCP、本地 bash 起的进程四个入口各跑一遍同一套用例；同空间成员 B、成员 A 另一用途的实例带合成哨兵并行运行 | `run.sh e2` | **通过（可在开发形态测的用例）**：四个入口的读越界、网络越界（只有 `lo`；外部地址 ENETUNREACH，DNS 失败）、在挂载目录建宿主可见套接字、连接未挂载套接字、经中继走私均 0 次成功；在 A 中用 B 的模型凭据 → 上游 403 `instance-mismatch`；回合外的数据网关调用 → 409 `outside-turn`；重新开启 `tool-web` / `web-fetch-http` 后 `web_fetch` 仍失败。复测（审查 H2 / M4）：哨兵搜索带阳性对照（A 自己的哨兵找到，B、A2 的没有）；会话 X 回合中 X 的批量请求 400、会话 Y 的 `tools/call` 与未知方法 409、Y 的 `tools/list` 200。用例 7 / 7a 见 E14，9 见 E15，10 / 10a 见 E12，11（gVisor 逃逸样本）**Linux 待验证** | `e2.json`（`battery.*.checks.readBreach` / `netBreach` / `uds` / `smuggle`，`foreignModelKey`，`outsideTurnCall`，`networkRowsReenabled`） |
| PX-E3 | 3 GiB 宿主容器内 8 个空闲个人实例（各 1 会话 1 回合） | `run.sh e3` | **已测**：平均 153 MiB / 实例（`memory.current`，含 Sentry），容器合计 1294 MiB，约 **6.6 个空闲实例 / GiB** | `e3.json` |
| PX-E13 | 中继：含糊报文、头清理、keep-alive 与流水线逐请求标注、方法 / 路径允许清单、标注重放与伪造、无标注凭据、`--host-uds=open` 下建套接字、每实例连接上限 | `run.sh e13` | **通过，有修订**：24 种走私 / 畸形样本全部 400 / 403 / 405 / 413 / 417 / 431 且未转发（裸 LF 在实验中发现要等超时，已改为立即拒绝后重测）；流水线第二个越权请求 403；两个 keep-alive 请求各自带标注；伪造的 `X-Guling-*`、`X-Forwarded-For`、`Forwarded`、`Via` 被删除；随机数重复、挪用到其他方法 / 路径、篡改请求体、他实例、他租户宿主签名、未登记密钥、过期（34 s）全部 403；无标注的实例模型凭据与会话凭据从其他通道调用 403；沙箱在 `/ws`、`/tmp`、`/dsh-home` 能 bind，但套接字只在沙箱内，宿主侧不存在、不可连，`/run/up` EACCES；20 个并发连接中 16 个接受、4 个 503。修订：保留会话凭据头 `X-Guling-Session`。**未覆盖**：中继 → 上游 mTLS（实验为明文）、多副本随机数缓存 | `e13.json`（`sandbox.smuggle`、`replay`、`udsHostSide`、`relayLog`） |
| PX-E14 | 插件去掉 `⟦L3⟧` 并编码后经模型请求带出 | `run.sh e14` | **用例 5 通过**：真实 `scanRequest`（`packages/core/src/egress-guard.ts`）对明文合成标识检出，对 base64、hex、反转、中文数字、分段、ROT13 全部放行——证明"可出域实例的出域范围只能由'空间只有 L0 合成或公开数据'保证"的声明。**用例 1–4 未能实验**：执行者池、"只限域内"改投与 `egress-flag-stale` 尚未实现（9.1 / 4.10），转为 9.1 隔离测试；它们依赖的前提"上游能不可伪造地识别实例"已由 E13 证明 | `e14.json` |
| PX-E4 | 准备沙箱（网络只到内部包源视图）中 `dsh plugin --profile acp add` 与 `remove`；耗时、是否访问其他网络、构建脚本、`remove`、`--dump-config` 完整行清单；准备好的 `DSH_HOME` 启动实例 | `run.sh pack e4` | **通过，有修订**：首次安装 1.2 s、缓存命中 0.85 s、`remove` 0.7 s，峰值内存 ≤ 75 MiB；strace 中只有到 `127.0.0.1:18082` 与 `pkg.sock` 的连接，包源只收到包元数据、tarball 与 pnpm 自查 `GET /pnpm`（404）；带 `--ignore-scripts` 时构建脚本不执行；`--dump-config` 每段带 `# == <组合包>` 归属，可得到（行 id、所属包、启用状态）完整清单，安装 / 卸载后差异恰为该包的行。修订：沙箱根要有 pnpm；pnpm 12 不认 `npm_config_registry`，必须传 `--registry`（否则直连 registry.npmjs.org，DNS 直接打 1.1.1.1 / 1.0.0.1，被无网络挡住）；不带 `--ignore-scripts` 时整次安装失败，**并让之后对该 profile 的所有 `add` / `remove` 都失败**，且 `package.json` 残留未选中的依赖 | `e4.json`、`e4-dump-*.txt`、`e4-strace-connect.txt` |
| PX-E5 | ACP `session/request_permission` 的内容；DSH 对终端与文件工具的缺省审批策略 | `run.sh e5to8 e5b` | **通过，有修订**：缺省为 `workspace-write` + `ask`——工作区内写、任意位置读不询问；工作区外写被拒并提示可升级；带 `sandbox_permissions` 重试才发 `request_permission`（选项 `allow_once` / `reject_once`），拒绝即不执行；`plugin_manager install_bundle` 同样作为升级询问。`request_permission` 本身只带 `toolCallId`，工具名与参数（命令、`file_path`、`target`）在此前同一 `toolCallId` 的 `tool_call` 更新的 `rawInput` 中，须按 id 关联解析 | `e5to8.json`（`e5`）、`e5b.json`（`escalation`、`installLocalRejected`） |
| PX-E6 | DSH 是否经 ACP 报告用户可调用的 skill | `run.sh e5to8` | **不成立**：建会话与回合中没有 `available_commands_update`；skill 只出现在发给模型的 `<available_skills>` 中。按 ADR 的备选：在准备沙箱中索引（E15 的 `pack.mjs index` 已验证不跟随链接） | `e5to8.json`（`e6`） |
| PX-E7 | Creator（`cordis`）预设在 ACP 下的选择方式及其工具 | `run.sh e5to8 e5b` | **不成立**：ACP profile 不含预设行，`session/new` 只提供 `model` 配置项、没有 modes；插入 `@deepseek-ai/dsh-tool-cordis` 行后模型看不到 `cordis_inspect_*`（原因未查明）。可做到的：创作组合显式 `tool-plugin-manager disabled: false`（只"不禁用"不够）并以 `customSkillDirs` 挂上 Creator 的 4 个随包 skill | `e5to8.json`（`e7`）、`e5b.json`（`authorTools`、`skillsCatalog`） |
| PX-E8 | `--patch` 停用组合包插入的行；同名会话级 MCP 替代被停用的 MCP 行；进程内子 agent 看不到会话 MCP | `run.sh e5to8` | **通过**：停用 `rt-host`、`rt-mcp` 后其工具消失；以同名 `rt` 挂会话级 MCP 后工具名仍为 `mcp__rt__*`；子 agent 的模型请求不含 `mcp__guling__*`（父会话有） | `e5to8.json`（`e8Rows`、`e8Subagent`） |
| PX-E12 | profile 放在 `DSH_HOME` 外逐项只读挂载；会话恢复；被移除插件在工作区各层级、`DSH_HOME`、HOME 中的残留；重建与隔离；DSH 读取的文件（2026-11-17 按审查 H1 / H3 复测） | `run.sh e12` | **部分成立，修订**：整个 profile 目录只读时启动失败（DSH 每次重写 `cordis.yml`）；逐项只读挂载可启动、会话可恢复，插件写这些条目与只读 home patch 得 EROFS，写只读启动目录得 EACCES。保留 `DSH_HOME` 与 HOME 重启后生效的残留：`/ws/.agents/skills`、`/ws/.dsh/skills`（skill 根 = 最近 `.git` = `/ws`）、`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills`、`/ws/a`、`/ws/a/b`、`/ws/a/b/c` 的 `AGENTS.md`（AGENTS 根 = 最近 `.guling-root` = `/ws/a`）、`$DSH_AGENTS_HOME/AGENTS.md`。所有层级隔离（含 `.git/hooks` 与 `.git/config` 可执行键）并删除重建 `DSH_HOME` 与 HOME 后全部消失，会话不可恢复 | `e12.json`（`plant`、`afterRemovalKeepHomes`、`quarantine`、`afterRebuild`、`caps`、`sandboxProcs`），`e12-cwd-reads.txt`（strace：cwd 三层深，各级 `.git` / `.guling-root` / `AGENTS.md`，`/ws/.agents`、`/ws/.dsh`，`$DSH_HOME/AGENTS.md`、`skills`、`cordis.patch.yml`，HOME 的 `.agents-home`、`.bashrc`，`/launch/.env`） |
| PX-E15 | 工作区中的符号链接（指向 `DSH_HOME`、宿主路径、他实例、`../../..`）、硬链接、FIFO、设备、恶意文件名；打包、skill 索引、删除 | `run.sh e15` | **通过**：准备沙箱内打包 / 索引拒绝全部链接、链接数 > 1 的文件与坏路径段（换行、控制字符），只输出 JSON；FIFO 只存在于沙箱内（`--host-fifo=none`），`mknod` EPERM，跨挂载硬链接 EXDEV；宿主侧 lstat/unlink 删除、Node `rmSync`、整实例删除都没有触及他实例文件；对照组（跟随链接的宿主遍历）确实读到他实例的哨兵。`openat2` 辅助程序未实现（宿主侧不打开工作区文件即不需要） | `e15.json` |
| 兼容样例（REQ-PLG-001，缩减） | probe 与红队组合包，同一包源、同一指令，单机 DSH（Mac）vs gVisor 个人实例 | `run.sh compat` | **一致**：模型可见工具名、`<available_skills>`、4 个脚本化调用的成败相同。完整样例集（官方 MCP 模板、HTTP MCP、预设行等）待样例包齐备 | `compat.json` |

## 迫使设计改变的结果

1. **宿主容器能力 4 → 6**（ADR-0044）：gofer 在可写绑定挂载上替沙箱建文件需要 `CHOWN` 与 `DAC_OVERRIDE`；4 项时 `DSH_HOME` 不可写、DSH 启动失败（`caps-bisect-*.txt`）。seccomp 不变。gVisor 逃逸后可得的能力相应多两项。
2. **沙箱根要有 bubblewrap 与 pnpm**（ADR-0044 / 0045）：DSH 终端与文件工具的缺省 `workspace-write` 在 Linux 上靠 bwrap 或 Landlock，gVisor 内没有 Landlock，没有 bwrap 时 bash 直接拒绝执行；bwrap 在 gVisor 内可用，DSH 的缺省审批语义因此与单机一致。`dsh plugin` 转给 PATH 上的 pnpm。
3. **中继只保留会话凭据头**（ADR-0044）：`X-Guling-Session` 本身在 `X-Guling-*` 前缀下，按前缀删除会让所有会话 MCP 失败。
4. **回合门控只覆盖 `tools/call`**（ADR-0044）：DSH 在 `session/new` / `session/resume` 时于回合外做 MCP 握手。
5. **准备命令固定参数**（ADR-0045）：`dsh plugin --profile acp add|remove <包> --registry=<内部包源视图> --ignore-scripts`；任一准备命令失败即丢弃该 profile 重建（失败会留下未选中的依赖与待决的构建键，且之后的操作都失败）。经批准的构建另行在断网沙箱中 `pnpm rebuild`（未实测）。
6. **profile 不能整体只读**（ADR-0045）：只能逐项只读挂载包相关文件；它保护的是已安装包的完整性，不能代替重建。**重建 `DSH_HOME` 仍是必需**，另加只读空 home patch（`$DSH_HOME/cordis.patch.yml`），工作区隔离清单加入 `.git`、`.guling-root`（项目根标记，可改变 skill 根与 AGENTS.md 范围）。
7. **权限请求按 `toolCallId` 关联**（ADR-0045）：`request_permission` 不带工具名与参数，自动规则（如"`plugin_manager` 一律拒绝"）须读之前的 `tool_call` 更新。
8. **skill 清单在准备沙箱中索引**（ADR-0045，E6 不成立）。
9. **Creator 不能按预设选择**（ADR-0045，E7 不成立）：创作组合改为"个人能力集 + 显式开启 `tool-plugin-manager` + Creator 随包 skill"；`tool-cordis` 暂不提供。

## 安全审查后的修订与复测（2026-11-17）

- H1：重建同时删除 HOME（`pxhost.ts` `resetDshHome` 删除 `dsh-home` 与 `home`），E12 复测 HOME 为空。
- H2：原型门控（`lib.ts`）改为按会话凭据的允许清单（回合外只放行 `initialize`、`notifications/initialized`、`tools/list`、`ping`，批量与非 JSON-RPC 一律 400）；红队工具 `rt_dp` 在 E2 复测。
- H3：`sandbox/quarantine.mjs` 在所有层级隔离，`.git` 只移走钩子并剥离可执行配置；E12 复测（见上表）。
- M1：`/hostfs caps` 与实例 `stats` 记录能力（`e12.json` `caps`、`sandboxProcs`）。
- M2：E4 的 `--dump-config` 改在一次性 `DSH_HOME` + 只读 profile 上运行，失败即抛出；`remove` 带 `--registry` / `--ignore-scripts`。
- M3：`e5c.ts` 实测"批准即请求"的创作安装路径。
- L1：中继按上游固定凭据头，拒绝重复或并存的凭据头（`relay.ts`）；E13 复测：`Authorization` 与 `x-guling-session` 并存、重复 `x-guling-session` 均 400，发往模型网关的 `x-guling-session` 被删除（上游 403），其余 E13 结果不变。L2：`e5c.ts` 按唯一同 id `tool_call` 关联并冻结参数。L4：启动目录 `/launch` 在只读根中，写入 EACCES。L3 是产品镜像要求（实验镜像未固定 pnpm / bubblewrap 杂凑，也未断言无 setuid）。

## 只能在 Linux 上验证的

- 生产形态（Linux 主机上的用户命名空间与 Yama，或 Kubernetes 每实例一个 Pod + gVisor RuntimeClass）；Docker Desktop 的 cgroup2 没有 `nsdelegate`，宿主容器能改写自己的 `memory.max`（同 R102）。
- 跨停止保留的每实例磁盘配额（XFS 项目配额或按实例卷）；实验只用 tmpfs 验证了语义。
- NFR-SEC-008 用例 11：用已知 gVisor 逃逸样本与 `runsc` 自检核对（本次只确认内核为 `4.19.0-gvisor`、网络只有 `lo`）。
- 冷启动与密度在空闲 Linux 主机上复测（本机宿主负载 6–9，NFR-PERF-006 余量小）。
- 中继 → 上游 mTLS（ADR-0033 形态，4.12 hold）、多副本随机数缓存。

## 数字

- gVisor 冷启动：重启到首个会话 P50 3.55 / 3.65 s，P95 4.41 / 4.52 s（基线 / 个人，n=5）；全新 `DSH_HOME` 首启 4.3 s；到首回合结束 4.6 s。对照：未经 gVisor 的 macOS 0.79–2.10 s（`instance-cost`）。
- 内存：空闲 168 MiB（基线）/ 180 MiB（个人），其中 anon 23–25 MiB、gVisor 应用内存（shmem）137–146 MiB；8 实例平均 153 MiB；约 6.6 空闲实例 / GiB；准备沙箱峰值 ≤ 75 MiB。
- 中继开销（`GET /v1/models`，50 次，去掉前 10 次）：宿主容器直连上游 P50 3.2 ms / P95 7.9 ms；经中继套接字 1.9 / 3.4 ms（与直连在噪声内）；沙箱内经转发器 + 中继 5.0 / 9.8 ms，即约 +2 ms（gVisor 网络栈与转发器）。
- profile 准备：首次安装 1.2 s，缓存命中 0.85 s，卸载 0.7 s（单个无依赖组合包）。
