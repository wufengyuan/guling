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
- 本地开发模式：基础设施在 compose 中运行，应用在宿主机运行（`pnpm db:migrate`、`node apps/server/src/main.ts`，`COOKIE_SECURE=false`）。
- Web 工作台开发：`pnpm --filter @guling/workbench dev`（Vite，`/api` 代理到本地 edge `http://127.0.0.1:18080`）；生产构建由 edge 镜像完成（`pnpm stack:up`）。
- `pnpm stack:reset` 清空全部数据卷。

## 审计

- `pnpm audit:verify [--tenant <租户代码>]`：复算各租户审计哈希链，完整时输出条数与链头，不一致时指出起始序号与原因，退出码 1。容器内：`docker compose exec server node /app/packages/db/src/audit-cli.ts`（使用 `DATABASE_URL_APP_FILE`）。
- 开发库提示：隔离测试会在临时租户上故意篡改审计链，并在测试结束时删除这些行；若测试中途被打断，残留租户会让不带参数的 `pnpm audit:verify` 返回 1，此时用 `--tenant` 校验目标租户或 `pnpm stack:reset`。生产库不运行隔离测试。
- 监控要求：日志中 `level: alert` 且 `event: audit.write-failed` 表示一条例外路径的审计未写入（会话中断 / 关闭、待办超时 / 取消、内核权限请求被拒），该事件不在链中（R14），须告警并人工补记；`credential.rejected` 的 `instance-mismatch` 同样告警。
- 部署约束（规格 009）：一组 runtime-host 只能由一个 server 实例使用——server 启动时会删除这些 host 上的全部内核实例（server 重启后不存在仍被使用的实例）。蓝绿切换或扩容时不得让两个 server 共用 host，否则会互删实例、中断会话；多副本按归属删除在阶段 8 高可用中处理。
- 运行时告警（规格 009）：`instance.recover-gave-up`（实例原地重启 3 次失败或连续崩溃 3 次，已停止实例并中断其上会话，需排查内核或运行时容器）；`instance.remove-failed`（删除实例失败，进程可能仍在运行并持有模型密钥；之后每轮健康检查自动重试，成功时记 `instance.removed-after-retry`）；`instance.host-unreachable`（server 启动时无法列出某 runtime-host 的实例，之后重试）。`instance.recovered` 为信息日志，含恢复耗时。

## 配置项

server（`apps/server`）主要环境变量。密钥一律以 `<名称>_FILE` 指向挂载文件，不放进环境变量值。

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `DATABASE_URL_APP_FILE` | 应用角色连接串文件 | 必填 |
| `RUNTIME_HOSTS` | `<内核版本>=<runtime-host 地址>`，逗号分隔；compose 取支持矩阵生产版本 | 必填 |
| `RUNTIME_HOST_SECRET_FILE` | runtime-host 共享密钥文件 | 配置了 `RUNTIME_HOSTS` 时必填且至少 16 位，否则拒绝启动 |
| `MODEL_GATEWAY_URL` | 模型网关地址（3.4 之前为 sim-model） | 生产拒绝 sim-model，除非 `GULING_ALLOW_SIM_MODEL=1`（只用于本地 compose） |
| `MODEL_IDS` | 模型列表，首个为默认 | — |
| `WORKSPACE_ROOT` | 工作目录根（共享卷，server 读写、运行时只读） | — |
| `TOOL_BUS_URL` | 工具总线地址 | 步骤 3.1（PEP）之前生产拒绝 |
| `HITL_URL` | server 自身的内部地址，用于挂载临时 `guling` 工具服务（`ask_user`，步骤 3.1 前） | 可用于生产；与 `TOOL_BUS_URL` 同时配置时拒绝启动 |
| `APPROVAL_TIMEOUT_QUESTION` / `APPROVAL_TIMEOUT_WRITE` | 待办超时秒数（默认 1800 / 86400） | 60–604800，越界拒绝启动 |
| `COOKIE_SECURE` | Web 会话 Cookie 是否 Secure | 生产必须为 true，除非 `GULING_ALLOW_INSECURE_COOKIE=1`（只用于本地 HTTP） |
| `TRUSTED_PROXIES` | 可信边缘代理网段（CIDR） | 只填边缘网关网段 |

sim-model：`SIM_MODEL_DEBUG=1` 才开放 `/_sim/requests`（记录含提示词与密钥），只用于测试进程。

数据存储：数据库数据盘须启用磁盘或卷加密（R12 的补偿措施，直到步骤 4.3 列级加密落地）。本地 compose 不加密，只能放合成数据。
