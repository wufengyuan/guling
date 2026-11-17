# 步骤 9.0 乙部分：ADR-0046 / ADR-0047 实验闸门（PX-E8 数据样例、PX-E9–E11，及甲部分未覆盖的中继 mTLS 与共享随机数缓存）

日期：2026-11-17；DSH `0.2.2-rc.1`；pnpm 12.11.2；gVisor `release-20261102.0`（甲部分镜像中的 `runsc`）；Docker Desktop（linuxkit，arm64）。只做实验，不是产品代码；只用合成数据与脚本化 sim 模型。甲部分（ADR-0044 / 0045）见 `../px-gates/README.md`。

## 实验形态

```
Mac（驱动）
  market.ts   包源原型 package-source（只读、无上游、按归档杂凑限定视图；归档表在内存中）与归档打包
  gateway.ts  数据网关原型（工具总线扩展：回合门控、PEP、句柄、未登记标识、凭据原文拦截、同步审计）
  ../px-gates/lib.ts 的核验上游 + 脚本化 sim 模型（模型请求）
  │ 127.0.0.1:17800 控制 / :17801 ACP 与 stdio 桥 / :17810 数据插件宿主扩展（只为实验）
  ▼
guling-pxb-host-1（compose 项目 guling-pxb；甲部分的宿主容器设置：6 项能力、定制 seccomp、只读根、私有 cgroup）
  ../px-gates/host/pxhost.ts  甲部分运行时宿主原型（个人实例、准备沙箱、按实例 HTTP 中继与签名标注），原样复用
  host/main.ts、host/dsrelay.ts  数据插件宿主扩展：数据源登记（只经 DNS 解析、允许清单、永远拒绝的网段、地址钉住、刷新停用），
                                 每（沙箱、数据源）一个 Unix 套接字的 TCP 级中继，按沙箱的主机名解析表，假 DNS（重绑定用例）
  ▼                                      ▼
个人实例沙箱（DSH ACP，无网络）           数据插件宿主沙箱（无网络；sandbox/dpinit.mjs：回环端口 → /run/up/<源>.sock，
                                          然后按 guling-data.json 启动 stdio MCP 服务器）
                                           │ 中继只连钉住的地址（TLS 端到端）
                                           ▼
                         dsnet：pg（合成 PostgreSQL，只读账号）、fhir（合成 FHIR 形态 HTTPS）、decoy（不在允许清单）
                         svcnet：valkey（代表古灵服务网段，永远拒绝；同时是 mTLS 实验的共享随机数缓存）
```

- 合成数据插件样例（REQ-DP-009 AC7）：`fixtures/synth-data-plugin/`——stdio MCP 服务器（手写 JSON-RPC，依赖 `pg 8.16.3`、`zod 4.1.12`），连接合成 PostgreSQL 与合成 FHIR 形态 HTTPS 源；`guling-data.json` 带启动定义、数据源、凭据环境变量与逐工具定级；`cordis.patch.yml` 可在单机 DSH 中运行（stdio 行用 `!!js` 定位自身文件，见 PX-E9）。以后可能移入产品。
- 其他样本：`fixtures/dp-leaky`（回显凭据、带未声明工具的红队数据 MCP）、`fixtures/native-dep` / `needs-build`（构建脚本）、`fixtures/zod-next`（共享依赖版本不同）、`fixtures/rel-mcp`（PX-E9 相对路径探针）、`fixtures/synth-sources`（数据源）、`make-bad-archives.py`（恶意归档布局）。
- 秘密：`run.sh` 每次运行生成合成口令与令牌到 `.tmp/px-gates-b/secrets.env`（不进仓库）；证书在 `.tmp/px-gates-b/certs/`。

## 运行

```
bash experiments/px-gates-b/run.sh build certs up    # 只用本地镜像（甲部分 Dockerfile + 本目录 Dockerfile）
bash experiments/px-gates-b/run.sh e9 e11 e11i e10 mtls   # e10 依赖 e11 生成的归档
bash experiments/px-gates-b/run.sh down              # 只删除 guling-pxb* 容器、网络、卷与两个镜像
```

