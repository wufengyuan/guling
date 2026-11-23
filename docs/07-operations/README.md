# 运维文档

| 文档 | 内容 |
|---|---|
| 本地部署 | 见下文 |
| [DSH 升级手册](dsh-upgrade.md) | 发现、检查、处理、证明零改动、镜像、灰度回滚 |
| [升级检查报告](kernel-check/) | `pnpm kernel:check` 生成 |
| [插件市场运维](plugin-market.md) | 平台离线导入、漏洞库更新、安全撤回处置、入库宿主回收（规格 041） |
| [数据插件运维](data-plugins.md) | 允许清单、登记与刷新、凭据写入与轮换、运行器固定、停用与重新启动、对账（规格 044） |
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
- 本地开发模式：基础设施在 compose 中运行，应用在宿主机运行：`pnpm stack:up postgres valkey seaweedfs openbao dev-ports`，然后 `pnpm db:migrate`、`node apps/server/src/main.ts`（`COOKIE_SECURE=false`）。只启动部分服务时 `stack:up` 不设置 `guling_archiver` 口令、不创建归档桶、不启动 archiver。
- 网络（规格 015）：app 网络为 internal，容器没有外网；宿主的开发端口（`PG_PORT`、`VALKEY_PORT`、`S3_PORT`，只绑定 127.0.0.1；步骤 4.3a 起不再转发 OpenBao）由 `dev-ports` 容器转发到固定地址的基础设施。dev-ports 只用于本地，不进入生产。
- 冒烟的外网探测：在每个容器的网络命名空间内解析外部域名并连接 `SMOKE_PROBE_TARGETS`（逗号分隔的 `IP:端口`，默认 `223.5.5.5:53,1.1.1.1:443,114.114.114.114:53`）；模型网关是对照，宿主无外网时该项标为"跳过"（`–`），既不算通过也不算失败，退出码只看失败项。日志扫描在全部检查之后运行，OpenBao 开发模式打印的根令牌只在 openbao 容器日志中豁免。
- Web 工作台开发：`pnpm --filter @guling/workbench dev`（Vite，`/api` 代理到本地 edge `http://127.0.0.1:18080`）；生产构建由 edge 镜像完成（`pnpm stack:up`）。
- `pnpm stack:reset` 清空全部数据卷。

### 单点登录演示（profile `sso`，规格 016）

```bash
COMPOSE_PROFILES=sso pnpm stack:up   # 另起 keycloak（演示 IdP），约 20 秒就绪
pnpm stack:smoke                     # SSO 登录检查不再跳过
```

- 入口：工作台 <http://127.0.0.1:18080> 登录页填租户代码 `demo-hospital`，点"单位账号登录"，跳到 Keycloak（<http://localhost:18081>）。合成用户 `sso-doctor`（已在古灵开通并开启 SSO，口令见 `.env` 的 `SSO_DEMO_PASSWORD`）可登录；`sso-stranger`（只在 IdP 中存在，口令 `SSO_STRANGER_PASSWORD`）被拒，回到登录页并提示。两个站点（`127.0.0.1` 与 `localhost`）有意不同，本地即覆盖跨站 Cookie 行为。
- 拓扑：keycloak 只接 internal 网络 `sso`（172.30.40.10，无外网，接触不到 app 网络）；浏览器只经 edge 的第二个监听（宿主 `127.0.0.1:${SSO_PORT}`，默认 18081）访问，edge 只放行演示 realm 的授权端点、`login-actions/` 与 `/resources/`，其余（`master`、`/admin`、账户控制台、客户端注册、令牌端点、编码或带 `;` / `..` 的路径）一律 404，转发前从 Cookie 头去掉 `guling_session` / `guling_oidc`。server 经 `sso` 网络做发现、换令牌与取 JWKS（后端通道）。只发布 IPv4 回环：Docker Desktop 27.4 接受但不生效 `[::1]` 绑定；先把 `localhost` 解析为 `::1` 的客户端会回退到 `127.0.0.1`。
- 启用与关闭：`COMPOSE_PROFILES=sso` 只在本次 `stack:up` 生效。之后不带该变量的 `pnpm stack:up` 不启动也不删除已运行的 keycloak（`--remove-orphans` 只删除已不在 compose 文件中的服务，Compose v2.31 实测）；`pnpm stack:down` / `stack:reset` 对全部 profile 生效（否则 keycloak 留下、`sso` 网络删不掉）。未启用时 SSO 冒烟与 e2e 报告为"跳过"，工作台的"单位账号登录"重定向回登录页并提示失败（首次发现失败，30 秒内不重试）。
- `.env` 中生成一次、永不覆盖（各 64 位十六进制）：`SSO_DEMO_PASSWORD`、`SSO_STRANGER_PASSWORD`、`OIDC_DEMO_CLIENT_SECRET`、`OIDC_STATE_KEY`、`OIDC_SUBJECT_KEY`；`SSO_PORT` 默认 18081。`stack:up` 写出只挂载给 server 的 `secrets/oidc_client_secret`、`oidc_state_key`、`oidc_subject_key`，并每次按 `.env` 重新生成 `.generated/keycloak/guling-demo-realm.json`（目录 0700、文件 0644，单文件只读挂载）；realm 内容变化（端口、客户端密钥、口令）时 keycloak 容器重建并重新导入（`start-dev` 的 H2 数据在容器层，重建即清空 IdP 侧会话与锁定计数）。日志扫描的密钥集合包含上述五个值。
- server 在 compose 中的配置：`OIDC_PROVIDERS`（演示租户；发现地址 `http://172.30.40.10:8080/realms/guling-demo/.well-known/openid-configuration`，发行者 `http://localhost:${SSO_PORT}/realms/guling-demo`，回调 `http://127.0.0.1:${EDGE_PORT}/api/auth/oidc/demo-hospital/callback`，`clientSecretFile`、`loginClaim: preferred_username`）始终设置；`OIDC_STATE_KEY_FILE`、`OIDC_SUBJECT_KEY_FILE`；`GULING_ALLOW_INSECURE_OIDC=1`（显式确认：未设置时 `http` 一律拒绝，含生产环境；值不为 1 即拒绝启动；生效期间启动时记告警 `oidc.insecure-http-allowed`）。migrate 以 `DEMO_SSO_MEMBER=sso-doctor` 开通演示 SSO 成员。
- 演示 realm（合成数据）：关闭自助注册、改用户名、用邮箱登录与重复邮箱，开启暴力破解防护；客户端 `guling` 为机密客户端，只允许精确回调、`webOrigins` 为空、无直接授权（口令模式）与隐式授权、要求 PKCE S256、ID 令牌 RS256；不创建 `master` 管理员（不设 `KC_BOOTSTRAP_ADMIN_*`，管理控制台本就经 edge 不可达）。`start-dev` 只用于本地；生产 Keycloak（TLS、持久数据库、高可用）见步骤 4.6。
- **对接真实 IdP 的要求**：
  - IdP 侧必须关闭自助注册与用户修改用户名（Keycloak：realm 设置 *User registration* 与 *Edit username* 关闭），用户名或邮箱不得由用户自己改动；用 `email` 作登录名声明时只认 `email_verified=true`。
  - 必须声明支持 RFC 9207（`authorization_response_iss_parameter_supported`），令牌与 JWKS 端点与发现地址同源，否则首次发现即判失败（告警 `oidc.discovery-failed`）。
  - 发行者须在域内（server 无外网出口）；对接客户 SSO（LDAP / AD / SAML）经域内 Keycloak 转接。
- **首次绑定的剩余风险**：非特权成员的首次 SSO 登录绑定 IdP 主体（"首次使用即信任"）。管理员开启某成员的 SSO 之前，须确认古灵登录名与该员工在 IdP 中的用户名一致；否则 IdP 中同名的另一个人会先绑定该成员。绑定之后只认同一主体，改绑须先关闭再开启 SSO（会清除绑定并吊销该成员全部会话）。
- **主体 HMAC 密钥实际上不可轮换**：`OIDC_SUBJECT_KEY_FILE` 换新即所有已绑定成员无法登录，须逐个关闭再开启 SSO 并重新首次绑定（重新承担上一条风险）；按长期密钥备份与保管（4.3 迁入 OpenBao）。`OIDC_STATE_KEY_FILE` 只加密 10 分钟的登录状态 Cookie，可随时轮换（只影响进行中的登录）；两把密钥不得相同。

## 紧急重置租户管理员（规格 048，R152）

平台管理员身份不隐含任何租户角色（规格 048）：租户的租户管理员全部不可用（被停用、锁定、遗失凭据，或被收回角色）时，平台管理员不能凭平台身份代为管理该租户。此时用紧急重置恢复一名租户管理员。

- **何时使用**：只在该租户没有任何可用的租户管理员时。还有可用的租户管理员时，由其在控制台"成员"页授予或恢复角色（写 `member.tenant-roles` 审计），不要使用紧急重置。
- **命令**（以数据库所有者连接运行，宿主上执行；本地开发栈直接使用 `localDbConfig`，生产经 `DATABASE_URL_OWNER`）：

  ```bash
  pnpm guling:bootstrap --tenant-code <租户代码> --admin <登录名> --reset [--password-env <变量名>]
  ```

  不带 `--password-env` 时生成随机初始密码并只显示一次；带时从该环境变量读取（不回显）。
- **它做什么**：对该租户中该登录名的成员（不存在则新建）恢复租户角色为恰好 `{tenant_admin}`（去掉审计员角色，保持职责分离）、恢复平台标志与"正常"状态、重置密码并解除锁定，并在同一事务中**一律吊销**该成员的全部 Web 会话与内核会话凭据（持有遗失账号的人什么也留不下，恢复后的账号须重新登录）；成员原先开启了单位账号登录的，数据库触发器同时关闭 SSO（另写 `member.sso-changed`）。首次引导（新租户的首个管理员）不受影响。
- **审计**：同一所有者事务内写 `member.break-glass-reset`（操作者 `system`），载荷记录重置前后的 `tenantRoles`、`platformAdmin`、`status`，以及 `after` 中吊销的会话数 `sessionsRevoked` 与内核会话凭据数 `credentialsRevoked`；审计写入失败则整个重置回滚。
- **事后核对**：
  1. 在"其他 › 审计"检索 `member.break-glass-reset`，核对 `before` / `after` 与预期一致（`sessionsRevoked` 大于 0 说明重置前该账号仍有未结束的会话，结合审计判断是否曾被他人使用）；
  2. 尽快由该租户补任日常使用的租户管理员（控制台"成员"页授予角色），被重置的账号改回只在应急时使用；
  3. 如重置原因是凭据泄露，核对该账号重置前的操作审计；重置已吊销其会话，密码已更换。
- **剩余风险**：紧急重置需要数据库所有者凭据，属最高权限运维操作，按密钥管理要求保管（R152；最后一个租户管理员不可移除或停用以降低发生概率）。

## 审计

