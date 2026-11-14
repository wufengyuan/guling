# 运维文档

| 文档 | 内容 |
|---|---|
| 本地部署 | 见下文 |
| [DSH 升级手册](dsh-upgrade.md) | 发现、检查、处理、证明零改动、镜像、灰度回滚 |
| [升级检查报告](kernel-check/) | `pnpm kernel:check` 生成 |
| Kubernetes 部署 | 步骤 4.6 |
| 备份恢复与灾备 | 步骤 8.3 |
| 应急预案 | 步骤 8.5 |

## 本地部署（docker compose）

```bash
pnpm install
pnpm stack:up      # 首次运行生成 deploy/compose/.env（随机密钥，0600，不提交），构建镜像并启动
pnpm stack:smoke   # 冒烟：基础设施、运行时、经 edge 登录
```

- 入口：<http://127.0.0.1:18080>（edge）。演示租户代码 `demo-hospital`，管理员 `admin`，密码见 `deploy/compose/.env` 中的 `DEMO_ADMIN_PASSWORD`。
- 一次性服务 `migrate` 以数据库所有者身份执行迁移并初始化演示租户；`server` 只持有应用角色密码。
- 本地开发模式：基础设施在 compose 中运行，应用在宿主机运行：`pnpm stack:up postgres valkey seaweedfs openbao dev-ports`，然后 `pnpm db:migrate`、`node apps/server/src/main.ts`（`COOKIE_SECURE=false`）。
- 网络（规格 015）：app 网络为 internal，容器没有外网；宿主的开发端口（`PG_PORT`、`VALKEY_PORT`、`S3_PORT`、`BAO_PORT`，只绑定 127.0.0.1）由 `dev-ports` 容器转发到固定地址的基础设施。dev-ports 只用于本地，不进入生产。
- 冒烟的外网探测：在每个容器的网络命名空间内解析外部域名并连接 `SMOKE_PROBE_TARGETS`（逗号分隔的 `IP:端口`，默认 `223.5.5.5:53,1.1.1.1:443,114.114.114.114:53`）；模型网关是对照，宿主无外网时该项标为"跳过"（`–`），既不算通过也不算失败，退出码只看失败项。日志扫描在全部检查之后运行，OpenBao 开发模式打印的根令牌只在 openbao 容器日志中豁免。
- Web 工作台开发：`pnpm --filter @guling/workbench dev`（Vite，`/api` 代理到本地 edge `http://127.0.0.1:18080`）；生产构建由 edge 镜像完成（`pnpm stack:up`）。
- `pnpm stack:reset` 清空全部数据卷。

## 审计

- `pnpm audit:verify [--tenant <租户代码>]`：复算各租户审计哈希链，完整时输出条数与链头，不一致时指出起始序号与原因，退出码 1。容器内：`docker compose exec server node /app/packages/db/src/audit-cli.ts`（使用 `DATABASE_URL_APP_FILE`）。
- 开发库提示：隔离测试会在临时租户上故意篡改审计链，并在测试结束时删除这些行；若测试中途被打断，残留租户会让不带参数的 `pnpm audit:verify` 返回 1，此时用 `--tenant` 校验目标租户或 `pnpm stack:reset`。生产库不运行隔离测试。
- 监控要求：日志中 `level: alert` 且 `event: audit.write-failed` 表示一条例外路径的审计未写入（会话中断 / 关闭、待办超时 / 取消、内核权限请求被拒），该事件不在链中（R14），须告警并人工补记；`credential.rejected` 的 `instance-mismatch` 同样告警。
- 数据平面（规格 010）：`data-plane` 服务的 MCP 端口（`MCP_HOST:MCP_PORT`）只绑定 kernel 网络地址，内部接口（`INTERNAL_HOST:INTERNAL_PORT`）只绑定 app 网络地址。配置：`SERVER_INTERNAL_URL`、`DATA_PLANE_SIGNING_KEY_FILE`（data-plane 私钥）、`SERVER_PUBLIC_KEY_FILE`、`CONNECTORS`（JSON：`[{"name","url"}]`，连接器名不得以 `guling` 开头、不得为 `ask`）。server 新增必填 `TOOL_BUS_URL`（`http(s)://<主机>[:端口]/mcp`）、`DATA_PLANE_INTERNAL_URL`、`SERVER_SIGNING_KEY_FILE`、`DATA_PLANE_PUBLIC_KEY_FILE`，可选 `INTERNAL_HOST` / `INTERNAL_PORT`；`HITL_URL` 不再接受（出现即拒绝启动）。`TRUSTED_PROXIES` 只填 edge 的地址。告警：`internal.token-rejected`（内部接口令牌无效）、`credential.rejected`（`instance-mismatch` 为告警级）、`catalog.duplicate-name`（两个连接器工具重名，均不收录）、`tool.write-late` / `tool.write-dispatch-failed`（写操作执行状态需人工核实）、`approval.withdraw-failed`。
- 性能基准：`pnpm bench:pep`（NFR-PERF-002；真实数据库、单租户、500 次 / 秒，P95 ≥ 20 ms 以非零退出；`BENCH_TENANTS=n` 多租户、`BENCH_PROFILE=1|rate` 分解耗时）。
- 部署约束（规格 009）：一组 runtime-host 只能由一个 server 实例使用——server 启动时会删除这些 host 上的全部内核实例（server 重启后不存在仍被使用的实例）。蓝绿切换或扩容时不得让两个 server 共用 host，否则会互删实例、中断会话；多副本按归属删除在阶段 8 高可用中处理。
- 运行时告警（规格 009）：`instance.recover-gave-up`（实例原地重启 3 次失败或连续崩溃 3 次，已停止实例并中断其上会话，需排查内核或运行时容器）；`instance.remove-failed`（删除实例失败，进程可能仍在运行并持有模型密钥；之后每轮健康检查自动重试，成功时记 `instance.removed-after-retry`）；`instance.host-unreachable`（server 启动时无法列出某 runtime-host 的实例，之后重试）。`instance.recovered` 为信息日志，含恢复耗时。