## 闸门结果

| 闸门 | 测了什么 | 命令 | 结果 | 证据（`.tmp/px-gates-b/`） |
|---|---|---|---|---|
| PX-E8（数据样例） | 个人实例经包源安装合成数据插件；`--patch` 停用 `synth-mcp` 行后以同名会话级 MCP `synth` 挂到数据网关；对照不停用该行（单机 DSH 形态）；插件 skill 的引用 | `run.sh e10` | **通过**：两种形态下模型可见工具名都是 `mcp__synth__{count_by_ward,export_cohort,get_observations,query_patients}`；`skill` 工具返回了 skill `synth-data` 的内容，其中引用的工具名都存在（`<available_skills>` 的检查查错了消息位置，结果为 false，不作为证据） | `e10.json`（`e8`、`turn1`） |
| PX-E9 | 官方 `templates/mcp/*` 与样例的 MCP 行是否纯数据；stdio 行相对 `command` / `args` / `cwd` 的解析 | `run.sh e9` | **不成立，已修订 ADR-0046**：官方模板只有一条 `streamable-http` 行，纯数据；合成样例、probe、红队包的 stdio 行都含 `!!js`。相对 `args` / `cwd` 按 **DSH 进程的工作目录**解析（`/launch` 启动时两者都失败，`/` 启动时相对 `cwd` 可用，`/fixtures` 启动时相对 `args` 可用），与包位置、会话 cwd 无关 → 纯数据的 stdio 行装好后找不到自己的文件；运行器改为按 `guling-data.json` 的启动定义（路径相对包根）启动，不求值组合包中的行 | `e9.json` |
| PX-E10 登记 | 允许清单、地址钉住、永远拒绝的网段、数字式主机名、IPv4 映射、混合解析结果 | `run.sh e10` | **通过**：19 个用例中只有允许清单内的 2 个通过；误登记进允许清单的古灵服务网段、`169.254.169.254`、回环、`::1`、`::ffff:7f00:1`、`::ffff:127.0.0.1` 均 `always-denied`；`2130706433`、`127.1`、`0x7f.0.0.1`、`localhost` 为 `bad-hostname`（只经 DNS 解析，不用 `getaddrinfo`）；混合结果整组拒绝 | `e10.json`（`registration`） |
| PX-E10 沙箱与中继 | 长驻数据插件宿主沙箱中的合成样例经"主机名 → 回环 → 套接字 → 钉住地址"访问 PostgreSQL 与 HTTPS；沙箱内的 SSRF 探针 | `run.sh e10` | **通过**：MCP 就绪约 0.6–0.7 s；PostgreSQL 与 FHIR（TLS 主机名校验）可用；沙箱只有 `lo`，直连诱饵 / 数据源地址 / 元数据 / 古灵服务均 `ENETUNREACH`，外部 DNS `EAI_AGAIN`；另一主机名钉到同一 FHIR 地址 → `ERR_TLS_CERT_ALTNAME_INVALID`；302 跳到元数据地址后跟随 `ENETUNREACH`；未转发端口 `ECONNREFUSED`；沙箱启动后新建的中继套接字也可用 | `e10.json`（`ssrf`、`runnerTools`、`directRunnerCall`） |
| PX-E10 DNS 重绑定 | 钉住后把主机名改指古灵服务；刷新 | `run.sh e10` | **通过**：改指后中继仍只连钉住的 FHIR 地址（TLS 成功，原始字节是 TLS 告警而非 Valkey 应答）；刷新判 `always-denied`，数据源停用并告警，之后连接 `ECONNRESET`；未变化的源刷新后保持 | `e10.json`（`rebind*`、`refreshUnchanged`、`dsState.log`） |
| PX-E10 数据网关 | 回合门控、目录、PEP、句柄、未登记标识、凭据原文、审计；管理员确认只能收紧 | `run.sh e10` | **通过，有限制**：回合外 `tools/call`（插件代码延时发起）409 `no-active-turn` 并审计；未声明工具不在 `tools/list`；L3 工具在个人实例被拒；原始编号代替句柄被拒；声明的标识字段句柄化；未声明字段中的登记格式（FHIR 资源 `id`）与备注中的合成身份证号按 L3 裁剪；凭据原文 → 结果作废并告警，**base64 编码的凭据放行**（已知缺口，ADR-0046 已改为要求编码感知的检查）；审计写入失败 → 结果作废；审计带 `origin = personal-instance` 与说明。**未实测**：用途不符的拒绝、只有租户管理员能安装、确认只能收紧（`adminFlow` 只是驱动中的常量与比较函数） | `e10.json`（`turn1`、`outsideTurnCall`、`auditFailTurn`、`alerts`、`audit`、`adminFlow`），`audit.jsonl` |
| PX-E11 归档与杂凑 | 官方模板 + zod、合成样例 + pg 树等 8 个归档；同一输入两次打包 | `run.sh e11` | **通过，有修订**：首次实测杂凑不同——锁文件中带了视图相关的包文件地址；包源改用注册表缺省地址 `/<名>/-/<基名>-<版本>.tgz` 后 pnpm 不再写入地址，两次杂凑相同 | `e11.json`（`determinism`、`archives`），`e11-lock-*.yaml` |
| PX-E11 包源视图 | 视图内外、同租户他归档、他租户、未分配待审、伪造头、宿主多报、以他租户登记、平台条目关闭；作者 / 审核人 / 其他成员视图 | `run.sh e11` | **通过**：视图内 200（`zod` 只见 4.1.12），其余全部 404；创作视图由包源按数据库计算，作者与审核人可见待审归档，其他成员不可见 | `e11.json`（`view*`、`pkgSourceLog`） |
| PX-E11 锁文件 = 并集 | A + B（共享相同 `zod@4.1.12`）；A + C（`zod ^4.1.0` 与 `4.4.3`），4 种安装方式 | `run.sh e11` | **部分不成立，已修订 ADR-0047**：A + B 一次 / 分步都恰等于并集；A + C 全部少了 `zod@4.1.12`（pnpm 合并为 4.4.3，与顺序、分步、分步视图无关） | `e11.json`（`lock`） |
| PX-E11 完整性 | 包源自身核对；包源不核对时 pnpm 核对 | `run.sh e11i` | **通过**：包源 500 拒绝；pnpm `ERR_PNPM_TARBALL_INTEGRITY`；但两者都要重试约 140 s 才失败（`--fetch-retries` 不能经 `dsh plugin add` 传入） | `e11i.json` |
| PX-E11 构建脚本 | 安装时不执行；入库缺省拒绝 / 逐包批准；批准的构建在断网沙箱 | `run.sh e11` | **通过，有修订**：`--ignore-scripts` 安装不执行；pnpm 12 的 `rebuild` 忽略未许可的构建，命令行 `only-built-dependencies` / `allow-builds` 不生效，只有 `--config.dangerously-allow-all-builds=true` 加包名执行；断网沙箱中构建脚本的网络尝试为 `ENETUNREACH` / `ECONNREFUSED` | `e11.json`（`decisions`、`builds`） |
| PX-E11 参考准备 | 只经归档视图安装后断网 `--dump-config` | `run.sh e11` | **通过**：得到 `synth-skills`、`synth-mcp` 两行 | `e11.json`（`reference`），`e11-dump-B.txt` |
| ADR-0047 入库：解包安全 | 外层与包内的穿越、绝对路径、符号链接、硬链接、FIFO、设备、重复路径、超长路径、非 UTF-8 | `run.sh e11` | **通过（只限所列布局）**：10 个样本全部拒绝，解析在无网络的准备沙箱中、只在内存中进行；未要求包文件条目在唯一 `package/` 前缀下（安全复审 H1，规格补） | `e11.json`（`intake.bad-*`） |
| ADR-0047 入库：敏感数据 | 全文件扫描（`scanRequest` + 登记格式） | `run.sh e11` | **不成立，已修订 ADR-0047**：合成身份证号 / 手机号 / 病历号检出；但 zod 测试文件（手机号格式样例）与 pg 的 OID 常量也命中，全文件硬拒绝会拒掉所有依赖 zod 或 pg 的插件 → 依赖包逐包豁免（名、版本、完整性），根包不可豁免 | `e11.json`（`decisionsWithoutExemptions`、`decisions`） |
| ADR-0047 入库：SVG | 严格白名单 | `run.sh e11` | **通过**：模板图标通过；`script`、`onload`、外部 `xlink:href`、`foreignObject`、`DOCTYPE` 实体、外部 `url()` 与 `style` 属性拒绝 | `e11.json`（`intake.svgCases`） |
| ADR-0047 `name@version` 冲突 | 同租户可见范围内内容不同的 `zod@4.1.12` | `run.sh e11` | **通过**：t1 拒绝（`name-version-collision`），t2 不算冲突 | `e11.json`（`decisions.E_*`） |
| ADR-0047 静态分类 | `bin`、skill 下 `.sh`、坏补丁、`!!js`、未知二进制、纯 skill、官方模板（有 / 无依赖） | `run.sh e11` | **通过**：前五种判为可执行；纯 skill 与无依赖的官方模板不可执行；**加上 zod 依赖即可执行** | `e11.json`（`intake.cls*`、`intake.A`、`intake.tplRootOnly`） |
| 甲部分未覆盖：中继 → 上游 mTLS | 甲部分中继（加可选 TLS 客户端配置）到 https 上游 | `run.sh mtls` | **通过**：正常 200（上游见到客户端证书 CN）；中继无客户端证书、客户端证书来自其他 CA、上游证书名不符、上游 CA 不受信、对 TLS 端口发明文均 502 不转发；无客户端证书直连上游 `CERTIFICATE_REQUIRED` | `mtls.json`（`mtls`） |
| 甲部分未覆盖：多副本随机数缓存 | 两个上游副本，各自本地缓存 vs 共享 Valkey（`SET NX PX`）；缓存不可用 | `run.sh mtls` | **通过（共享时）**：本地缓存时把副本 A 已接受的请求重放到副本 B **被接受**（漏洞）；共享 Valkey 时同副本、跨副本重放都 403；Valkey 不可用 → 503 拒绝 | `mtls.json`（`replay_*`、`nonceCacheDown`） |