- `pnpm audit:verify [--tenant <租户代码>] [--deep [--archive-dir <目录>]]`：复算各租户审计哈希链，完整时输出条数与链头，不一致时指出起始序号与原因，退出码 1；链为空或第一条不是 `tenant.created` 或 `tenant.bootstrapped` 时提示"链首可能被截断"。`--deep`（规格 018）见下文"签名检查点与 WORM 归档"。宿主上运行（本地以所有者经 dev-ports 切换到 `guling_app`；步骤 4.3a 起服务容器内不再有数据库连接串与公钥文件）。
- 开发库提示：隔离测试会在临时租户上故意篡改审计链，并在测试结束时删除这些行；若测试中途被打断，残留租户会让不带参数的 `pnpm audit:verify` 返回 1，此时用 `--tenant` 校验目标租户或 `pnpm stack:reset`。生产库不运行隔离测试。
- 监控要求：日志中 `level: alert` 且 `event: audit.write-failed` 表示一条例外路径的审计未写入（会话中断 / 关闭、待办超时 / 取消、内核权限请求被拒；4.1 起用户登出；4.2 起 `space-grant.withdrawn` / `space-grant.expired` / `space-grant.request-expired` / `break-glass.ended`，以及仍拒绝的 `break-glass.limit-hit` / `space-grant.limit-hit`），该事件不在链中（R14），须告警并人工补记；`credential.rejected` 的 `instance-mismatch` 同样告警。
- 数据平面（规格 010）：`data-plane` 服务的 MCP 端口（`MCP_HOST:MCP_PORT`）只绑定 kernel 网络地址，内部接口（`INTERNAL_HOST:INTERNAL_PORT`）只绑定 app 网络地址。配置：`SERVER_INTERNAL_URL`、`DATA_PLANE_SIGNING_KEY_FILE`（data-plane 私钥）、`SERVER_PUBLIC_KEY_FILE`、`CONNECTORS`（JSON：`[{"name","url"}]`，连接器名不得以 `guling` 开头、不得为 `ask`）。server 新增必填 `TOOL_BUS_URL`（`http(s)://<主机>[:端口]/mcp`）、`DATA_PLANE_INTERNAL_URL`、`SERVER_SIGNING_KEY_FILE`、`DATA_PLANE_PUBLIC_KEY_FILE`，可选 `INTERNAL_HOST` / `INTERNAL_PORT`；`HITL_URL` 不再接受（出现即拒绝启动）。`TRUSTED_PROXIES` 只填 edge 的地址。告警：`internal.token-rejected`（内部接口令牌无效）、`credential.rejected`（`instance-mismatch` 为告警级）、`catalog.duplicate-name`（两个连接器工具重名，均不收录）、`tool.write-late` / `tool.write-dispatch-failed`（写操作执行状态需人工核实）、`approval.withdraw-failed`。
- 性能基准：`pnpm bench:pep`（NFR-PERF-002；真实数据库、单租户、500 次 / 秒，P95 ≥ 20 ms 以非零退出；`BENCH_TENANTS=n` 多租户、`BENCH_PROFILE=1|rate` 分解耗时；`BENCH_SCENARIO=handles` 句柄场景；`BENCH_SCENARIO=break-glass` 紧急访问 + 他空间有效授权的会话与普通会话在同一次运行中交替调用，两者 P95 相差 > 3 ms 也以非零退出，规格 017）。
- 临时授权与紧急访问（规格 017，步骤 4.2）：
  - 空间配置 `grantRequestsAllowed`（缺省否）：开启后其他空间成员才能申请临时授权并在可申请列表中看到该空间（敏感科室保持关闭）；`breakGlassMaxMinutes`（0–240，缺省 0 = 不允许紧急访问）：大于 0 时租户内须有状态正常的审计员（否则 409 `no-auditor`）——**租户内没有在职审计员时，空间配置只能以上限 0 保存**（含只改其他键的保存）。**建议每个租户至少两名审计员**：审计员不能发起紧急访问、发起人不能审查自己的记录，一名审计员离职或停用时紧急访问记录会一直标红。
  - 审查职责：事后审查只由审计员进行（控制台"紧急访问"页，按整会话审计）；空间负责人只见元数据；同时是该空间负责人的审计员不能审查该空间的记录。
  - 申请频率：同一成员对同一空间 24 小时内至多申请 5 次临时授权，超限 429 并写告警审计 `space-grant.limit-hit`。
  - 会话清扫另关闭成员已不能进入空间（无成员关系、无有效授权）的会话。
  - 清扫：server 每 60 秒结束到期授权（吊销被授权人在该空间的会话凭据并关闭对应会话）、超时申请（24 小时）与到期 / 被调低上限 / 被关闭的紧急访问。访问本身按数据库时间即时失效，清扫失败只影响状态显示与会话关闭（告警 `space-grant.sweep-failed`、`break-glass.sweep-failed`，下一轮重试）。
  - 其他告警：`pep.pdp-invalid`（PDP 输出越界或范围无据提升，按拒绝处理）、`break-glass.end-failed`（会话关闭时结束紧急访问失败，由清扫补结束）。
  - **发布说明（research 写待办）**：本版本起 research 会话的写工具一律拒绝（规格 010 AC3 收紧）。部署时仍待处理的 research 写操作待办，同意后执行前复核改判拒绝，按"执行前校验未通过，未执行"投递回会话，不会执行；可提前通知相关用户拒绝这些待办。research 会话在声明的个体标识参数中带任何值也会被拒绝。
- 部署约束（规格 009）：一组 runtime-host 只能由一个 server 实例使用——server 启动时会删除这些 host 上的全部内核实例（server 重启后不存在仍被使用的实例）。蓝绿切换或扩容时不得让两个 server 共用 host，否则会互删实例、中断会话；多副本按归属删除在阶段 8 高可用中处理。
- 运行时告警（规格 009）：`instance.recover-gave-up`（实例原地重启 3 次失败或连续崩溃 3 次，已停止实例并中断其上会话，需排查内核或运行时容器）；`instance.remove-failed`（删除实例失败，进程可能仍在运行并持有模型密钥；之后每轮健康检查自动重试，成功时记 `instance.removed-after-retry`）；`instance.host-unreachable`（server 启动时无法列出某 runtime-host 的实例，之后重试）。`instance.recovered` 为信息日志，含恢复耗时。

### 签名检查点与 WORM 归档（规格 018，步骤 4.5，ADR-0023）

- **archiver**：compose 服务 `archiver`（server 镜像，工作目录 `apps/server`，命令 `node src/archiver-main.ts`）。常驻时启动即跑一轮，此后每 `ARCHIVE_INTERVAL_MINUTES` 一轮：为每个租户补齐每日检查点（UTC 日结束为截止，过截止 10 分钟后生成）→ 归档 → 对账 → 租户健康时清理到期会话。不监听端口；健康检查为心跳文件（`/tmp/guling-archiver-heartbeat`）在两轮间隔内更新。手工命令：
  - `docker compose exec archiver node src/archiver-main.ts --once`：跑一轮后退出，0 无告警、1 有告警；`--once --cutoff now` 另生成截止为数据库 `now()` 减 1 分钟的即时检查点（取证前缩小未签名窗口）；
  - `docker compose exec archiver node src/archiver-main.ts --probe`：只跑 WORM 探针。
  - 生产（4.6）以 Kubernetes CronJob 调用 `--once`。同一租户由会话级咨询锁保护，两个 archiver 并发不会重复写入。
- **启动闸门**（任一不符即拒绝启动，`archiver.config-refused`）：密钥与连接串只接受文件；签名私钥须为 Ed25519 且其公钥在公钥包中；审计公钥不得等于 server 或 data-plane 的服务令牌公钥；`http://` 端点须 `GULING_ALLOW_INSECURE_S3=1`；保留天数不小于 186。**明文闸门**：`session_events.payload`（明文列）仍存在时拒绝启动（`level: fatal`、`archive.backfill-pending`），除非 `GULING_ALLOW_PLAINTEXT_ARCHIVE=1` 且 `NODE_ENV` 明确为 `development` 或 `test`（未设置或其他取值按生产处理，取值不是 1 也拒绝）；本地 compose 的 archiver 默认按生产处理（`NODE_ENV: ${ARCHIVER_NODE_ENV:-production}`、标志默认为空），本地由 `pnpm stack:up` 在 `.env` 中写入 `ARCHIVER_NODE_ENV=development` 与 `GULING_ALLOW_PLAINTEXT_ARCHIVE=1`。生产须先完成 4.3b 的加密回填。
- **数据库角色 `guling_archiver`**：迁移 0017 以 `nologin` 创建（非超级用户、不能绕过 RLS）；只有它能写检查点、叶子、归档回执三张表并执行 `sessions_to_purge` / `purge_session`。本地由 `pnpm stack:up` 在迁移之后、该角色尚无口令时生成口令，只写入 secret 文件 `database_url_archiver`（不写 `.env`），以客户端计算的 SCRAM-SHA-256 校验值设置一次（明文不发送给数据库、不进日志），此后不改写；步骤 4.3a（规格 019）改由 OpenBao 静态角色接管并立即轮换。server 不持有该连接串。
- **审计签名密钥**：
  - 生成：`pnpm stack:up` 首次生成 Ed25519 密钥对到 `deploy/compose/.generated/secrets/audit_signing_key`（PKCS#8 PEM，只挂载给 archiver）与 `audit_public_keys`（公钥包，挂载给 server 与 archiver）；不存在才生成、永不覆盖。
  - **备份**：私钥文件是唯一副本，须离线备份；丢失后无法以同一 `kid` 继续签名，只能换新密钥（历史检查点仍可用公钥校验）。
  - **指纹登记**：`stack:up` 打印公钥指纹（SPKI DER 的 SHA-256，`kid` 为其前 16 个字符）；部署时登记到[合规登记](../08-compliance/README.md)，外部校验一律以登记的指纹为准，从不取自取证包或系统界面。控制台审计页"归档"区域显示指纹供核对。
  - **轮换**：先把新公钥加入 server 与 archiver 的 `audit_public_keys` 并登记新指纹，再换私钥；旧公钥永久保留在公钥包中（检查点按 `kid` 选公钥）。审计密钥不得与服务令牌密钥相同（两端都拒绝启动）。4.3a 起签名改由 OpenBao Transit。
- **归档桶**：
  - 本地由 `pnpm stack:up` 以 Admin 身份创建 `guling-audit-archive`：建桶时开启对象锁（`x-amz-bucket-object-lock-enabled: true`，同时开启版本控制），默认保留 COMPLIANCE 1 天（仅本地）。对象锁只能在建桶时开启。
  - 生产：同样在建桶时开启对象锁与版本控制，默认保留模式 COMPLIANCE、天数 ≥ 186；archiver 对每个对象另以 `AUDIT_ARCHIVE_RETENTION_DAYS`（默认 186，不得小于 186）写入 COMPLIANCE 保留截止。禁止删除非空桶。
  - archiver 的 S3 身份只限归档桶：Read、Write、List 与 `PutObjectRetention`、`GetObjectRetention`、`GetBucketObjectLockConfiguration`（实测仍不能缩短保留期、删除版本、删除桶或暂停版本控制）；没有 Admin。
  - 本地 SeaweedFS：`chrislusf/seaweedfs:4.53`（按摘要锁定），只接 internal 网络 `archive`，只有 S3 网关（8333）对网络开放；数据卷 `seaweed-archive`（以 1000:1000 运行；旧卷 `guling_seaweed` 不再使用，可 `docker volume rm guling_seaweed`）。
  - **生产存储建议**：SeaweedFS 的对象锁只在 S3 网关中检查，filer / master / volume、`weed shell` 与宿主卷文件都能绕过，宿主 root 或能拨动时钟者可让保留期提前到期（R24）。生产优先使用客户已有、经第三方验证的对象锁存储（如 MinIO、Ceph RGW），或另做离线 / 异地副本；适配器只依赖 S3 API，改 `ARCHIVE_S3_ENDPOINT` 即可。归档对象最高 L2、未加密，存储数据盘须加密。
- **离线锚定（建议）**：把每日检查点哈希（控制台"归档"区域或 `audit_checkpoints.hash`）抄送到客户已有的、与本系统不同管理员的系统中（如院内公文、另一管理域的日志）。系统本身不做外部锚定（不新增出域通道）。
- **dev-ports 只用于本地**：dev-ports 在 archive 网络上（172.30.50.80）只为宿主转发 S3 端口，供 `stack:up` 建桶与冒烟下载归档；生产拓扑不含 dev-ports。

**告警**（日志 `level: alert`，下一轮自动重试；日志不含行内容与密钥）：

