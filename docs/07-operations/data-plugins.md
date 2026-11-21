# 数据插件运维（规格 044）

面向平台管理员、租户管理员与运维。界面随 9.7（规格 045），9.6 只有接口（`docs/04-api/openapi/data-gateway.yaml`）与命令行。全部示例只用合成数据。

## 角色分工

| 动作 | 谁 | 接口 / 命令 |
|---|---|---|
| 维护某租户的数据源允许清单 | 平台管理员 | `GET|POST /api/platform/data-allowlists`、`DELETE /api/platform/data-allowlists/{entryId}` |
| 查看运行器与固定的租户 | 平台管理员 | `GET /api/platform/data-runners` |
| 写入 / 轮换数据源凭据 | 运维 | `pnpm secrets:data-source put <租户代码> <引用>`（标准输入）、`pnpm secrets:data-source list <租户代码>` |
| 安装数据插件（租户或空间范围） | 租户管理员 | 市场接口 `POST /api/market/installs`（`internal.yaml`） |
| 登记、刷新、删除数据源 | 租户管理员 | `/api/admin/data-sources` |
| 绑定数据源与凭据引用、确认工具、重新启动 | 租户管理员 | `/api/admin/data-plugins/{installId}/…` |
| 角色上限 / 收窄 | 租户管理员写上限，空间负责人在上限内收窄 | `PUT /api/admin/spaces/{spaceId}/data-plugins/{installId}/roles` |

## 允许清单

- 条目 =（CIDR、端口集合、可选主机名后缀）。与永远拒绝的范围（回环、链路本地、文档段、转译前缀、Docker Desktop 宿主网关段，以及部署配置 `DATA_ALWAYS_DENY` 逐个列出的古灵服务网段、运行器自身接口地址与控制网络子网）有交集、IPv4 前缀短于 /16 或 IPv6 前缀短于 /48 即拒绝。
- 尽量为每个数据源只开一个 `/32`（开发 compose 的种子即如此）。删除条目时不再被覆盖的数据源立即停用（`data-source.disabled { reason: allowlist-removed }`），绑定它的数据沙箱停止。

## 登记、钉住与刷新

- 登记只接受合法的 DNS 主机名（不接受 IP 字面量、`localhost`、单标签名与 `127.1` / `0x7f.0.0.1` 这类写法）。解析由该租户的运行器只经 DNS（A / AAAA）完成，server 判定整组地址；被拒时租户管理员只看到 422 `source-not-allowed`，具体原因（`always-denied`、`outside-allowlist`、`mixed`、`resolve-failed`）只在审计 `data-source.rejected` 中。
- 刷新每 `DATA_SOURCE_REFRESH_MINUTES`（缺省 10）分钟：仍全部合格且地址变化即重新钉住并下发运行器（`data-source.repinned`）；任一不合格即停用并停止相关沙箱；运行器不可达时保持钉住（告警 `data-source.refresh-unavailable`）。已停用的数据源重新合格时恢复。

## 凭据

- 凭据只由运维写入 OpenBao `kv/guling/data-sources/<租户 id>/<引用>`（字段 `value`，长度 ≥ 16，不回显），控制台与接口只存引用；server 只读 KV 元数据（策略 `kv/metadata/guling/data-sources/*` read）判断引用是否存在。
- 运行器以自己的 AppRole 读取（策略恰为 `kv/data/guling/data-sources/<本租户>/*` 的 read 加令牌自助续期；AppRole 绑定运行器控制地址；secret-id 文件 0400），凭据只保存在运行器进程内存中，经继承的管道交给沙箱内的服务器进程。
- 每个安装的每个逻辑数据源一个账号，须为最小权限的只读账号（绑定时 `accountAck: true`）；同一引用不能被两个安装共用（409 `credential-shared`）。

## 运行器

- 每个租户一个静态固定的运行器（compose：`data-runner-t1`，固定于演示租户）。固定关系同时体现在 `DATA_RUNNERS=<runnerId>:<tenantId>@<url>`、运行器的 `RUNNER_TENANT_ID`、运行器服务端证书 SAN `tenant-<租户 id>.data-runner` 与其 OpenBao 策略中；server 每分钟核对证书、运行器报告与首次记录三者一致，不一致即不再使用并审计 `data-runner.pin-mismatch`。
- 可用性只认外部监督进程（`SUP_MODE=data`）的判定：不可达即该租户全部数据挂载拒绝 `data-plugin-unavailable`；出现未知的每沙箱子 cgroup 或多余进程即回收运行器（之后按数据库重建全部沙箱）。
- 容量：每个就绪数据沙箱约 70 MiB 内存与约 50 个进程与线程；运行器容器的进程数上限须容纳 `DATA_SANDBOX_MAX` 个沙箱加一个安装沙箱（compose：`pids_limit: 768`，监督进程 `SUP_EXPECT_PIDS_MAX` 相同）；上限不够时新沙箱以 `start-failed` 失败并按退避重试。
- 不要 `docker exec` 进入运行器容器：任何多余进程都会被监督进程判为残留，server 随即回收运行器（全部数据沙箱按数据库重建）。
- 开发 compose 的部署形态 `GULING_DEPLOYMENT=compose-dev` 与例外标记 `GULING_DEV_DATA_CARVEOUT=1`（`DATA_ALWAYS_DENY` 不含 `dsnet-*`，由 `stack:up` 从 compose 网络逐个生成）；其他形态出现该标记即拒绝启动。`DATA_ALWAYS_DENY` 在 `compose-dev` 以外、以及设置了例外标记时必须非空（server 与运行器都拒绝启动）。`RUNNER_CGROUP_ROOT_LIMITS=supervised`（Docker Desktop 没有 nsdelegate）同样只在 `compose-dev` 允许。

## 停用与重新启动

| 停用原因 | 触发 | 恢复 |
|---|---|---|
| `crash-loop` | 10 分钟内连续 5 次启动或运行失败（退避 1 s、5 s、30 s、2 min、5 min） | 查明原因后 `POST …/restart` |
| `credential-leak` | 运行器第一次在结果、工具清单或错误对象中发现凭据（原文或编码形式） | 运维轮换凭据并写入**新的引用**、租户管理员改绑定后 `POST …/restart`；仍用停用时的引用即 409 `credential-rotation-required` |
| `revoked` | 版本被安全撤回（规格 041） | 改装其他版本 |
| 数据源停用 | 刷新或允许清单删除 | 数据源重新合格后自动恢复 |

## 审计与对账

- 每次数据调用有意图行 `data.calling`（调用运行器之前）与结果行 `data.called`；两者都同步写入，失败即拒绝或作废。server 每 5 分钟逐租户查找"有意图行而 5 分钟内无结果行"的调用并告警 `data.call-unmatched`。
- 回合外与限速的拒绝风暴：同一会话同一原因每分钟只审计第一条，其余由数据平面每 30 秒以汇总行（`suppressed: n`）写出；汇总写成功后才删除计数。
- 审计检索中 `origin` 为 `personal-instance` / `authoring-instance` 的行带固定说明"来自个人实例的调用无法区分是成员、模型还是插件代码发起"。

## 故障处理

- 数据挂载全部 `data-plugin-unavailable`：先看 `GET /api/platform/data-runners` 的 `verdict` 与 `pinMatches`，再看运行器日志（只含事件名与沙箱键，不含参数、结果与错误文本）。
- 登记一直 503：运行器不可用或其 `/v1/resolve` 失败；核对运行器所在的数据源网络与 DNS。
- 宿主侧出站规则（nftables / Kubernetes NetworkPolicy）是生产前提（R138），compose 中以 internal 网络近似。