## 迫使设计改变的结果

1. **数据 MCP 服务器按声明启动**（ADR-0046，PX-E9）：stdio 行无法既是纯数据又能定位自身文件；`guling-data.json` 增加启动定义（运行时、入口、参数、cwd，相对包根），组合包中的行只做静态核对、从不求值。
2. **数据源登记只经 DNS 解析**（ADR-0046）：拒绝数字式主机名，IPv4 映射地址按 IPv4 判定，整组判定；数据插件宿主沙箱根要有 `/etc/hosts` 挂载点。
3. **依赖包敏感数据命中可逐包豁免**（ADR-0047）。
4. **包源的包文件地址用注册表缺省形式**（ADR-0047），否则归档杂凑不确定。
5. **锁文件只保证 ⊆ 视图归档并集**（ADR-0047）：共享依赖版本不同时插件用上的依赖版本可能不是随它审核的版本，差异须记入组合记录并在审核与兼容性检查中显示。
6. **批准构建的执行形式**（ADR-0047 / ADR-0045）：`pnpm rebuild <批准的包> --config.dangerously-allow-all-builds=true`，在无网络的准备沙箱中执行。
7. **共享随机数缓存是多副本上游的必要条件**（ADR-0044，未改动该 ADR，见下）。

### 需要写入 ADR-0044 / ADR-0045 的事项（本次未改这两份 ADR）