| 事件 | 含义 | 处置 |
|---|---|---|
| `audit.checkpoint-failed` | 生成或写入检查点失败 | 查数据库连接、`guling_archiver` 口令、签名密钥；连续失败会导致归档滞后 |
| `audit.archive-failed` | 归档写入失败（S3 不可达、PUT 后 HEAD 的锁模式 / 保留截止 / 校验和不符，此时不写回执） | 查 SeaweedFS 与归档桶配置；下一轮重试 |
| `audit.worm-probe-failed` | 对象锁探针未通过（`step` 指出哪一步）：本轮不归档、不清理，检查点照常签名入库 | 核对桶的对象锁（COMPLIANCE）与版本控制、存储版本；不得以关闭探针绕过 |
| `audit.archive-mismatch` | 归档与数据库不一致（键已存在且不能采纳、多版本、`versionId` / ETag / 校验和不符、对象缺失、桶中有比数据库更新的检查点、叶子比对不符）：**该租户停止归档与清理**，绝不覆盖 | 按可能的篡改、回滚或检查点表截断调查（R25）；查明后以 `pnpm audit:ack --archive` 登记，archiver 以重发键写入重新生成的字节后恢复 |
| `audit.chain-broken` | 签名前增量校验发现断链（`head-mismatch` / `chain-mismatch` / `gap` / `signature` / `too-many-anomalies`）：已签名并归档 `broken` 检查点，此后每期携带，清理停止 | 以 `pnpm audit:verify --deep` 定位，按篡改或从备份恢复调查；查明后 `pnpm audit:ack --checkpoint` |
| `audit.archive-lagging` | 最新已归档检查点的截止时间落后超过 `AUDIT_ARCHIVE_MAX_LAG_DAYS`：控制台显示"归档滞后"，`purge_session` 拒绝清理 | 先处理导致滞后的上述告警 |
| `audit.break-acked` | archiver 发现新的确认 | 核对每条确认都有对应工单（登记者是数据库所有者，即 R14 的攻击者） |
| `session.purge-failed` | `purge_session` 异常，整体回滚（未删除、无审计） | 查数据库日志；下一轮重试 |
| `session.purge-mismatch` | 清理前重算该会话的段与叶子或窗口内检查点的根不符，未清理 | 按篡改调查（`pnpm audit:verify --deep`） |
| `session.purge-stalled` | 会话连续 7 天因 `pending`（待办或未终结写操作，含 `unknown`）、`review-pending`（紧急访问未结束或未审查）或 `not-covered` 不能清理（archiver 进程内计时，重启后重新计时） | 处理待办、核实 `unknown` 写操作、完成紧急访问审查；`not-covered` 多为会话异常未处置 |
| `archive.backfill-pending` | （`level: fatal`）明文载荷列仍在，archiver 拒绝启动 | 完成 4.3b 回填；本地开发见上"明文闸门" |

其他：`session.purge-skipped`（信息，每轮按原因码汇总未清理数，`acknowledged` 为有会话类确认的会话）、`archive.round`（每轮摘要）、`archive.plaintext-acknowledged`（警告，明文闸门被显式放行）。

**断点确认 `pnpm audit:ack`**（只用所有者连接：`DATABASE_URL_OWNER_FILE`，本地取 `.env` 的所有者口令；应用与 archiver 角色无写权限）：

```bash
pnpm audit:ack --tenant <租户代码> --checkpoint <序号> --code <原因码> --ticket <工单号>   # 断点：被确认的 broken 检查点，命令读取当前链头作为重新锚定点
pnpm audit:ack --tenant <租户代码> --session <会话标识> --code <原因码> --ticket <工单号>   # 会话异常：只接受最新检查点列为异常的会话，水位重置为其当前最大序号
pnpm audit:ack --tenant <租户代码> --archive <序号> --objects-file <文件> --code <原因码> --ticket <工单号>   # 归档不一致
```

- 原因码 `^[a-z][a-z0-9-]{2,40}$`（如 `restored-from-backup`、`false-positive`），工单号 `^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$`，不接受自由文本。
- `--objects-file`：JSON 数组 `[{ "key": …, "versionId": … }]`，列出告警所指的对象键与所见版本（所有者命令不持有 S3 凭据，版本号由存储管理员列出对象版本取得）；对账此后接受这些键与版本，archiver 以重发键 `<seq>-<part>-r<确认序号>.ndjson` 写入重新生成的字节。原版本与新版本都留在 WORM 中。
- 每条确认同事务写审计 `audit.break-acked`；下一检查点把它纳入 `acks` 并累加 `history`，无其他断点时恢复 `ok`。可见性：控制台"归档"区域、`pnpm audit:verify --deep` 与取证包校验工具都报告全部确认与累计历史；异常检查点仍在 WORM 中，跨越它的取证包校验仍返回非零。
- 有会话类确认的会话**永不清理**（其事件未全部被叶子覆盖）。

**深度校验 `pnpm audit:verify --deep [--tenant <租户代码>] [--archive-dir <目录>]`**（需要 `AUDIT_PUBLIC_KEYS_FILE`，本地默认取 `.generated/secrets/audit_public_keys`）：在全量复算之外校验全部检查点的签名、衔接与链头；由数据库叶子重算每个检查点的根与叶子数；对未清理会话重算全部段与叶子并检查段时间规则；报告"叶子有、行无"而没有 `session.purged` 审计的会话（篡改）；报告全部确认与累计历史。给出 `--archive-dir` 时与归档的叶子列表比对，否则提示"未与归档副本比对"。建议定期运行（只改写已覆盖会话事件的篡改要到这里或清理前重算才被发现，R14）。

**取证包导出与校验**：

- 导出：本租户审计员（不兼任租户管理员、不是平台管理员）在控制台审计页"导出取证包"，选检查点区间（默认创世到最新并附未签名尾部），填写案件编号（不得含个人信息）。口令由浏览器生成、只显示一次，服务端不保存。包 ≤ 64 MiB（超过 413，缩小区间）；每成员每小时 10 次、每租户同时 1 个、全局 2 个。导出写审计 `audit.forensic-exported`（含包 SHA-256，与响应头 `X-Guling-Package-Sha256` 一致），审计失败即 503 不返回包。取证前可先运行 `--once --cutoff now` 缩小未签名部分。
- 交付：**口令与包分开传递**（不同渠道、不同时间）；包离开系统后的保管由审计员负责。同时交付校验工具 `tools/forensics/src/verify.ts`（单文件，只依赖 Node ≥ 24 内置模块，可单独复制）及其 SHA-256（随版本写入发布说明），鉴定方核对工具哈希后使用。
- 校验：

  ```bash
  node verify.ts <包文件> --password-file <口令文件> --trust <指纹>[,<指纹>…] [--archive-dir <目录>] [--json]
  ```

  - `--trust` 的指纹**只取自合规登记**，不取自包内或系统界面。
  - `--archive-dir`：从归档桶下载的该租户全部对象（含全部版本），文件名为 `<seq>-<part>[-r<n>].<versionId>.ndjson`（键名末段在 `.ndjson` 前插入版本号；冒烟 `forensicCheck` 的下载方式可作参考）。工具逐字节比对包内检查点与归档，报告归档中更新的检查点与同一序号的多个正文。不给该参数时无法发现检查点表被截断（R25），工具如实提示。
  - 退出码：0 通过；1 不一致（输出第一处）或区间跨越 `broken` 检查点（即使已确认）；2 无法解密、格式错误或 Node 版本不符；3 有检查点的公钥未被信任；4 通过但含未签名尾部。迟签（签名延迟超过 26 小时）、截止间隔超过 26 小时与累计历史总是列出。

**会话保留期**：租户管理员在控制台租户设置页设置（186–3650 天或永不清理，默认永不清理）；首次设置与缩短 7 天后生效，审计员在"归档"区域可见待生效值与冷静期截止。**任一租户启用清理前，须取得法务对保留期的书面确认**（病历类数据的法定保存期限是否适用于古灵会话），作为上线前置条件并登记到[合规登记](../08-compliance/README.md)。清理只在 archiver 中、租户归档健康时进行，删除会话内容并写 `session.purged`；审计链、检查点与归档对象不删。内核侧会话副本不在清理范围内（R26）；没有诉讼保全（R27）。

## 密钥管理（OpenBao，规格 019，ADR-0024）

生产形态：raft 单节点（高可用随 8.3）、外部 TLS 1.3 监听 `172.30.10.73:8200`（证书由 OpenBao 自身 PKI 签发，90 天）、容器内监听 `127.0.0.1:8201`（只供引导与健康检查）、声明式文件审计设备（卷 `baoaudit`）。OpenBao 2.4 已移除 mlock：宿主须关闭或加密交换分区。该镜像构建未启用 PKCS#11 封装（T001），使用密码机解封须换用支持 PKCS#11 的构建（4.3c 评估）。

**初始化与解封仪式（生产）**：
- `bao operator init -key-shares=5 -key-threshold=3 -pgp-keys=<5 位保管人公钥> -root-token-pgp-key=<仪式负责人公钥>`：OpenBao 只输出以各保管人公钥加密的份额与根令牌；份额分人保管、与快照分开存放（介质与解封 SLA 由客户安全负责人确定，本文给出模板）。
- 引导：生产引导命令（经外部 TLS 监听运行，平台密钥以 `sys/tools/random` 在 OpenBao 内生成，不经过宿主）随 4.6 的部署工具交付（本步只实现本地引导 `pnpm stack:up`，偏离记入规格 019 设计）；完成后吊销根令牌，需要时 `bao operator generate-root`。
- 本地：`pnpm stack:up` 以 1/1 初始化，解封密钥与初始根令牌写入 `deploy/compose/.generated/openbao/`（0700 / 0600），重启后自动解封。
- 令牌与秘密值传给 `docker compose exec` 时只经标准输入或容器内 tmpfs 文件，从不进入命令行参数或环境变量。

**应急总闸只有封存**：发现入侵时执行 `docker compose exec openbao bao operator seal`（需运维令牌或根令牌）。server、data-plane、模型网关、archiver 在 10 秒内退出（`secrets.sealed`，`level: alert`），解封前起不来。**停止或删除 OpenBao 容器不是应急停止**：服务在 `SECRETS_MAX_STALENESS`（默认 300 秒）内继续使用已取得的值。

**运维令牌**：本地由根令牌临时签发 15 分钟 `guling-ops` 令牌（`pnpm secrets:*` 自动完成）；生产由运维以自己的 OpenBao 身份登录。`guling-ops` 不能改策略、挂载与 AppRole 角色定义（只在仪式中以根令牌修改）。

**轮换手册**（`pnpm secrets:*`）：

| 对象 | 命令 | 说明 |
|---|---|---|
| 数据库静态角色口令 | `pnpm secrets:rotate db-guling-app`（`-dataplane` / `-gateway` / `-archiver`） | 立即轮换；已有连接不断开，新连接读新口令（认证失败重读一次）；周期轮换生产 24 小时、本地 30 天 |
| 实例模型凭据签名密钥 | `pnpm secrets:rotate model-token` | Transit 新版本；新实例用新版本，旧实例照常 |
| 退役旧模型凭据版本 | `pnpm secrets:retire model-token --below <N>` | 仍有运行中（starting / ready / draining）实例的 `model_key_version < N` 时拒绝；需要数据库所有者凭据，**只在运维 / 迁移窗口内取出离线所有者凭据后执行**；60 秒内网关不再接受旧版本 |
| 检查点签名密钥 | `pnpm secrets:rotate audit-checkpoint`；`secrets:retire audit-checkpoint --below <N>` 只停止用旧版本签名 | 自动重启 server 与 archiver（启动时载入公钥集合）；旧公钥永久保留 |
| AppRole `secret_id` | `pnpm secrets:rotate approle-server`（`-data-plane` / `-model-gateway` / `-archiver`） | 签发新 `secret_id` → 按访问器销毁旧的 → 吊销该角色已签发的全部令牌 → 重建该服务 |
| 平台 KV 密钥 | `pnpm secrets:platform put <路径> <字段>`（标准输入），重启使用它的服务并确认后 `--destroy-old` | 实际上不可轮换：句柄主密钥（ADR-0019）、OIDC 主体密钥（换即全部 SSO 成员重新绑定） |
| 模型提供方密钥 | `pnpm secrets:model-key put --tenant <代码> --name <名称>`（从标准输入读入）；`delete` 销毁全部版本 | 写入后在控制台模型目录登记 `key_ref: openbao:kv/guling/<租户 id>/models/<名称>`；网关最多 5 分钟后使用新值；以 OpenBao 审计为准记录操作 |
| 证书 | `pnpm secrets:renew openbao | seaweedfs` | `pnpm stack:up` 在剩余不足 30 天时自动重签 |

**快照、托管与恢复演练**：`pnpm secrets:snapshot --out <目录>` 执行 raft 快照并输出 SHA-256；快照与解封份额分开离线托管。`pnpm secrets:restore-drill`（仅本地）：快照 → 销毁 `baodata` → 新起 OpenBao 恢复快照 → 以原解封密钥解封 → 重签证书、重新配置 → 之后运行 `pnpm stack:smoke`（句柄与 SSO 绑定照常）。备份措辞：生产以 OpenBao 快照 + 离线托管为备份；本地 `.env` 为托管副本（R19）。

**审计日志**：OpenBao 审计设备写 `baoaudit` 卷（值以 HMAC 记录）；`pnpm stack:up` 在文件 ≥ 100 MiB 时改名并 SIGHUP；本地保留 186 天，生产转存日志系统并保留 ≥ 186 天（NFR-CMP-002）。审计设备不可写时 OpenBao 拒绝请求（服务按"不可达"计入宽限期，超过上限退出）。