## 配置项

server（`apps/server`）主要环境变量。密钥一律以 `<名称>_FILE` 指向挂载文件，不放进环境变量值。

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `DATABASE_URL_APP_FILE` | 应用角色连接串文件 | 必填 |
| `RUNTIME_HOSTS` | `<内核版本>=<runtime-host 地址>`，逗号分隔；compose 取支持矩阵生产版本 | 必填 |
| `RUNTIME_HOST_SECRET_FILE` | runtime-host 共享密钥文件 | 配置了 `RUNTIME_HOSTS` 时必填且至少 16 位，否则拒绝启动 |
| `MODEL_GATEWAY_URL` | 模型网关地址（compose `http://172.30.20.40:8090/v1`）；空间的模型路由名即请求的模型名，未配置为 `guling-default` | 生产拒绝直接指向 sim-model |
| `MODEL_TOKEN_KEY_FILE` | 实例模型凭据的 HMAC 密钥（64 位十六进制，与模型网关相同；规格 013） | 必填；轮换需要重启所有内核实例（凭据不含密钥版本）；4.3 迁入 OpenBao |
| `WORKSPACE_ROOT` | 工作目录根（共享卷，server 读写、运行时只读） | — |
| `TOOL_BUS_URL` | 数据平面 MCP 端点，`http(s)://<主机>[:端口]/mcp`；挂载地址为 `${TOOL_BUS_URL}/i/<实例>` | 必填；路径必须恰为 `/mcp`，不得含凭据、查询、片段 |
| `DATA_PLANE_INTERNAL_URL` | 数据平面内部接口基础地址（写操作执行） | 必填 |
| `SERVER_SIGNING_KEY_FILE` | server 的 Ed25519 私钥（PEM），签发给数据平面的内部令牌 | 必填 |
| `DATA_PLANE_PUBLIC_KEY_FILE` | 数据平面的 Ed25519 公钥（PEM），校验其内部令牌 | 必填 |
| `HOST` / `PORT` | `/api` 监听地址与端口（默认 127.0.0.1:8080） | compose 中只绑定 app 网络地址 172.30.10.20 |
| `INTERNAL_HOST` / `INTERNAL_PORT` | 内部接口监听（默认取 `HOST`、8081） | 只绑定 app 网络地址 |
| `HITL_URL` | 已移除（步骤 3.1） | 出现即拒绝启动，提示改用 `TOOL_BUS_URL` |
| `APPROVAL_TIMEOUT_QUESTION` / `APPROVAL_TIMEOUT_WRITE` | 待办超时秒数（默认 1800 / 86400） | 60–604800，越界拒绝启动 |
| `COOKIE_SECURE` | Web 会话 Cookie 是否 Secure | 生产必须为 true，除非 `GULING_ALLOW_INSECURE_COOKIE=1`（只用于本地 HTTP） |
| `TRUSTED_PROXIES` | 可信边缘代理（CIDR） | 只填 edge 的地址（compose 为 `172.30.10.10/32`）；连接器与数据平面同在 app 网络，不能被当作可信代理 |