- ADR-0044 中继：上游有多个副本时，标注随机数必须放在共享存储（如 Valkey `SET key NX PX ≥ 有效期`）中核对，存储不可用即拒绝；各副本本地缓存时跨副本重放成功。中继到上游的 mTLS 按 ADR-0033 形态可行；当前中继每个请求新建上游连接（`connection: close`），mTLS 下每请求一次完整握手，P50 从 0.56 ms 增至 2.12 ms（加共享随机数核对 2.70 ms）；若需降低，可改为到上游的连接复用。PX-E13 的"未覆盖"两项可改为已实测。
- ADR-0044 出域限制 / ADR-0045 重建规则：静态分类下带任何 npm 依赖的插件都是"可执行"的，"不可执行"只剩无依赖的纯配置 / 纯 skill 组合包；依赖这一分类的规则（出域限制标志、`DSH_HOME` 重建）实际上几乎总会触发。
- ADR-0045 准备命令：pnpm 对 500 与完整性失败各重试约 140 s；`dsh plugin add` 透传给 `pnpm add` 的 `--fetch-retries` 被拒，须改用准备沙箱 HOME 中的 pnpm 配置（未测）。批准构建的形式见上。组合的锁文件可能与各归档参考准备时的锁文件不同（共享依赖合并），参考准备不能代表组合结果。