**数据库所有者凭据**：生产离线保管，只在迁移窗口以文件提供给 migrate（固定地址 172.30.10.15），窗口结束即删除。`pg_hba` 只允许所有者从 migrate、容器内套接字与（仅本地）dev-ports 连接。

**遗留文件的销毁（4.3a 之前的部署）**：升级后 `deploy/compose/.generated/secrets/` 中的 `audit_signing_key`（规格 018 的文件签名私钥，其公钥已迁入 `platform/archiver/legacy-audit-keys` 并永久保留）、`database_url_archiver`（已失效的 archiver 口令）不再挂载；确认 `pnpm stack:smoke` 通过、旧检查点可验证后，以安全删除工具删除（`pnpm stack:up` 只打印提示，不自动删除）。`database_url_app`、`model_token_key` 由 `stack:up` 自动删除（已失效）。`.env` 中的 `PG_APP_PASSWORD`、`MODEL_TOKEN_KEY`、`BAO_ROOT_TOKEN`、`GULING_TOKEN_SECRET` 已失效，可删除。

**宿主机开发模式**：`pnpm stack:dev-secrets` 以本地运维令牌读取当前数据库口令写入 `.generated/dev-secrets/`（0700）；服务以 `SECRETS_BACKEND=file GULING_ALLOW_FILE_SECRETS=1 SECRETS_DIR=<目录>` 运行（目录布局见 `packages/secrets/src/file.ts`）。测试与基准以所有者经 dev-ports 连接后切换到各服务角色（`options=-c role=…`）。

## 列级信封加密（规格 020，步骤 4.3b，ADR-0025）

### 命令

| 命令 | 作用 |
|---|---|
| `pnpm crypto:backfill status [--pending]` | 剩余明文行数（按列）；`--pending` 按租户列出未结束的待办与写操作**计数**（不含内容）；回填身份的状态 |
| `pnpm crypto:backfill prepare --until <时间> --ticket <工单号>` | 开启回填窗口（≤ 24 小时）：每个租户写审计 `crypto.backfill-window`、`guling_backfill` 改为 `LOGIN`、`pg_hba` 包含文件写入该角色一行并重载、写策略与 AppRole `guling-backfill`（地址 172.30.10.16/32，`secret_id_ttl 24h`、`secret_id_num_uses 3`、`token_ttl 1h`、`token_max_ttl 24h`）、数据库引擎 `allowed_roles` 加入静态角色（创建即轮换）、引导文件 0400；任一步失败即全部撤销并删除文件 |
| `pnpm crypto:backfill prepare --extend --ticket <工单号>` | 每次延长 24 小时并签发新 `secret_id`（旧的按访问器销毁），累计不超过开启后 7 天；到达上限须 `finish`（或 `abort`）后重新 `prepare` |
| `pnpm crypto:backfill run` | 以一次性身份运行回填容器；退出码 0 完成、1 错误或自检失败（同时销毁 `secret_id`）、2 参数或环境不允许、3 仍有未结束的待办或写操作（系统保持回填窗口模式：server、data-plane 运行，archiver 停止） |
| `pnpm crypto:backfill finish --ticket …` / `abort --ticket …` | 撤销身份：移出 `allowed_roles`、删除静态角色、AppRole（含全部 `secret_id`）与策略、删除引导文件、`NOLOGIN`、清空 `pg_hba` 行并重载、关闭窗口（每个租户写审计）。`finish` 在任何明文行剩余时拒绝 |
| （已删除）句柄映射回填子命令 | 步骤 4.3c 删除（规格 021 T001）。**发布说明**：4.3b 之前的数据卷须先以 4.3b 版本执行 `pnpm stack:up`（回填并执行迁移 0020），再升级到 4.3c 及以后版本；本版本的 `pnpm stack:up` 在 0019 之后发现明文即拒绝启动 |
| `pnpm secrets:rotate tenant-kek --tenant <代码> [--purpose columns\|handles]` | 租户 KEK 新版本；之后新建的 DEK 以新版本包装 |
| `pnpm crypto:rewrap --tenant <代码> \| --all [--purpose …]` | 运维令牌 Transit `rewrap`，所有者经 `ops_dek_rewrap` 比较并替换，旧包装写入 `tenant_data_key_wraps`，审计 `crypto.dek-rewrapped` |
| `pnpm crypto:verify-keys --tenant <代码> \| --all [--wait]` | 各系列已被服务核验（解包并核对 KCV）的行数；`--wait` 等到全部完成（超时非零） |
| `pnpm secrets:retire tenant-kek --tenant <代码> --purpose … --below <N>` | 仍有 `kek_version < N` 或未核验的行即拒绝；否则 `min_decryption_version = N`。**退役前先做一次 OpenBao 快照** |
| `pnpm crypto:rotate-dek --tenant <代码> [--purpose …]` | 退役当前 DEK 版本；写入方随后创建新版本 |
| `pnpm crypto:residue-drill seed \| verify` | 本地明文残留演练（阳性对照、`VACUUM FULL` 后数据文件 0 次、`pg_wal` 次数如实记录） |

`secret_id_ttl` 并不精确（过期后到 OpenBao 清理任务运行前仍可登录，实测约 40–60 秒），因此 `finish` / `abort` / 失败路径一律按访问器销毁 `secret_id`；身份的实际期限按"TTL + 约 1 分钟"计。

### 生产回填仪式（存量数据卷）

1. **先排空**：`pnpm crypto:backfill status --pending`，通知租户管理员处理未结束的待办；未结束的写操作到达终态或由既有清扫对账为 `unknown`。
2. 停止 archiver；`migrate --to 0019`；只启动 server 与 data-plane（维护任务为每个租户建好两个系列的 DEK）。
3. 句柄子命令；`crypto:backfill prepare`（根令牌与离线所有者凭据）→ `run`（退出码 3：排空后重跑）→ `finish`。
4. 停止 server 与 data-plane；迁移 0020（停机，见下）；启动全部服务；明文残留处置。
5. 已被 v1 叶子覆盖的会话事件在生产中**一律拒绝**回填；`--allow-covered` 只在 `NODE_ENV` 明确为 development / test、`GULING_ALLOW_COVERED_BACKFILL=1` 且给出 `--ticket` 时生效（非生产数据卷，这些会话随后不能被清理）。

**0020 的停机**：计数扫描、8 个必填密文列的 `VALIDATE`、长度约束的 `VALIDATE` 与 `analyze` 各为一次全表扫描，停机时间与表大小成正比；按规格 020 T001 在合成大表上的测量估算（见规格 020 设计"待决问题"第 1 条的实测记录），先在预生产以同等数据量演练。

### server 被攻破后的处置手册

1. 封存或吊销 server 的 AppRole，重建主机；
2. 对每个租户：`secrets:rotate tenant-kek` → `crypto:rewrap` → `crypto:verify-keys --wait` → OpenBao 快照 → `secrets:retire tenant-kek --below <新版本>` → `crypto:rotate-dek`；
3. 检查最新检查点中的 `dek-unaudited` 断点；
4. 如实记录：攻击期间 server 能解包的列 DEK 所加密的历史数据不可补救；句柄系列不受影响（server 对句柄 KEK 没有解密能力）。

### 明文残留处置与记录

回填完成、0020 执行后：对 `sessions`、`session_events`、`approvals`、`tool_writes`、`space_grants`、`break_glass`、`entity_handles` 执行 `VACUUM FULL`（大表可用 `pg_repack`）；`CHECKPOINT`；`select pg_switch_wal()`。另须覆盖：流复制备库（同样重写或从 0020 之后的基础备份重建）、PITR 基础备份与归档 WAL（按保留期销毁）、文件系统释放的块（依赖数据盘加密，否则覆写空闲空间）、语句与慢查询日志（`log_statement`、`log_min_duration_statement`、`auto_explain` 的历史输出）。登记模板：执行人、日期、最后一份含明文的备份与 WAL 的到期日；此前 R12 记为"新数据与在线数据已消除"。

**快照时机**：新建租户、KEK 轮换与重新包装之后尽快做 OpenBao 快照；退役 KEK 版本之前必须快照（恢复到更早的快照会使之后创建的 KEK 不可用）。

### 告警

| 告警 | 含义与处置 |
|---|---|
| `crypto.unavailable` | Transit 拒绝或不可达且缓存未命中：读写 503，排查 OpenBao |
| `crypto.dek-unavailable` | 没有可用 DEK 版本（data-plane 不创建列 DEK：检查 server 的维护任务） |
| `crypto.integrity-failed`、`handle.integrity-failed` | 密文认证、KCV、算法或句柄 HMAC 不符：按安全事件处理（只含租户、表、列、行键与原因码） |
| `crypto.dek-mismatch` | 检查点 DEK 核对发现断点（替换、缺失、版本缺口、无审计的新版本）；核实后以 `pnpm audit:ack --dek <purpose>:<版本>` 重新确立基线 |
| `crypto.dek-create-failed`、`crypto.dek-churn` | DEK 创建失败（维护任务每 10 分钟重试）；24 小时内同系列新建超过 3 个版本 |
| `crypto.backfill-identity-outside-window` | 窗口外可登录的 `guling_backfill` 或其 `pg_hba` 行：立即 `abort` 并调查 |
| `archive.backfill-pending` | 明文列仍存在，archiver 拒绝启动（`GULING_ALLOW_PLAINTEXT_ARCHIVE` 只在 development / test 生效） |
| `session.event-truncated` | 会话事件载荷超过 1 MiB 被截断（工具事件为 alert） |
| `session.event-lost` | 本轮某个事件无法加密或写入：本轮已取消、会话已中断 |

## Agent 工厂（preset，规格 036，步骤 6.2）

- **说明不是安全边界**（R99）：工具、数据访问、出域与写操作都在模型之外控制；安全上必需的规则不要只写在租户 / 空间说明或 preset 说明里。
- **启用 Agent 工厂前的检查**（T015，发布任务）：在生产部署使用的编排模型上重跑 E1(f) 的 C2 条件（`experiments/presets-6.2/e1f-conflicts.ts`，只用合成样本；模型不出域时才在宿主运行，云端模型须经出域网关且由租户管理员批准），记录 preset 胜出率并写入 R99；比例明显高于 27.1% 时由租户管理员决定是否在该部署启用。
- **停用 preset 与结束会话**：控制台"Agent 审核"→ 已发布的 agent → 填写原因、勾选"同时结束使用中的会话"→ 停用（`POST /api/spaces/{spaceId}/presets/{presetId}/retire`）。提交后立即关闭使用它的会话；server 清扫器每 60 秒（启动时先跑一次）兜底关闭 `end_sessions_requested` 的 preset 的会话。停用不可撤销，重新上线须以新草稿提交审核。
- **试跑池**：试跑会话只在非生产运行时宿主 `runtime-dsh-np` 的实例（`kernel_instances.trial = true`）上运行，见下节"连接器插件"；没有配置非生产宿主时试跑一律 503 `trial-unavailable`。实例空闲即停止并删除其目录。
- **告警**：`preset.over-budget`（链上说明超过内核预算减余量：精简空间 / 租户说明或 preset）、`preset.render-blocked`（已发布说明未通过当前规则：停用或另发版本）、`preset.layer-mismatch`（同级目录中的说明文件与杂凑不符：检查工作目录卷）、`preset.retire-sweep-failed`、`tool.identity-mismatch`（实例与会话种类不一致：按实例失陷处置）。

## 个人实例与个人运行时宿主（规格 039，步骤 9.1）