data-plane（`apps/data-plane`）环境变量：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `DATABASE_URL_APP_FILE` | 应用角色连接串文件（与 server 同一角色，R18） | 必填 |
| `SERVER_INTERNAL_URL` | server 内部接口基础地址（`ask_user`、写操作待办、`pep.decision` 事件） | 必填 |
| `DATA_PLANE_SIGNING_KEY_FILE` | 数据平面 Ed25519 私钥（PEM）：签发连接器、目录与内部令牌 | 必填 |
| `SERVER_PUBLIC_KEY_FILE` | server 的 Ed25519 公钥（PEM） | 必填 |
| `MCP_HOST` / `MCP_PORT` | MCP 监听（默认 127.0.0.1:8091） | 只绑定 kernel 网络地址（compose 172.30.20.30） |
| `INTERNAL_HOST` / `INTERNAL_PORT` | 内部接口监听（默认 127.0.0.1:8092） | 只绑定 app 网络地址（compose 172.30.10.30） |
| `HANDLE_MASTER_KEY_FILE` | 实体句柄主密钥文件：64 位小写十六进制（32 字节），只接受文件方式（规格 012） | 必填；格式不对拒绝启动；与库中已登记的指纹不一致（`handle.key-mismatch`）拒绝启动——说明用了另一把主密钥，旧句柄将全部无法解析，须找回原密钥，不得清空指纹表 |
| `CONNECTORS` | JSON：`[{"name":"…","url":"…"}]`（compose 默认注册合成连接器 `synth`：`http://172.30.30.40:9101/mcp`） | 连接器名 `^[a-z][a-z0-9-]{1,30}$`，不得以 `guling` 开头、不得为 `ask`；URL 不得含凭据；不合规拒绝启动 |
| `INTERNAL_DOMAINS` | 逗号分隔的本部署域内域名（含子域，如 `hospital.example`），工具结果里发往这些域名的说明不按"外发"处理（规格 014） | 至多 20 个合法域名，否则拒绝启动；默认空——院内邮箱 / 网址未登记时，含"发送到 …@院内域名"的结果会被当作疑似注入整串替换；IP 地址与 `.local` 等内部顶级域不会自动视为域内，须写域名 |

model-gateway（`apps/model-gateway`，规格 013）环境变量：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `DATABASE_URL_APP_FILE` | 应用角色连接串文件（R18：4.3 改为专用角色） | 必填 |
| `MODEL_TOKEN_KEY_FILE` | 与 server 相同的实例凭据密钥（只接受文件） | 必填，64 位十六进制 |
| `MODEL_GATEWAY_HOST` / `MODEL_GATEWAY_PORT` | 监听（compose 172.30.20.40:8090，只绑定 kernel 网络地址） | 必须是 kernel 网络地址 |
| `BACKENDS` | JSON：`{ "<后端>": { "url": "…/v1", "egress": true / false } }`；后端名为 sim / ollama / deepseek / openai-compatible | `egress` 必填，按后端的实际位置如实声明（它决定是否做出域检查）；生产使用 `sim` 须 `GULING_ALLOW_SIM_MODEL=1` |
| `DEFAULT_LOCAL` | JSON：`{ "backend": "sim" / "ollama", "model": "…" }`，平台默认模型 `guling-default` 与全域内改投的目标 | 后端须声明 `egress: false` |
| `IDENTIFIER_FORMATS` | JSON：`[{ "name": "…", "pattern": "…", "ignoreCase"? }]`，部署登记的标识格式（≤ 20 条） | 只登记简单格式（避免回溯，R20） |
| `EGRESS_ENABLED` | `false` 时所有租户的出域请求改投本地（全域内版部署） | — |

出域开关：租户默认不允许出域，租户管理员在控制台模型目录页开启。告警：`egress.denied`（出域请求含标识被拒，审计中有规则名）、`egress.check-failed`（判定异常，已拒绝）、`usage.write-failed`（计量写入失败，不影响请求）、`gateway.failed`。被拒的会话会持续被拒（含标识的消息留在上下文中），用户需新建会话。runtime-dsh 配 `ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY`，不再持有共享模型密钥（`MODEL_GATEWAY_KEY` 已移除，`stack:up` 会删除旧的 `secrets/host` 目录）。

合成临床连接器 `connector-synthetic`（`apps/connectors/synthetic-clinical`，规格 011）环境变量：`BUS_PUBLIC_KEY_FILE`（数据平面公钥，必填）、`BUS_KID`（默认 `data-plane`，须与数据平面签名密钥一致）、`HOST` / `PORT`（compose 172.30.30.40:9101，内部网络 `connectors`，无外网）。数据只含合成数据、按租户由种子派生；医嘱草稿只在进程内存，**重启即清空**。空间要使用它，在控制台空间配置的"按角色的工具白名单"中写入 `synth_<工具>`（如 `member: synth_patient_search, synth_lab_results`）；`defaultScope` 为 `own` 时成员只看到所在诊疗组的患者。

**实体句柄主密钥必须备份**：丢失后所有句柄不可解析、映射表无法解密，同一患者会得到新句柄；泄露是永久性的（句柄密钥不能轮换，R19）。本地栈以 `deploy/compose/.env` 的 `HANDLE_MASTER_KEY` 为唯一备份（`stack:up` 不存在才生成、永不覆盖；`.generated` 被清理后由它重建）；`pnpm stack:reset` 清空数据卷时应一并删除该行。告警：`handle.collision`（句柄碰撞或映射行被篡改，已拒绝该次调用）；`handle.echo`（连接器在结果中回显了解析出的原值，已拒绝——连接器违约或探测）；`handle.store-failed`（映射表写入失败，已拒绝）。

本地密钥文件（`deploy/compose/.generated/secrets/`，目录 0700，已忽略）只用于本地开发；生产经 OpenBao（步骤 4.3）。

sim-model：`SIM_MODEL_DEBUG=1` 才开放 `/_sim/requests`（记录含提示词与密钥），只用于测试进程。

数据存储：数据库数据盘须启用磁盘或卷加密（R12 的补偿措施，直到步骤 4.3 列级加密落地）。本地 compose 不加密，只能放合成数据。