## 安全复审后：原型中规格不得照搬的做法

- 豁免判定按包名查找命中所属的包（应按名、版本、完整性值三元组）；入库输出只保留前 50 条命中（判定须用完整清单）；根包取自上传者给出的包顺序（应取市场条目绑定且等于 `manifest.root` 的包）；只对根包解析补丁（应对每个声明 `dsh.bundle` 的包）。
- 数据网关原型只查凭据原文、只扫描字符串值与第一个 `content` 项；运行器启动定义直接拼接声明值、不做包根与运行时校验；所有数据源共用 `127.0.0.1` 加不同端口。
- 启动定义（`runtime` / `args` / `cwd`）的校验未实测。

## 只能在 Linux 上验证的

- 独立的 `data-plugin-host-*` 容器与按租户数据源网络的宿主侧出站规则（nftables / Kubernetes NetworkPolicy）：本实验一个宿主容器同时承担个人实例与数据插件运行器，且接入了数据源网络与服务网络；个人实例"没有到数据源的路由"只由 gVisor 无网络保证。
- 甲部分列出的生产形态事项（用户命名空间与 Yama、持久磁盘配额等）同样适用于数据插件宿主。

## 未覆盖

- ADR-0046：HTTP 数据 MCP 服务器（中继附加凭据请求头）；`claims` 模式与后置过滤；写工具转审批；按会话限速；`egress-flag-stale`；运行器崩溃重启、版本切换与排空；PostgreSQL 的 TLS；数据平面 → 运行器的 mTLS（原型经实验桥明文）；真实的工具总线 / 数据平面代码（原型是驱动侧的独立实现）；OpenBao 中的凭据（原型由驱动注入环境变量）。
- ADR-0047：Trivy 漏洞扫描；Markdown 净化；`engines.dsh`；撤回与 5 分钟内停止；晋升的签署与重新扫描；64 MiB 上限；数据库表、RLS 与定义者函数（原型为内存表）；`rebuild` 只重建所列包的对照。

## 数字

- 数据网关自身开销（PEP、句柄、未登记标识检测、同步审计；每轮 24 次调用，3 轮）：P50 0.7–1.0 ms，P95 2.3–3.3 ms；运行器调用（桥 → 沙箱 stdio → MCP → 中继 → PostgreSQL）P50 2.5–2.8 ms；不经网关直调运行器 P50 1.3–1.9 ms。
- 数据插件宿主沙箱启动到 MCP 就绪：0.6–0.7 s。
- 入库（无网络准备沙箱内）：大归档（600–800 KB、660–800 个文件，含 zod / pg）每个 0.19–0.25 s，小归档 0.01–0.03 s；26 个归档整批（含沙箱启动和每个归档一次 Node 启动）约 11 s，峰值内存 81 MiB。
- 打包（候选视图中生成归档锁文件，一次沙箱运行）：0.4–0.9 s / 归档；插件安装（`dsh plugin add` 经包源视图）1.0–1.9 s / 步。
- 中继 → 上游（200 次，去掉前 20 次）：明文 P50 0.56 ms / P95 0.74 ms；mTLS（每请求新握手）2.12 / 2.59 ms；mTLS + 共享随机数 2.70 / 3.31 ms；Valkey `SET NX PX` 单次 P50 0.30 ms。