- **形态**：交互会话一律在本成员、本空间、本用途的个人实例上（每个实例一个长驻 gVisor 沙箱，`runtime-dsh-p1` / `p2`），没有个人宿主时 503 `personal-unavailable`，不回退到共享实例。试跑会话仍在非生产宿主。本地 compose 以 `PERSONAL_ALLOW_DEV_FORM=1` 接受开发形态（Docker Desktop 没有用户命名空间、Yama 与 `nsdelegate`，每次启动告警 `personal.dev-form-allowed`）；生产形态的前提见 ADR-0044"生产与 Linux 前提"。
- **租户设置**：控制台（或 `PUT /api/admin/tenant/personal-instances`）设置每租户上限（缺省 `PERSONAL_TENANT_MAX_DEFAULT` 8）、每成员上限（3）、空闲停止分钟（30）与数据配额（缺省 `PERSONAL_DISK_QUOTA_MIB_DEFAULT` 2048，开发形态由宿主截到 512）。修改写审计 `tenant.personal-settings-changed`。
- **空闲与保留数据**：每 60 s 空闲循环停止没有回合、空闲达时长的实例（数据保留在宿主的 tmpfs，下次同键会话冷启动复用）；组合变化的实例在没有回合时以新参数重启。宿主数据预算（`HOST_DATA_BUDGET_MIB`）不足时按 LRU 驱逐同租户的保留数据（审计 `instance.data-evicted`，会话中断）。会话行全部被保留期清理删除后，实例数据随之删除。宿主重启、为他租户回收都会丢失其上的保留数据（R109）。
- **固定与回收**：宿主按租户固定（`runtime_host_pins`），换租户必须先回收（`POST /host/recycle`，宿主进程退出、容器以码 70 重启、监督进程确认新实例且干净），每次启动都轮换标注密钥。回收前 `personal_host_release` 把原租户实例标为停止、数据不保留。
- **证书与密钥**：开发 CA 与宿主 / 上游证书在 `deploy/compose/.generated/personal-tls/`（有效期 1 年，删除该目录后 `pnpm stack:up` 重新生成即轮换）；每个宿主的密钥（`.env` 本地保管副本，播种到 OpenBao `platform/server/runtime-host-p/<宿主 id>`）只由启动器读取，读取后以空 tmpfs 覆盖密钥目录。Valkey 的 `stamp` 用户（`VALKEY_STAMP_PASSWORD`）只能 `SET stamp:*`；Valkey 重启会丢失随机数（R110：生产须开启持久化或按宿主固定上游副本）。
- **新增环境变量**：`RUNTIME_HOSTS_PERSONAL`、`RUNTIME_HOST_SUPERVISOR_PERSONAL`、`PERSONAL_HOSTS_MANIFEST`、`PERSONAL_START_TIMEOUT_MS`、`PERSONAL_TENANT_MAX_DEFAULT`、`PERSONAL_DISK_QUOTA_MIB_DEFAULT`、`PERSONAL_ALLOW_DEV_FORM`（server）；`MODEL_GATEWAY_HOSTS_P`、`MODEL_GATEWAY_PORT_P`、`MCP_HOSTS_P`、`MCP_PORT_P`、`PERSONAL_HOSTS`、`PERSONAL_TLS_{CA,CERT,KEY}_FILE`、`VALKEY_URL`、`VALKEY_STAMP_PASSWORD[_FILE]`（模型网关、数据平面）；个人宿主容器的变量。缺省值、范围与启动失败行为见下文"配置项"。
- **多副本**：启动时的 `clear_all_turn_markers` 清除全部租户的回合标记，只适用于单个 server 进程；运行多个 server 副本之前必须重新设计（随 7.1）。
- **检查**：`pnpm runtime-personal:image:check`（真实 runsc 上的宿主与沙箱镜像检查）、冒烟 `personalHostCheck` / `personalNetworkProbe` / `valkeyStampAcl` / `personalHostManifest`、红队 `pnpm test:isolation`（需 `COMPOSE_PROFILES=isolation pnpm stack:up`，见 `e2e/personal/redteam.isolation.test.ts`）、基准 `pnpm bench:personal`。
- **告警**：`relay.refusal-alert`（单实例 1 分钟内拒绝 ≥ 20 次或走私类原因）、`model.stamp-rejected` / `tool.stamp-rejected`、`runtime.personal-host-restarted`、`launcher.residue`（宿主转入排空）、`instance.idle-stop-audit-failed`。

## 个人实例能力与 profile 准备（规格 040，步骤 9.2）

- **组合**：个人实例以 `personal` 能力集运行（本地终端、文件、skill、子 agent、工作流）；空间配置"本地工具"关闭时为 `personal-no-local-tools`（恰好禁用 9 行）。每次组合变化（插件集、内核版本）先在准备沙箱中准备新一代 profile，再在无网络的核对沙箱中以 `dsh --dump-config` 核对行清单，通过后才启动；实例接口报告 `capabilityPolicy`、`profileGeneration`、`lastPreparation`、`pendingRebuild`。
- **准备失败的排查**：建会话返回 503 `profile-preparation-failed`，消息带失败步骤（安装 / 一致性核对 / 包来源核对 / 超时）；`profile_preparations` 记录 `outcome`（`ok` / `failed` / `refused` / `timeout`）与 `failure_code`：`prepare-failed`（准备命令非零退出，含 `engines` 不符）、`verify-failed` / `verify-timeout` / `row-mismatch`（核对）、`build-not-approved`（取得的包含安装脚本）、`not-traceable`（取得的包不在视图中）、`reference-missing`（归档缺该内核版本的参考行）、`timeout`、`workspace-op-failed` / `quarantine-fallback-failed`（重建时的工作区隔离）、`mount-type-mismatch`、`plugin-set-unavailable`、`host-error`（宿主或审计不可用；放置错误另走重新放置）；审计 `profile.preparation-failed`，记录无法更新时告警 `profile.preparation-record-failed`。准备失败时实例停止并保留成员数据，5 分钟内同一实例不再尝试（容量拒绝不退避）；宿主日志中 `/instances/{id}/prepare` 的告警给出启动器错误码。
- **重建与隔离目录**：移除曾经可执行的插件、核对失败、`mount-type-mismatch` 时重建（`DSH_HOME`、HOME 清空，工作区的可执行位置移入 `.guling-quarantine-<时间>/`，`.git/config` 只留允许清单中的键），审计 `instance.rebuilt` 与 `workspace.quarantined`，进行中的会话被中断并通知。隔离目录由成员自行检查后删除。
- **工作区导出 / 重置**：成员 `GET /api/me/instances/{id}/workspace/export`（tar，≤ 64 MiB）与 `POST …/workspace/reset`；管理员只能重置（先写审计并通知成员），不能导出。
- **夹具（只在开发形态）**：`pnpm plugin-fixtures:build --check` 在 `stack:up` 前自动运行，产物在 `deploy/compose/.generated/plugin-fixtures/{default,isolation}/`；夹具指派写在 `deploy/compose/.generated/plugin-fixtures/assignments.json`（`[{ tenantId, memberId?, spaceId?, purpose?, fixtures: [...] }]`）。server、数据平面与包源只在 `PLUGIN_FIXTURES_ENABLED=1` 且为显式开发形态时启用夹具；改了夹具源码后运行 `pnpm plugin-fixtures:build --write`（参考准备在运行时镜像的一次性容器中进行）。
- **新增环境变量**：`PLUGIN_FIXTURES_ENABLED`、`PLUGIN_FIXTURE_ASSIGNMENTS_FILE`、`PLUGIN_FIXTURE_MANIFEST`、`PERSONAL_PREPARE_TIMEOUT_MS`（server、数据平面）；`MODEL_TURN_GRACE_SECONDS`（模型网关，缺省 30，回合外 409 `outside-turn`）；包源 `PACKAGE_SOURCE_HOSTS`、`PACKAGE_SOURCE_PROFILE`；个人宿主 `RELAY_UPSTREAM_PKG`。
- **口令**：包源数据库角色 `guling_pkgsrc` 的口令由 `pnpm stack:up` 生成（`PG_PKGSRC_PASSWORD`），以客户端计算的 SCRAM 校验值写入数据库，不经 OpenBao。
- **夹具开关**：server 与数据平面需 `PLUGIN_FIXTURES_ENABLED=1`、`PERSONAL_ALLOW_DEV_FORM=1`，`NODE_ENV=production` 下另需开发构建标记 `GULING_DEV_BUILD=1`（生产部署从不设置）；包源需 `PLUGIN_FIXTURES_ENABLED=1`、`PERSONAL_ALLOW_DEV_FORM=1` 且不能是 `NODE_ENV=production`；非空夹具插件集只在放置宿主报告开发形态时可用。
- **检查**：冒烟 `packageSourceProbe`、`personalCompositionCheck`、`pluginFixturesGuard`；隔离测试 `apps/server/test/personal-capabilities.isolation.test.ts`、`kernel-permissions.isolation.test.ts`、`apps/data-plane/test/personal-context.isolation.test.ts`、`e2e/personal/preparation.isolation.test.ts`、`redteam-plugins.isolation.test.ts`、`compat.isolation.test.ts`；工作台 `e2e/browser/kernel-permission.spec.ts`；镜像检查 `pnpm runtime-personal:image:check`；`pnpm bench:personal` 的 `prepareChangeP95Ms`；基础行生成器 `pnpm kernel:base-rows <版本>`。

## 连接器插件与非生产运行时宿主（规格 038，步骤 6.4）

- **开发者路径**：`pnpm plugin:new <名称>` → 编写 → `pnpm plugin:try <目录> <工具> '<JSON 参数>'` → `pnpm plugin:pack <目录>` → 工作台"Agent 工厂 → 插件"上传 `.gplugin.json` → 检查 → 开始试跑 → 声明并提交；控制台"插件"由非作者的空间负责人审阅全部源码后批准（空间没有其他在职负责人时由租户管理员兜底，审核人从不是作者）。批准后在角色白名单中写入 `<插件名>_<工具名>`，成员会话才能调用。
- **生产类别**：`PLUGIN_PRODUCTION_CLASS` 缺省 `disabled`，T001b（Linux 主机上 `userns-remap`、Yama `ptrace_scope = 1` 的实测）通过前不启用；已批准插件在控制台显示"等待上线"（`production-class-disabled`）。生产形态（`NODE_ENV=production`）要求安装前检查确认 `userns-remap` 与 `ptrace_scope = 1` 后设置 `PLUGIN_HOST_PRECONDITIONS=verified`，否则全部插件停用（含试跑）。本地 compose 以 `GULING_ALLOW_DEV_PLUGIN_HOST=1` 显式接受开发形态（R102，只承载合成数据，每次启动告警 `plugin.dev-host-allowed`）。
- **runsc 与镜像**：`runsc` 由运行器镜像内置（签名 apt 仓库、锁定指纹与 `.deb` 的 SHA-512，见 `apps/plugin-runner/image/gvisor.lock.json`），宿主不需要安装；`pnpm plugin-runner:image:check` 以真实 `runsc` 运行镜像测试（沙箱根清单、只读编译缓存、`choom` 的 `oom_score_adj`、`seccomp-canary`），升级 gVisor 与发布前运行。
- **嵌套 cgroup 委派**：运行容器 `cgroup: private`，运行器启动时把 `/sys/fs/cgroup` 重新挂载为可写、把自身移入叶子 `runner/` 并为每次调用建子 cgroup；做不到即 `/state.sandbox = 'unavailable'`，`stack:up` 打印原因，插件停用。Docker Desktop 的 cgroup2 没有 `nsdelegate`：试跑运行容器以 `RUNNER_CGROUP_ROOT_LIMITS=supervised` 运行，容器上限由监督进程 `limitsMatch` 在每次调用后核对（R102）；生产运行容器始终 `strict`。
- **控制密钥**：`stack:up` 在 `deploy/compose/.generated/plugin-runner/` 生成每个运行容器一份控制密钥与每个监督进程一份密钥（目录 0700、属主为执行者，文件 0444；不符即拒绝继续），并播种到 OpenBao（`platform/server/plugin-runner/<id>`、`platform/server/plugin-supervisor/<id>`、`platform/data-plane/plugin-supervisor/<id>`）。compose 的文件 secret 不能保证 uid 0、0400（E1 (c)），运行器以 `RUNNER_KEY_CHECK=shape` 检查形态；Kubernetes 缺省 `strict`（4.6）。机密性靠结构：沙箱根不含 `/run/secrets`（R95、R102）。
- **`stack:reset`**：删除栈之后，用运行器镜像的一次性容器 `rmdir` 本项目遗留的空 slice（`guling-plugin-{t1,t2,p1,p2}.slice`、`guling-runtime-np.slice`），不处理其他前缀。
- **监督进程与处置**：`plugin.runner-anomaly`（原因 `residue`、`instance-changed`、`recycle-unobserved`、`evict-unconfirmed`、`supervisor-unreachable`）表示运行容器未按预期重启或有残留：该运行容器移出池，直到运维检查容器与监督进程日志、重启 server（启动时回收全部试跑分配）为止。监督进程不可达即该运行容器不可用；全部不可用时插件 503 `plugins-unavailable`。
- **非生产宿主按租户固定**：其他租户的试跑在宿主仍有实例时 503 `trial-unavailable`；宿主空闲时 server 调 `POST /host/recycle`，由 `runtime-dsh-np-sup` 观察到实例改变且只剩基线进程后才换租户（R92）。
- **容量**：试跑运行容器 2 × 768m、非生产宿主 2g；`stack:up` 在 Docker 内存低于各项上限之和时告警（R93）。
- **暂停与停用**：生产插件 10 分钟内重新加载 ≥ 3 次自动暂停（`plugin.suspended`，原因 `reload-limit`），控制台"插件"可重新启用；停用即移出目录、回收运行容器并关闭绑定它的试跑会话。
- **误入真实数据**（R97）：停用该插件（版本不可变）；由平台管理员按事件流程在数据库中清除相应草稿与版本行，审计中只有杂凑与长度。
- **故障注入**：`pnpm stack:fault`（约 15 分钟，会重启容器；不放进冒烟）。
- **新环境变量**：server `PLUGINS_ENABLED`、`PLUGIN_RUNNERS`、`PLUGIN_SUPERVISORS`、`PLUGIN_SUPERVISOR_GID`、`PLUGIN_PRODUCTION_CLASS`、`PLUGIN_TRIAL_IDLE_MINUTES`、`PLUGIN_HOST_PRECONDITIONS`、`GULING_ALLOW_DEV_PLUGIN_HOST`、`RUNTIME_HOSTS_NONPROD`、`MODEL_GATEWAY_URL_NONPROD`、`TOOL_BUS_URL_NONPROD`、`RUNTIME_HOST_SUPERVISOR_NONPROD`、`RUNTIME_LAUNCH_TIMEOUT_MS`、`NONPROD_CRASH_COOLDOWN_MINUTES`；data-plane `MCP_HOST_NP`、`PLUGIN_RUNNERS`、`PLUGIN_SUPERVISORS`；模型网关 `MODEL_GATEWAY_HOST_NP`；runtime-host `HOST_CLASS`（必填）、`INSTANCE_MAX_RSS_MB`、`INSTANCE_MAX_STDOUT_BYTES_PER_SEC`；运行器 `RUNNER_CLASS`、`RUNNER_ID`、`RUNNER_KEY_CHECK`、`RUNNER_CGROUP_ROOT_LIMITS`；监督进程 `SUP_MODE`、`SUP_BASELINE`、`SUP_EXPECT_*`。

