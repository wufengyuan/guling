# 内核技术验证（阶段 1）

对真实 DSH（`@deepseek-ai/dsh@0.2.2-rc.1`，ACP 驱动）运行的实验脚本。每个脚本输出 `results/<名称>.json` 并以退出码表示是否通过；结论写入对应 ADR。本目录代码不进入产品。

| 实验 | 脚本 | 问题 | 结论 |
|---|---|---|---|
| V1 | `src/v1-token.ts` | 上下文令牌能否按会话穿过 DSH 到达 PEP，且模型看不到 | 通过：ACP 按会话 HTTP MCP 请求头（ADR-0010） |
| V2 | `src/v2-models.ts` | 双模型分工、子 agent 令牌继承 | 按会话选模型可行；进程内子 agent 不继承会话 MCP |
| V2b | `src/v2b-executor.ts` | 古灵托管的执行者会话 | 通过（ADR-0012） |
| V3 | `src/v4-baseline.ts`（第 4 部分） | DSH 本地审批链路 | macOS 上未触发审批即写出工作区 → 人在回路走工具总线（ADR-0013） |
| V4 | `src/v4-baseline.ts` | 安全基线、三级 AGENTS.md 隔离、重新开启无效 | 通过（ADR-0014） |
| V5 | `src/v5-concurrency.ts` | 单实例并发基线 | 40 并发全部成功，p95 960 ms，RSS ≈ 400 MB → 默认上限 28 |
| 4.3a | `openbao-4.3a/run.ts` | OpenBao 2.4.4 生产形态、Transit、AppRole 地址绑定、数据库引擎、SeaweedFS 4.53 mTLS / JWT、`pg` 函数式口令（规格 019 T001） | 65 项全部符合修订后的设计；结论写入规格 019 设计（`results/openbao-4.3a.json`） |
| 4.3b | `envelope-4.3b/run.ts` | Transit 数据密钥 / HMAC / rewrap / 元数据、策略路径优先级与候选策略矩阵、`min_decryption_version`、AppRole 期限、审计设备不记原值、限制性 RLS、已验证 CHECK 免扫描、残留与 `VACUUM FULL`、1000 万行上的 0020 耗时（规格 020 T001） | 24 项中 23 项符合；`secret_id_ttl` 到期后仍可登录约 45 秒（由周期清理执行，不在登录时检查）（`results/envelope-4.3b.json`） |
| V6 | `src/v6-resume.ts` | 进程重启后 `session/resume` 能否恢复会话（步骤 2.12） | 保留 `dsh-home` 原地重启后恢复成功、历史延续、工具收到新凭据；全新目录与未知会话 id 失败（ADR-0017）。只在 rc.1 实测，rc.2 由契约测试覆盖 |
| 6.2 T001 | `presets-6.2/*.ts` | 第四级 AGENTS.md（preset 层）的读入顺序、预算与截断、`resume`、本地模型冲突样本；`pr1` 误报与检出；试跑实例隔离；计量归属与执行者工作目录（规格 036 T001） | E1 不通过：内核引导语声明"更具体的优先"且 preset 层在最后，冲突样本中 preset 胜出 54.2%（合并渲染后 27.1%）；超预算时先丢弃租户级；`resume` 与运行中都会重读已改写的 AGENTS.md。E2 误报 0/40、检出 27/30。E3–E5 通过。结论写入规格 036 设计第 13.1 节与 ADR-0041（结果在 `.tmp/presets/`，不进仓库） |
| 6.4 T001 | `plugins-6.4/run.sh`（`runner.ts`、`supervisor.ts`、`drive.ts`、`sandbox/*`、`gen-seccomp.ts`、`compose.yml`） | 插件运行容器内调用 `runsc`（规格 034 形态 A）：最小能力、定制 seccomp、每沙箱 cgroup、无网络、每次调用一个沙箱的时延；compose secrets 的属主与权限；`/tmp`、`/dev/shm` 与 uid 65534 残留；`--permission` + `registerHooks`；外部监督进程形态 A（规格 038 T001 E1） | (a)(b)(d)(f) 成立，但需修订：最小能力为 4 项，seccomp 需增加 `pivot_root` 与按参数过滤的 `ptrace`，沙箱根须为专用目录；(c) 不成立（compose 文件 secret 的属主不可靠）；每次调用 p95 0.54–2.66 s（1 核，随宿主负载变化）。结论写入规格 038 设计第 11 节"T001 实测"（结果在 `.tmp/plugins-probe/`，不进仓库） |
| DSH 插件调研 | `dsh-plugins/run.ts`（`fixtures/probe-bundle`） | DSH 插件的格式、安装、启停、skill、运行位置与多用户安全含义（P1–P5，为"多用户 DSH"的需求与 ADR-0044–0047 准备） | Host 代码在 DSH 主进程内运行，能读模型凭据、列出 `DSH_HOME`、起 shell，安全 patch 挡不住插件插入的新行（P4）；`--patch` 绝对路径与 `dsh plugin add` 都能装入插件；skill 随会话 cwd 的项目根隔离。详见 `dsh-plugins/README.md`（结果在 `.tmp/dsh-plugins/`，不进仓库） |
| 实例成本 | `instance-cost/measure.ts` | 单个 DSH ACP 实例的启动时间与常驻内存（安全基线组合与完整 acp 组合各 3 次，为个人实例的容量规划，ADR-0044 / NFR-PERF-006） | 2026-11-17 本机 macOS、未经 gVisor、宿主负载约 8：启动到首个会话 0.79–2.10 s，首回合后常驻 220–280 MB；两种组合差别在噪声内（中间目录在 `.tmp/instance-cost/`，不进仓库） |
| 9.0 甲（PX 闸门） | `px-gates/run.sh`（`host/pxhost.ts`、`host/relay.ts`、`host/stamp.ts`、`sandbox/*`、`fixtures/*`、`e*.ts`、`compat.ts`、`compose.yml`、`Dockerfile`） | ADR-0044 / ADR-0045 的实验闸门 PX-E1–E8、E12–E15：容器内 gVisor 长驻 DSH、按实例中继与签名标注、红队用例、profile 准备与 `DSH_HOME` 外 profile、工作区链接、兼容样例 | E2、E8、E15 通过；E1、E4、E5、E13 通过，有修订（6 项能力且只给 `runsc`、沙箱根加 bubblewrap 与 pnpm、`--registry` / `--ignore-scripts`、权限请求按 `toolCallId` 关联、中继凭据头按上游固定、回合门控为按会话的允许清单）；E12 部分成立（profile 只能逐项只读；重建 `DSH_HOME` 与 HOME 并在所有层级隔离工作区项目配置仍必需）；E6、E7 不成立；E14 只测了用例 5；E3 约 6.6 空闲实例 / GiB。详见 `px-gates/README.md`（结果在 `.tmp/px-gates/`，不进仓库） |
| 9.0 乙（PX 闸门） | `px-gates-b/run.sh`（`host/main.ts`、`host/dsrelay.ts`、`sandbox/*`、`market.ts`、`gateway.ts`、`e9.ts`、`e10.ts`、`e11.ts`、`e11i.ts`、`mtls.ts`、`fixtures/*`、`compose.yml`、`Dockerfile`） | ADR-0046 / ADR-0047 的实验闸门 PX-E9–E11 与数据样例的 PX-E8，含合成数据的 DSH 数据插件样例（REQ-DP-009 AC7）、数据源登记与钉住、SSRF 与 DNS 重绑定、数据网关原型、归档入库与包源视图；补测甲部分未覆盖的中继 mTLS 与多副本随机数缓存 | E8、E10 通过（凭据只按原文拦截）；E9 不成立（stdio 行相对路径按 DSH 进程 cwd 解析，改为按 `guling-data.json` 启动）；E11 通过但需修订（包文件地址用注册表缺省形式；共享依赖版本不同时锁文件 ≠ 并集；依赖包敏感数据命中须逐包豁免；pnpm 12 批准构建形式）；共享 Valkey 随机数缓存挡住跨副本重放、本地缓存挡不住。详见 `px-gates-b/README.md`（结果在 `.tmp/px-gates-b/`，不进仓库） |
运行：`node experiments/src/v1-token.ts`（自动启动脚本化模型、桩 MCP 与 DSH，无需 API key）。

公共部件：`src/acp-harness.ts`（ACP 客户端）、`src/stub-mcp.ts`（记录身份头的桩 MCP）、`src/common.ts`（provider patch 与实验环境）。

## 观察到的安全事项

- DSH 默认的 `skill-filesystem` 会读取宿主用户目录 `~/.agents/skills`：空间实例必须以独立 `HOME` 启动并关闭文件系统技能（REQ-KER-005）。

- 详细的 DSH 配置事实笔记：`notes/dsh-0.2.2-rc.1-facts.md`（逐条附包内文件依据）。