## 数据湖连接器（规格 027，步骤 4.8，ADR-0032）

- **服务**：`connector-lake`（单副本；网络 `connectors` .41、`lake` .20、`connsecrets` .20）；本地另有合成数据湖 `lake-synthetic`（只在 `lake`，只含合成数据，`pnpm stack:reset` 后按种子重建）。
- **配置**：`LAKE_SOURCES`（主机、库、`svc_<数据集>`、每个数据集自己的 L1 / L2 / L3 角色、TLS；非合成数据源必须 TLS 1.3 并校验主机名）、`LAKE_TENANTS`（租户 → 数据源 + 行级范围模式；非合成数据源只能 `none`、只绑定一个租户）、`LAKE_CATALOG_FILE`（视图目录，带 `revision`）。`LAKE_ALLOW_SYNTHETIC=1` 只在本地 compose；生产出现合成数据源或通配绑定 `*` 即拒绝启动。data-plane 的 `CONNECTORS` 中 `lake` 写死 `statistical: true` 与 `l0Tools: ["icd_lookup"]`；data-plane 拒绝启动的情形：`lake` 缺少这两项、或任何其他名称的条目指向 `lake` 的 URL 主机（数据湖连接器只能以 `lake` 登记，不得以别名再登记一次）；统计型连接器的写工具不收录。
- **口令**：只在 OpenBao `platform/connector-lake/sources/<数据源>`（字段 `L1`、`L2`、`L3?`）。写入：`pnpm secrets:lake-source put <数据源>`，从标准输入读入 JSON `{"L1":"…","L2":"…","L3":"…"}`（交互输入时先 `stty -echo`，或从只读文件重定向 `< 文件`，不要写在命令行或 shell 历史中；命令不回显）；查看版本：`pnpm secrets:lake-source show-version <数据源>`。`connector-lake` 的 AppRole 绑定 `172.30.71.20/32`、策略只读自己的前缀，经 OpenBao 在 `connsecrets` 上的专用监听（`172.30.71.73:8200`，证书 SAN 含该地址）取得。OpenBao 2.4 的监听不能按路径限制：未认证端点在专用监听同样可达，审计设备记录调用，告警随 4.7（R50）。
- **授权自检**：启动与每 10 分钟以每个角色核对（超级用户 / `BYPASSRLS`、任何角色成员关系、库级 `CREATE` / `TEMP`、写类权限、他 schema 的 `USAGE`、`dblink` / `postgres_fdw` / `file_fdw`、列级 `SELECT` 与目录一致）。不一致即停用该数据源（调用返回"数据湖数据源已停用"，首次调用时告警 `lake.source-disabled`），一致后自动恢复。处置：按连接器日志 `lake.source-check-failed` 的 `problems` 修正数据湖侧授权，不要放宽目录。
- **目录变更**：数据湖方维护视图、列分级与各数据集角色的列级授权；古灵部署方维护目录文件。修改须经数据治理签认与安全审查并提升 `revision`。
- **统计查询的拒绝**：连接器小时预算（每会话 100 / 每成员 300 次，过窄 5 次暂停聚合 60 分钟，重启清零）；数据库每日上限（每成员 300、每租户 5000、过窄 10 次暂停当天聚合；表 `connector_usage`，保留 31 天）。过窄计数写入失败时该成员的聚合暂停直至计数写入成功；该暂停只在 data-plane 进程内存中（重启即丢失），暂停集合满时一律拒绝聚合并告警 `pep.narrow-pause-full`（重启 data-plane 前先确认数据库计数可写）。告警 `lake-narrow-burst`（同一成员 10 分钟内过窄 ≥ 5 次）。4.7 之前 `guling_lake_*` 指标只在 data-plane 进程内。
- **与数据插件的边界**：见 [data-plugins.md](data-plugins.md)"数据湖服务视图与数据插件的边界"（允许清单检查表第 2 项，R163）。

## 密码套件（规格 021，步骤 4.3c 第一部分，ADR-0026）

- **只支持 `intl`**：`GULING_CRYPTO` 缺省为 `intl`。第一部分只交付国密原语、带算法标识的格式、迁移 0032（国密模式）与 0033（审计摘要改为租户 HMAC、旧前缀凭据限定、外部自由文本列改标 L2）、`CryptoProvider` 与软件提供方、离线校验工具的国密路径与各适配器，均有单元测试，但**不可选用**：`GULING_CRYPTO=sm` 时 server、archiver、data-plane、模型网关、连接器、migrate、个人 / 创作 / 入库宿主（含中继）与启动器、包源、插件运行器、数据插件运行器与 `pnpm stack:up` 在读取任何密钥、建立任何监听、构建任何镜像之前以 `crypto.sm-not-enabled`（"国密模式尚未启用（4.3c 第二部分）"）拒绝启动。单向切换 `crypto:switch-sm`、`sm` 新装与国密模式的运维手册随第二部分交付。
- **平台记录**：`stack:up` 在迁移之后调用 `crypto_suite_init('intl')`（已有数据卷上为空操作）；服务启动时核对平台记录，运行中每 60 秒复读，不一致即退出（`crypto.suite-mismatch`）。
- **策略**：intl 策略集已包含软件提供方的 KV 路径（`platform/data/server/kek-sm/…`、`hmac-sm/…`、`data-plane/kek-sm/…`、网关 `platform/data/model-gateway/*` 只读）；`deploy/compose/openbao/policies/sm/` 为第二部分切换时应用的删减版，本地栈不应用。
- **新命令**（第二部分前不在常规运维中使用）：`pnpm secrets:init-sm`（写 SM2 密钥与各公钥副本，幂等）、`secrets:rotate tenant-kek-sm | instruction-hmac-sm | model-token-sm2 | checkpoint-sm2`（版本路径只写一次；`v<N+1>` 已存在即中止并告警 `crypto.kek-version-conflict`）、`secrets:retire tenant-kek-sm | model-token-sm2`（以 KV `destroy` 销毁旧版本）、`pnpm crypto:legacy-report`（剩余 scrypt 口令、sha256 主体绑定、alg 1 DEK、方案 1 租户的计数）。`secrets:retire model-token` 只计 `model_key_alg = 'ed25519'` 的运行中实例。

## 本地模型监督、出域复核与后端按名称（规格 022，步骤 4.4，ADR-0027）

- **后端配置** `MODEL_BACKENDS_FILE`（JSON，server 与模型网关挂载同一文件；取代 `BACKENDS`，出现 `BACKENDS` 即拒绝启动）：`{ "<名称>": { "kind": "openai-compatible" | "ollama" | "sim", "url", "egress", "auth": "none" | "tenant" | "platform", "caFile"? } }`，名称 `^[a-z][a-z0-9-]{1,31}$`、至多 16 个。`egress` 必填（部署事实）；`ollama` / `sim` 必须 `egress: false`；生产中出域或带密钥的后端必须 https（本地 compose 以 `GULING_ALLOW_SIM_MODEL=1` 标识，放宽此项）。`auth: platform` 的密钥由 `pnpm secrets:platform put model-gateway/backends/<名称> api_key` 写入 OpenBao，网关启动时读取，读取失败即拒绝启动；目录项带 `key_ref` 时两种来源不混用（503 `key_unavailable`）。
- **域内地址**：`egress: false` 的后端只能解析到环回或私有地址（主机名在 `IN_DOMAIN_HOSTS` 中时另允许 100.64/10）；链路本地（含云元数据地址）、未指定与公网地址一律拒绝启动。每次连接重新解析并只用校验过的地址。
- **`egress: false` 的含义（原型期 P0-1 安全审查 L2）**：表示**模型权重在本域内运行**（本单位机房或专有部署的推理服务），**绝不是**把请求转发到云端 API 的中继或代理。只限域内的实例（创作实例、带数据插件的个人实例）会直接使用两层都声明在域内的目录模型（规格 043 修订 2026-11-23），所以登记带密钥的域内后端（`kind: openai-compatible`、`egress: false`、`auth: tenant | platform`，例如用户提供的 Qwen 推理地址）时，运维**必须先确认**该地址背后的推理服务部署在域内、不再向域外转发，并把确认人与日期记入变更记录；无法确认的一律按出域登记（`egress: true`，经 EgressGuard 与监督复核）。
- **监督模型** `SUPERVISOR`（必填）：`{ "backend", "model", "concurrency"?, "callTimeoutMs"? }`，后端必须域内；生产拒绝 `sim`，且须 https + `caFile`。`SUPERVISOR_EGRESS_DEADLINE_MS`（缺省 5000，含排队）、`SUPERVISOR_TOOL_DEADLINE_MS`（缺省 15000）、`EGRESS_SCAN_WORKERS`（缺省 2）。哨兵种子在 OpenBao `platform/model-gateway/canary-seed#seed`（安装时由引导生成，缺失即拒绝启动）。
- **内部复核接口**：`MODEL_GATEWAY_INTERNAL_HOST` / `MODEL_GATEWAY_INTERNAL_PORT`（compose `172.30.10.60:8094`，只在 app 网络地址）；data-plane 与 server 以 `MODEL_GATEWAY_REVIEW_URL` 访问（data-plane 在生产必填）。对端公钥在 OpenBao `platform/model-gateway/peer-public-keys`（`ed25519` / `serverEd25519`，国密另有 `sm2` / `serverSm2`），轮换 data-plane 或 server 的服务令牌密钥后运行 `pnpm secrets:peer-keys model-gateway`，网关 60 秒内重新读取。
- **本地栈**：缺省为脚本化监督（sim-model 的 `sim-supervisor`，与网关共用 `.env` 的 `SUPERVISOR_CANARY_SEED`）；`GULING_SUPERVISOR=ollama pnpm stack:up` 改用宿主 Ollama `qwen2.5:7b`（`ollama-host`，`host.docker.internal`）。
- **更换监督模型**：先在部署环境中运行 `pnpm bench:supervisor`（真实模型；作者集门槛、哨兵漏答率 ≤ 1%），结果记入进展日志后再改 `SUPERVISOR`；生产推理硬件与生产监督模型的验证见 external-verification。
- **基准**：`pnpm bench:egress`（NFR-PERF-003；个人监听的测试宿主只经 `tools/stack/src/bench-egress.ts` 以运维连接调用 `ops_bench_host_pin` 登记，server 没有任何测试宿主登记路由）；`BENCH_SCENARIO=adversarial` 测出域规则对抗输入。
- **告警**：`supervisor.failed`（原因 busy / share / estimate / deadline / timeout / backend / malformed / canary）、`egress.check-failed`、`egress.scan-timeout` / `egress.scan-worker-failed`、`egress.restore-failed`、`egress.domain-only-refused`、`model.instance-facts-unavailable`、`review.token-refused`、`supervisor.unavailable`（启动时监督后端不可达：网关照常启动，复核按失败处理）。日志与审计只含规则名、计数、提示词版本与原因，从不含内容或模型输出。

## 句柄显示（规格 023，步骤 4.11，ADR-0028）

- **告警**（数据平面 alert 日志与审计 `handle.reveal-anomaly`、`handle.reveal-limit-hit`）：
  - `burst`（成员 10 分钟内显示 ≥ 50 个去重句柄）、`probing`（10 分钟内 ≥ 10 个不显示）：联系该成员核实用途；必要时在控制台停用成员（下一次请求即拒绝）。
  - `tenant-volume`（租户 1 小时内 ≥ 200 对）与 `no-human-turn`（显示前 30 分钟内没有人工轮次）：可能是被攻破的 server 驱动会话（R35）——核对 server 镜像与配置完整性、近期部署与登录记录，必要时停止 server 并轮换服务令牌密钥。
  - `handle.reveal-precheck-limited`（按令牌租户的预检限流）：同上，先查 server。
  - `handle.reveal-bucket-full`（某租户的成员频率桶达到 5000 个上限，拒绝新成员的显示请求、不淘汰已有桶）：通常意味着异常的成员数量或伪造的成员身份，先查 server，再核对该租户的在职成员数。
  - `handle.reveal-budget-rebuild-failed`：启动时预算重建失败，显示路由返回 503（工具总线不受影响）；维护任务每 10 分钟重试。
- **数据**：`handle_disclosures` 随会话清理级联删除；`handle_reveal_budget` 中超过 24 小时的行由数据平面每 10 分钟删除。
- **多副本**：每个副本独立的内存镜像，最坏为副本数倍的预算（4.6 另定）。

## 执行者池与执行者宿主（规格 024 批次 A，步骤 4.10a，ADR-0029 / ADR-0044）

- **组件**：`runtime-dsh-exec`（运行时宿主，`HOST_CLASS=executor`，kernel 网络）与其外部监督进程 `runtime-dsh-exec-sup`（网络 `runtime-dsh-exec-sup`，172.30.129.10:9444）。执行者只在这里运行；没有执行者宿主时 `delegate_executor` 返回"执行者暂不可用"（503 `executor-unavailable`），从不回退到其他宿主。
- **按租户固定**：宿主同一时刻只服务一个租户；其他租户仍有执行者实例时新租户 503；宿主空闲时 server 先 `POST /host/recycle`，待监督进程观察到新的宿主实例且只剩基线进程，再固定给新租户（与 `runtime-dsh-np` 相同，R92 / R161）。
- **卷**：`dsh-instances-exec`（实例目录）；`executor-work`（执行者的一次性工作目录 `<租户>/<执行者>`，只含固定 AGENTS.md 与根标记）**只由 `runtime-dsh-exec` 挂载**——核对：`docker inspect` 中空间、非生产与个人宿主都没有该卷，执行者宿主没有 `workspaces`（`tools/stack/test/compose-executor.test.ts` 静态检查，`apps/server/test/executor-host.isolation.test.ts` 栈上检查）。
- **清理（AC31）**：宿主启动时清空 `executor-work`；server 每 10 分钟（及启动收尾后）以未结束执行者的完整清单调用 `POST /executor-work/purge`，宿主以 `lstat` 遍历、不跟随链接，删除清单之外的目录与任何非目录项。server 不可达时不清理（残留直到下次调用或宿主重启）。告警 `executor.work-purge-failed`、`executor.work-remove-failed` 为 warn：残留目录只含固定说明，不含 `task` 与结果。
- **配置**（server）：`RUNTIME_HOSTS_EXECUTOR`（`<内核版本>=<基址>`，只能一个宿主、版本须是 `RUNTIME_HOSTS` 的子集、地址不与生产宿主相同）、`RUNTIME_HOST_SUPERVISOR_EXECUTOR`、`EXECUTOR_POOL_MAX_INSTANCES`（1–16，缺省 2，每租户池实例上限）、`EXECUTOR_POOL_IDLE_MINUTES`（1–120，缺省 10）。只设后三项而不设 `RUNTIME_HOSTS_EXECUTOR` 即拒绝启动。data-plane：`MODEL_BACKENDS_FILE`（域内判定）、`CONNECTORS[].domain`（`in-domain` / `external`，缺省 `external`，其他值拒绝启动）、`IDENTIFIER_FORMATS`（封装时的标识检查）。
- **密钥与 cgroup**：
  - `RUNTIME_HOST_SECRET_EXEC`（宿主密钥；compose 文件 `.generated/secrets/runtime_host_secret_exec`；OpenBao `platform/server/runtime-host-exec`）；
  - `runtime-dsh-exec-sup.key`（监督密钥；`.generated/plugin-runner/runtime-dsh-exec-sup.key`；OpenBao `platform/server/plugin-supervisor/runtime-dsh-exec`）；
  - cgroup slice `guling-runtime-exec.slice`（由 `cgroup_parent` 创建，`stack:reset` 清理）。
  - 本地栈：`pnpm stack:up` 自动生成前两项（`.env` 中缺失的密钥、`plugin-runner` 目录中缺失的密钥文件）并把缺失的 OpenBao 路径播种进去（已有路径不覆盖）；slice 由 Docker 在容器启动时创建。生产：两个值由 `secrets:bootstrap`（4.6）写入 OpenBao，宿主与监督进程以文件挂载读取。
- **告警**：`executor.unverifiable`（数据平面重启或请求落到另一副本，执行者被标为不可核验、不返回结果——多副本部署须会话粘滞，7.1）、`executor.seal-error`、`pep.pdp-invalid`、`executor.start-failed`、`executor.end-failed`、`executor.route-change-failed`、`runtime.nonprod-recycle-*`（执行者宿主同用）。数据平面重启会使交出过 L3 的运行中执行者无法返回结果（可用性，不影响安全）。
- **审计事件**：`executor.started`、`executor.refused`、`executor.unverifiable`、`executor.result-sealed` / `executor.result-refused`、`executor.ended`；执行者的 `tool.called` 带 `parentSessionId`、`executorId`、`allowedLevel`、`l3`、`l3Args`。都不含 `task`、输出与 L3 值。

## 配置项

四个 OpenBao 客户端（server、data-plane、模型网关、archiver，规格 019）共用：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `OPENBAO_ADDR` | `https://<主机>:<端口>`（compose `https://172.30.10.73:8200`） | 必填，只接受 https |
| `OPENBAO_CA_FILE` | OpenBao CA（公开）；只给 OpenBao 客户端自己的 TLS 连接，不进入全局信任库 | 必填 |
| `OPENBAO_ROLE_ID_FILE` / `OPENBAO_SECRET_ID_FILE` | AppRole 引导文件（`secret_id` 与令牌都绑定本服务地址 /32） | 必填，只接受文件 |
| `SECRETS_BACKEND` | `openbao`（默认）或 `file` | 生产不得为 `file`（拒绝启动） |
| `GULING_ALLOW_FILE_SECRETS` | 文件后端的显式确认（只接受 1；仅宿主机开发） | 生产不得设置 |
| `SECRETS_MAX_STALENESS` | OpenBao 不可达时沿用已取得值的上限秒数（默认 300） | 30–900，越界拒绝启动 |
| `DATABASE_URL` | `postgres://<本服务角色>@<主机>:<端口>/guling`（不含口令：口令来自 OpenBao 静态角色） | 必填；含口令即拒绝启动 |

已退役（出现即拒绝启动）：`DATABASE_URL_APP_FILE`、`MODEL_TOKEN_KEY(_FILE)`、`SERVER_SIGNING_KEY_FILE`、`DATA_PLANE_PUBLIC_KEY_FILE`、`RUNTIME_HOST_SECRET_FILE`（server）、`AUDIT_PUBLIC_KEYS_FILE`（server）、archiver 的 `DATABASE_URL_ARCHIVER_FILE`、`AUDIT_SIGNING_KEY_FILE`、`AUDIT_PUBLIC_KEYS_FILE`、`SERVER_PUBLIC_KEY_FILE`、`DATA_PLANE_PUBLIC_KEY_FILE`、`ARCHIVE_S3_SECRET_KEY_FILE`。告警：`secrets.sealed` / `secrets.revoked` / `secrets.uninitialized` / `secrets.stale`（`level: alert`，进程以 75 退出）、`secrets.unavailable`（启动时取不到，只含路径类别）、`model.key-unavailable`（只含租户与目录名）。

server（`apps/server`）主要环境变量。服务令牌私钥、data-plane 公钥、运行时主机密钥、OIDC 密钥、审计公钥与实例模型凭据签名全部来自 OpenBao（`platform/server/*`、Transit）。

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `RUNTIME_HOSTS` | `<内核版本>=<runtime-host 地址>`，逗号分隔；compose 取支持矩阵生产版本 | 必填 |
| （OpenBao）`platform/server/runtime-host#secret` | runtime-host 共享密钥（runtime-dsh 仍以文件挂载：它不能访问 OpenBao） | 配置了 `RUNTIME_HOSTS` 时必须至少 16 位，否则拒绝启动 |
| `MODEL_GATEWAY_URL` | 模型网关地址（compose `http://172.30.20.40:8090/v1`）；空间的模型路由名即请求的模型名，未配置为 `guling-default` | 生产拒绝直接指向 sim-model |
| `WORKSPACE_ROOT` | 工作目录根（共享卷，server 读写、运行时只读） | — |
| `TOOL_BUS_URL` | 数据平面 MCP 端点，`http(s)://<主机>[:端口]/mcp`；挂载地址为 `${TOOL_BUS_URL}/i/<实例>` | 必填；路径必须恰为 `/mcp`，不得含凭据、查询、片段 |
| `DATA_PLANE_INTERNAL_URL` | 数据平面内部接口基础地址（写操作执行） | 必填 |
| （OpenBao）`platform/server/service-token`、`platform/server/peer-keys` | server 的 Ed25519 私钥与数据平面公钥（内部令牌） | 必需 |
| `HOST` / `PORT` | `/api` 监听地址与端口（默认 127.0.0.1:8080） | compose 中只绑定 app 网络地址 172.30.10.20 |
| `INTERNAL_HOST` / `INTERNAL_PORT` | 内部接口监听（默认取 `HOST`、8081） | 只绑定 app 网络地址 |
| `HITL_URL` | 已移除（步骤 3.1） | 出现即拒绝启动，提示改用 `TOOL_BUS_URL` |
| `APPROVAL_TIMEOUT_QUESTION` / `APPROVAL_TIMEOUT_WRITE` | 待办超时秒数（默认 1800 / 86400） | 60–604800，越界拒绝启动 |
| `COOKIE_SECURE` | Web 会话 Cookie 是否 Secure | 生产必须为 true，除非 `GULING_ALLOW_INSECURE_COOKIE=1`（只用于本地 HTTP） |
| `TRUSTED_PROXIES` | 可信边缘代理（CIDR） | 只填 edge 的地址（compose 为 `172.30.10.10/32`）；连接器与数据平面同在 app 网络，不能被当作可信代理 |
| （OpenBao）审计公钥 | Transit `guling-audit-checkpoint` 各版本 + `platform/archiver/legacy-audit-keys`：控制台增量校验与取证包 | 为空、`kid` 重复或与服务令牌公钥相同即拒绝启动；server 不能签名检查点 |
| `AUDIT_ARCHIVE_MAX_LAG_DAYS` | 控制台"归档滞后"阈值（默认 3） | 1–30，与 archiver 相同 |
| `TRIAL_MAX_INSTANCES` / `TRIAL_IDLE_MINUTES` / `TRIAL_SESSION_TTL_HOURS` | 试跑池（ADR-0043；草稿 preset 与草稿插件的试跑）：同时存活的试跑实例数（配置了非生产运行时宿主 `RUNTIME_HOSTS_NONPROD` 时缺省 2，只约束该宿主；没有非生产宿主时为 0，试跑一律 503 `trial-unavailable`，从不回退到生产宿主）、空闲停止并删除状态目录的分钟数（默认 5）、试跑会话有效期（默认 24 小时） | 0–16 / 1–120 / 1–168，越界拒绝启动 |
| `PRESET_BUDGET_MARGIN_BYTES` | preset 会话链上说明合计相对内核指令预算的余量（默认 4096；E1 实测内核开销 563 字节） | 1024–16384，越界拒绝启动 |
| `RUNTIME_HOSTS_PERSONAL` / `RUNTIME_HOST_SUPERVISOR_PERSONAL` | server：个人宿主 `<宿主 id>=<版本>@<url>,…` 与各自的监督进程 `<宿主 id>=<url>,…`（规格 039；compose 缺省 p1、p2，红队宿主不放置） | 每个宿主都须有监督进程与 OpenBao 中的独有密钥 `platform/server/runtime-host-p/<宿主 id>`（≥ 16 字符，任意两个宿主或与其他宿主类别相同即拒绝启动）；地址须与 `RUNTIME_HOSTS`、`RUNTIME_HOSTS_NONPROD` 不重叠；不设置时交互会话一律 503 `personal-unavailable` |
| `PERSONAL_HOSTS_MANIFEST` | server、模型网关、数据平面：`personal-hosts.json`（`stack:up` 按 profile 生成） | 有个人宿主时必填；server 的宿主列表须等于清单中可放置的宿主，网关与数据平面的 `PERSONAL_HOSTS` 须等于清单全部宿主，不一致即拒绝启动 |
| `PERSONAL_START_TIMEOUT_MS` / `PERSONAL_TENANT_MAX_DEFAULT` / `PERSONAL_DISK_QUOTA_MIB_DEFAULT` | 冷启动上限（默认 30000）、租户未设置时的个人实例上限（默认 8）、数据配额（默认 2048 MiB，开发形态由宿主截到 512） | 5000–120000 / 1–1000 / 256–65536，越界拒绝启动 |
| `PERSONAL_ALLOW_DEV_FORM` | 允许使用开发形态的个人宿主（只在本地 compose 设为 `1`，每次启动告警 `personal.dev-form-allowed`） | 只接受 `1` 或不设，其他值拒绝启动；生产不设置 |
| `MODEL_GATEWAY_HOSTS_P` / `MODEL_GATEWAY_PORT_P`、`MCP_HOSTS_P` / `MCP_PORT_P` | 模型网关与数据平面的个人监听地址（每个个人网络一个）与端口（8093 / 8094） | 不设即不开个人监听；设置后 `PERSONAL_HOSTS`、`PERSONAL_HOSTS_MANIFEST`、`PERSONAL_TLS_{CA,CERT,KEY}_FILE`、`VALKEY_URL`（`redis://<主机>:<端口>`）与 `VALKEY_STAMP_PASSWORD[_FILE]` 缺一即拒绝启动 |
| （个人宿主容器）`HOST_ID`、`MAX_INSTANCES`（4）、`HOST_DATA_BUDGET_MIB`（2048）、`DEV_QUOTA_CAP_MIB`（512）、`PERSONAL_FORM`、`RELAY_UPSTREAM_MODEL` / `RELAY_UPSTREAM_DP`、`RELAY_CONN_MAX`（16）、`HOST_SECRET_FILE`、`RELAY_TLS_{CA,CERT,KEY}_FILE` | 启动器与宿主进程（规格 039 第 3 节） | `HOST_ID` 格式不符即拒绝启动；密钥文件不可读即拒绝启动；`PERSONAL_FORM` 只能降低形态；自检、cgroup 委派或 gVisor 二进制核对不符时宿主报告 `sandbox: unavailable`、不接新实例 |

data-plane（`apps/data-plane`）环境变量：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `SERVER_INTERNAL_URL` | server 内部接口基础地址（`ask_user`、写操作待办、`pep.decision` 事件） | 必填 |
| （OpenBao）`platform/data-plane/service-token`、`platform/data-plane/peer-keys` | 数据平面 Ed25519 私钥（签发连接器、目录与内部令牌）与 server 公钥 | 必需；数据库角色 `guling_dataplane`（列级最小授权） |
| `MCP_HOST` / `MCP_PORT` | MCP 监听（默认 127.0.0.1:8091） | 只绑定 kernel 网络地址（compose 172.30.20.30） |
| `INTERNAL_HOST` / `INTERNAL_PORT` | 内部接口监听（默认 127.0.0.1:8092） | 只绑定 app 网络地址（compose 172.30.10.30） |
| （OpenBao）`platform/data-plane/handles#masterKey` | 实体句柄主密钥：64 位小写十六进制（32 字节，规格 012） | 必需；格式不对拒绝启动；与库中已登记的指纹不一致（`handle.key-mismatch`）拒绝启动——说明用了另一把主密钥，旧句柄将全部无法解析，须找回原密钥，不得清空指纹表 |
| `CONNECTORS` | JSON：`[{"name":"…","url":"…"}]`（compose 默认注册合成连接器 `synth`：`http://172.30.30.40:9101/mcp`） | 连接器名 `^[a-z][a-z0-9-]{1,30}$`，不得以 `guling` 开头、不得为 `ask`；URL 不得含凭据；不合规拒绝启动 |
| `INTERNAL_DOMAINS` | 逗号分隔的本部署域内域名（含子域，如 `hospital.example`），工具结果里发往这些域名的说明不按"外发"处理（规格 014） | 至多 20 个合法域名，否则拒绝启动；默认空——院内邮箱 / 网址未登记时，含"发送到 …@院内域名"的结果会被当作疑似注入整串替换；IP 地址与 `.local` 等内部顶级域不会自动视为域内，须写域名 |

model-gateway（`apps/model-gateway`，规格 013）环境变量：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| （OpenBao）`guling-model-token` 公钥、`kv/guling/<租户>/models/*` | 实例凭据只验签不签名（公钥集合每 60 秒整体替换）；带 `key_ref` 的模型按引用读取提供方密钥 | 数据库角色 `guling_gateway`；对后端的请求不跟随重定向 |
| `MODEL_GATEWAY_HOST` / `MODEL_GATEWAY_PORT` | 监听（compose 172.30.20.40:8090，只绑定 kernel 网络地址） | 必须是 kernel 网络地址 |
| `BACKENDS` | JSON：`{ "<后端>": { "url": "…/v1", "egress": true / false } }`；后端名为 sim / ollama / deepseek / openai-compatible | `egress` 必填，按后端的实际位置如实声明（它决定是否做出域检查）；生产使用 `sim` 须 `GULING_ALLOW_SIM_MODEL=1` |
| `DEFAULT_LOCAL` | JSON：`{ "backend": "sim" / "ollama", "model": "…" }`，平台默认模型 `guling-default` 与全域内改投的目标 | 后端须声明 `egress: false` |
| `IDENTIFIER_FORMATS` | JSON：`[{ "name": "…", "pattern": "…", "ignoreCase"? }]`，部署登记的标识格式（≤ 20 条） | 只登记简单格式（避免回溯，R20） |
| `EGRESS_ENABLED` | `false` 时所有租户的出域请求改投本地（全域内版部署） | — |

出域开关：租户默认不允许出域，租户管理员在控制台模型目录页开启。告警：`egress.denied`（出域请求含标识被拒，审计中有规则名）、`egress.check-failed`（判定异常，已拒绝）、`usage.write-failed`（计量写入失败，不影响请求）、`gateway.failed`。被拒的会话会持续被拒（含标识的消息留在上下文中），用户需新建会话。runtime-dsh 配 `ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY`，不再持有共享模型密钥（`MODEL_GATEWAY_KEY` 已移除，`stack:up` 会删除旧的 `secrets/host` 目录）。

archiver（`apps/server/src/archiver-main.ts`，规格 018）环境变量。步骤 4.3a 起签名经 Transit `guling-audit-checkpoint`，S3 密钥与服务令牌公钥来自 `platform/archiver/*`，数据库角色 `guling_archiver` 的口令来自 OpenBao：

| 变量 | 说明 | 生产要求 |
|---|---|---|
| `ARCHIVE_S3_ENDPOINT` | S3 基础地址（compose `http://172.30.50.10:8333`），不得含凭据、路径、查询 | 生产用 `https://`；`http://` 须 `GULING_ALLOW_INSECURE_S3=1`（取值不是 1 即拒绝启动） |
| `ARCHIVE_S3_REGION` / `ARCHIVE_S3_BUCKET` | 默认 `us-east-1` / `guling-audit-archive` | — |
| `ARCHIVE_S3_ACCESS_KEY` | archiver 专用 S3 身份（只限归档桶，无 Admin）；密钥在 `platform/archiver/s3#secretKey` | 必填 |
| `AUDIT_ARCHIVE_RETENTION_DAYS` | 归档对象的对象锁保留天数（默认 186） | ≥ 186，否则拒绝启动 |
| `AUDIT_ARCHIVE_MAX_LAG_DAYS` | 归档滞后阈值（默认 3），传给 `purge_session`（函数内再取不超过 30） | 1–30 |
| `ARCHIVE_INTERVAL_MINUTES` | 常驻模式的轮间隔（默认 60） | 5–1440 |
| `ARCHIVE_HEARTBEAT_FILE` | 心跳文件（默认 `/tmp/guling-archiver-heartbeat`） | 放在 tmpfs |
| `GULING_ALLOW_PLAINTEXT_ARCHIVE` | 明文闸门的非生产确认（只接受 1） | 生产不得设置；只在 `NODE_ENV` 为 `development` / `test` 时生效 |

合成临床连接器 `connector-synthetic`（`apps/connectors/synthetic-clinical`，规格 011）环境变量：`BUS_PUBLIC_KEY_FILE`（数据平面公钥，必填）、`BUS_KID`（默认 `data-plane`，须与数据平面签名密钥一致）、`HOST` / `PORT`（compose 172.30.30.40:9101，内部网络 `connectors`，无外网）。数据只含合成数据、按租户由种子派生；医嘱草稿只在进程内存，**重启即清空**。空间要使用它，在控制台空间配置的"按角色的工具白名单"中写入 `synth_<工具>`（如 `member: synth_patient_search, synth_lab_results`）；`defaultScope` 为 `own` 时成员只看到所在诊疗组的患者。

**实体句柄主密钥必须备份**：丢失后所有句柄不可解析、映射表无法解密，同一患者会得到新句柄；泄露是永久性的（句柄密钥不能轮换，R19）。步骤 4.3a 起生产以 OpenBao 快照 + 离线托管为备份；本地 `deploy/compose/.env` 的 `HANDLE_MASTER_KEY` 是托管副本与首次播种来源（`stack:up` 不存在才生成、永不覆盖）；`pnpm stack:reset` 清空数据卷时应一并删除该行。告警：`handle.collision`（句柄碰撞或映射行被篡改，已拒绝该次调用）；`handle.echo`（连接器在结果中回显了解析出的原值，已拒绝——连接器违约或探测）；`handle.store-failed`（映射表写入失败，已拒绝）。

本地密钥文件（`deploy/compose/.generated/secrets/`，目录 0700，已忽略）只用于本地开发：步骤 4.3a 起服务只挂载其中的 AppRole 引导文件与 OpenBao CA，其余文件是不挂载的托管副本；生产平台密钥在 OpenBao 内生成。

sim-model：`SIM_MODEL_DEBUG=1` 才开放 `/_sim/requests`（记录含提示词与密钥），只用于测试进程；`NODE_ENV` 不是 `development` 或 `test` 时拒绝启动。

数据存储：数据库数据盘须启用磁盘或卷加密（R12 的补偿措施，直到步骤 4.3b 列级加密落地）。valkey 口令当前仍在其启动参数中（没有应用使用 valkey；接入应用时迁入 OpenBao）。本地 compose 不加密，只能放合成数据。
