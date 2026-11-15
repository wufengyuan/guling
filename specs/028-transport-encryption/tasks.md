---
status: approved (autonomous, 2026-11-15)
spec: 028-transport-encryption
---

# 任务

前置与顺序（规格"顺序与前置"、设计第 20 节）：

- 本规格、设计与 ADR-0033 须先批准。
- **全部代码任务在 4.3b（规格 020）合入之后开始**；T001 是全部代码任务的闸门。
- **chart 任务（T012、T013）在 4.6（规格 025）合入之后**；compose 部分不等待 4.6。
- 4.7 / 4.8 已合入时，标 ✱ 的子项随本步完成；未合入时由它们按本规格接入。
- **无迁移**。风险编号 R51（被占用则顺延）。
- 每项任务先写失败的测试，再实现；测试名见设计"验收标准 → 测试"。草稿只放 `.tmp/`；测试数据与哨兵只用合成值。不执行任何宿主范围的 Docker 清理，只删除本步自己命名的容器、网络与 `.tmp/` 下的文件。

- [ ] T001 实测待决问题（设计"待决问题"1–12），结论写回设计对应小节与修订记录。
  - 实验脚本放 `experiments/tls-4.12/`，结果写 `experiments/results/tls-4.12-t001.json`；DSH 项以真实 DSH 运行。
  - **DSH 验证**（第 1 项，判据与退路已定）：通过则直连；不通过则在 T005 中实施回环转发；两条路都不通过则本步不合入。
  - **安全复审的通过条件**：第 2、3、5、9 项的结论必须与设计一致；不一致则先修订设计并重新审查，再开始任何代码任务。
  - 决定：`guling_bao` 的途径 1 / 2（Kubernetes 中两者都不可行即 chart 部分不合入）；S3 mTLS 或 R-3P；抓包镜像；不支持 CRL 的第三方客户端清单（写入 R51 (c)）。
  - 验证：结果文件；设计修订记录。
- [ ] T002 `pki-internal/`、CRL 与策略（REQ-OPS-004、NFR-SEC-002）。
  - 测试（先写）：`packages/secrets/test/openbao-policies.isolation.test.ts`——签发矩阵（每个服务只能签自己的身份、他人 DNS 名 / CN 被拒、请求 IP SAN 被拒、`sign-verbatim` / `roles` / `root` / `issuer*` / `tidy` 被拒、服务不能 `revoke`）；`guling-cert-renew` 只能签发与吊销 B / C 类、不能签 A 类、不能读 KV；`guling-ops` 无任何 `pki-internal/issue`；`REQ-OPS-004 自动续期身份只能签发 edge 与 runtime-host 证书`（其他每个角色都被拒、不能吊销、不能读 KV、从非 172.30.10.18 登录被拒）。`tools/stack/test/pki-internal.test.ts`（角色参数含 `allow_ip_sans=false`、A 类 `no_store=true`、B / C 类 `no_store=false`、CRL 与自动整理配置、幂等）。
  - 实现：`tools/stack/src/openbao.ts` 的 `ensureInternalPki`（先到先建）；`deploy/compose/openbao/policies/*.hcl`、新策略 `guling-cert-renew.hcl` 与 `guling-cert-auto.hcl`；`cert-renewer` 一次性服务（AppRole 绑定 172.30.10.18/32）、`guling-cert-renew.timer`（每 10 天）与审计核对告警 `openbao.cert-renewer-unexpected-use`；`tools/stack/test/cert-auto-renew.test.ts`；规格 025 仪式流程改为签发 `guling-cert-renew` 令牌用于证书操作；`packages/secrets` 的 `PkiIssuer`（`CertificateIssuer`）与 CRL 读取。
  - 验证：`pnpm test`；`pnpm test:isolation`。
- [ ] T003 `packages/tls`（NFR-SEC-007、NFR-SEC-003、NFR-CMP-001）。
  - 测试（先写）：`mint.test.ts`（测试 CA、叶证书、CRL 可解析并完成握手）；`server.test.ts`、`client.test.ts`（链、名称、IP SAN 拒绝、允许列表、TLS 1.2、过期、未生效、已吊销、两个签发者的信任包）；`fetch.test.ts`（流式响应、保持连接、会话复用、握手计数）；`identity.test.ts`、`file-identity.test.ts`、`crl.test.ts`（可注入时钟：续期点、抖动、退避、到期停止、无效文件保留旧证书、CRL 过期与超时拒绝）；`pg-ssl.test.ts`（getter、`servername`、`enableChannelBinding`）；`tools/stack/test/tls-params.test.ts`（AC16）。
  - 实现：`TlsIdentity`、`issuedIdentity`、`fileIdentity`、`CrlSource`、`serverOptions`、`tlsFetch`、`pgSsl`、`healthServer`、指标；`packages/secrets` 访问 OpenBao 的 TLS 选项迁入本包。新包无第三方依赖；`.dependency-cruiser.cjs` 禁止 `packages/kernel-dsh` 依赖它。
  - 验证：`pnpm test`；`pnpm lint`。
- [ ] T004 A 类服务接线：server、data-plane、model-gateway、archiver（✱ connector-lake、登录核对）。
  - 测试（先写）：各监听只接受 TLS 1.3 与允许的名称身份（进程内，测试证书）；`apps/server/test/trust-proxy.test.ts`；配置单测（生产中 `http://` 或 IP 字面量的内部地址、缺 `TLS_*` 即拒绝启动；无关闭 TLS 的开关）；`packages/db/test/config.test.ts`（数据库 URL 带 `sslmode` 等参数即拒绝启动）。
  - 实现：组合根注册 `issuedIdentity` 与 OpenBao CRL；server（Fastify `https`、`trustProxy`）、data-plane（`mcp.ts`、`internal.ts`、`rpc.ts`、`server-gateway.ts`）、model-gateway（8090、复核接口）、archiver；`packages/db/src/pool.ts` 改 `pgSsl`；健康监听 `127.0.0.1:8099`；删除 `TRUSTED_PROXIES`、`GULING_ALLOW_INSECURE_S3`。
  - 验证：`pnpm test`。
- [ ] T005 runtime-host 与 DSH 发起的连接（REQ-KER-006、REQ-KER-005、NFR-SEC-007）。
  - 测试（先写）：`apps/runtime-host/test/host.test.ts`（只接受 server 身份、证书热替换不中断实例）；`packages/kernel-contract` 的 TLS 工具服务与两个契约用例；`packages/kernel-dsh/test/runtime-images.test.ts` 增加 `REQ-KER-005 运行时镜像只为 DSH 放行 NODE_EXTRA_CA_CERTS，且值为镜像内的信任包路径`（`ALLOWED_ENV` 覆盖、`launch.env` 的值、不含 runtime-host 证书路径）；退路时 `apps/runtime-host/test/forward.test.ts`（只到两个固定上游、只绑定回环、拒绝 `CONNECT` 与绝对 URI）。
  - 实现：runtime-host 的 `fileIdentity` 与 mTLS 监听；删除共享密钥（runtime-host、server `config.ts` / `main.ts`、compose secret）；server 编译 profile 时用 `https://<名称>` 地址；`runtime/dsh-*/Dockerfile` 的 `ALLOWED_ENV` 与镜像内信任包；`packages/kernel-dsh/src/dialects/` 的 `launch.env`；T001 决定退路时实现回环转发并把 `runtime-host` 角色改为 `client_flag=true`。
  - 更新 DSH 接触面清单第 3、5、11 行。
  - 验证：`pnpm test`；`pnpm test:contract`；`pnpm kernel:check 0.2.2-rc.2`。
- [ ] T006 runtime-host 日志经 server 导出（REQ-OPS-005，AC17）。
  - 测试（先写）：`apps/runtime-host/test/log-relay.test.ts`（只含 runtime-host 自身日志、不含 DSH 输出、1 MiB 有界、丢弃计数、序号与 `after` 分页、只允许 server 身份）；`apps/server/test/runtime-log-relay.test.ts`（30 秒拉取、字段白名单与清洗、`service=runtime-host`、拉取失败只告警不影响会话）。
  - 实现：runtime-host 的环形缓冲与 `GET /v1/logs`；server 的拉取器（✱ 4.7 已合入时经 OTLP 导出并在 Collector 的 server 接收端放行；否则写入 server 的结构化日志）；规格 026 的 `GET /v1/status` 指标拉取同样经 mTLS。
  - 验证：`pnpm test`；冒烟 `runtimeLogRelayCheck`。
- [ ] T007 compose：名称固定、证书渲染与吊销、PostgreSQL、valkey 与第三方组件（NFR-SEC-007）。
  - 测试（先写）：`packages/db/test/pg-tls.isolation.test.ts`；`tools/stack/test/pg-hba.test.ts`（两份 `pg_hba` 的服务角色行都带 `clientcert=verify-full`、`hostnossl` 在前、dev-ports 行只在本地文件）；`tools/stack/test/cert-render.test.ts`（目录、权限、属主表、改名写入、`--check` 的阈值、CRL 文件投放、`NFR-SEC-003 CRL 剩余不足 3 天即告警`）；`tools/stack/test/tls-inventory.test.ts`（AC1，含 `extra_hosts` 覆盖）；`tools/stack/test/prod-override.test.ts` 增加证书目录、`pg_hba.prod.conf`、`guling-cert-check.timer`。
  - 实现：`tools/stack` 的 `secrets:renew certs [--check|--force|--prod]`、`secrets:renew crl`（单机生产 `guling-crl-refresh.timer` 每天，随后 `pg_ctl reload` 或按 T001 用 `ssl_crl_dir`）、`secrets:revoke-cert`，`stack:up` 自动续期；`deploy/compose/docker-compose.yml`（每个客户端的 `extra_hosts`、runtime-dsh 固定地址 172.30.20.20、证书目录挂载、健康检查、`https://<名称>` 地址、`DATABASE_URL` 主机名、postgres `ssl` 参数与 CRL、valkey TLS、SeaweedFS S3 TLS、本地 Keycloak HTTPS 与管理端口、sim-model HTTPS 与网关后端 `caFile`、edge 的 `proxy_ssl_*` 与 `proxy_ssl_crl`）；`deploy/compose/postgres/pg_hba.conf` 与 `pg_hba.prod.conf`；`guling_bao` 按 T001。
  - ✱ 4.7：Collector 接收端 mTLS、obs 内部 TLS（`obs` 证书与 CRL 文件）；✱ 4.8：合成数据湖 TLS、`tls` 必填、`connector-lake` 的 A 类身份。
  - 验证：`pnpm stack:up && pnpm stack:smoke`；`pnpm test:isolation`。
- [ ] T008 冒烟与负例矩阵（NFR-SEC-007、NFR-SEC-003）。
  - `packages/tls/test/negative.isolation.test.ts`（设计第 16 节：`pki-redteam/`、`redteam-expired`、`redteam-ipsan` 临时挂载与角色，吊销的 `edge` 证书；结束即删除；探测经 `docker compose exec -T` 与标准输入）；静态测试断言生产引导不创建这些测试挂载与角色。
  - 冒烟：`pgTlsCheck`、`tlsNegativeCheck`、`runtimeHostSecretRetiredCheck`、`valkeyTlsCheck`、`keycloakTlsCheck`、`runtimeLogRelayCheck`、`tlsListenerProbe`（每个清单监听一次 TLS 1.3 握手）；`archiveCheck` 改 https；封存演练断言 A 类在封存时不开始监听。
  - 验证：`pnpm test:isolation`；`pnpm stack:smoke`。
- [ ] T009 证书轮换与吊销不中断（NFR-SEC-007、NFR-SEC-003）。
  - `tools/stack/test/cert-rotation.isolation.test.ts`：每秒 5 次工具调用的循环中轮换 server、data-plane（缩短 TTL 的测试配置）与 runtime-host、postgres、edge（`--force`），失败调用数为 0；吊销 runtime-host 证书后 15 分钟内（测试中把 CRL 刷新间隔缩短）server 拒绝新连接，换新后恢复；无效文件被拒并保留旧证书。
  - 验证：`pnpm test:isolation`。
- [ ] T010 抓包测试、覆盖判定与监听扫描（NFR-SEC-007，AC11）。
  - 测试（先写）：`tools/tls-capture/test/pcap.test.ts`、`detect.test.ts`（D1–D8 正例与负例，含合规的 PostgreSQL SSLRequest 流、TLS 1.2 ServerHello 判为违规、WireGuard 只在允许位置）、`coverage.test.ts`（SNI 与地址到清单行的对应、未覆盖即失败、不适用的行）、`sweep.test.ts`（未登记监听、明文应答、PostgreSQL 拒绝视为被拒）、`report.test.ts`（不含载荷、例外清单快照）。
  - 实现：`tools/tls-capture`（解析器、检测、覆盖、扫描、报告、compose 网桥抓包、k3s `cni0` / `flannel-wg` / 节点网卡、正对照、只删除 `guling-capture-*` 容器与本次 `.tmp/tls-capture/`）；冒烟的 `SMOKE_SENTINEL`；清单的 `exercisedBy`；必要时 `deploy/docker/capture.Dockerfile`（按摘要锁定）。
  - 运行 `pnpm tls:capture --target compose`，结果写 `experiments/results/tls-capture-compose.json`。
  - 验证：`pnpm test`；`pnpm tls:capture --target compose` 全部检测为 0、每行已覆盖、扫描通过、正对照命中。
- [ ] T011 性能（NFR-PERF-002）。
  - `e2e/bench/tls-handshake.bench.ts`；`bench:pep` 读取握手计数；同一次静默会话中先后运行本步之前的提交（`.tmp/bench/wt-<短哈希>`）与本步，三个场景各 3 次有效运行；结果写 `experiments/results/tls-bench-4.12.json`；得不到静默窗口时按规格 025 AC13 移到 4.9。
  - 验证：结果文件与判定。
- [ ] T012 chart（4.6 合入之后；REQ-OPS-002）。
  - 测试（先写）：`ci/invalid/` 增加内部 `http://` / IP 字面量地址、缺 `hostAliases`、`pg_hba` 服务角色或 `guling_bao` 行缺 `clientcert`、`multiNode: true` 而 `cniEncryption` 不为 `wireguard-native` 的负例；`tools/chart-check/test/multinode.test.ts`；`tools/k8s/test/precheck.test.ts`（节点注解不是 `wireguard-native` 或非 k3s 的多节点即拒绝）。
  - 实现：values 与模板（A 类 `TLS_IDENTITY`、`hostAliases` 指向 CIP、B / C 类 Secret 卷、postgres `ssl` / CRL / `pg_hba`、健康 `exec` 探针改回环、渲染初始化容器的 `issue`、`guling_bao` 证书按 T001 途径）；`secrets:renew certs|crl --target k8s`、`secrets:revoke-cert --target k8s`（`guling-cert-renew` 令牌、`kubectl exec` 重新加载）；CronJob `cert-check`（只投射 `tls.crt`）；CronJob `cert-renewer`（Kubernetes 认证角色 `cert-renewer`，RBAC 只允许 `update` 两个 Secret，登记到 RBAC 检查允许清单）；部署主机上的每日 CRL 刷新任务；`k8s:smoke` 的 Secret 例外清单；`pnpm k8s:tlscheck`。
  - 验证：`pnpm chart:check`；`pnpm k3s:up && pnpm k8s:deploy --env k3s-local && pnpm k8s:smoke && pnpm k8s:netcheck && pnpm k8s:tlscheck && pnpm tls:capture --target k3s`。
- [ ] T013 多节点（REQ-OPS-002，AC14）。
  - `pnpm k3s:up --nodes 2`（agent 容器，server 与 agent 都 `--flannel-backend=wireguard-native`）；测试 values 以 `nodeSelector` 跨节点放置；运行 T012 的全部命令，抓包覆盖两个节点的 `cni0`、`flannel-wg` 与节点网卡，结果写 `experiments/results/tls-capture-k3s-2node.json`。
  - 运维文档写明节点能读取其上 Pod 的 TLS Secret。
  - WireGuard 模块缺失或内存不足时记录尝试并保持单节点（不放宽），写入进展日志。
  - 验证：上述命令与结果文件。
- [ ] T014 文档与登记（设计"需要同步的文档"中的"实现完成时"各项）。
  - ADR-0033 改为 accepted，并把"对既有 ADR 的修订"写入 ADR-0014 / 0018 / 0020 / 0024 / 0030 / 0031；arc42 7.1 / 7.2 / 7.3 / 7.6 / 8.8 / 11；风险 R17、R39（若走退路）、R40、R41、R46、R50、新增 R51；规格 019 / 025 / 026 / 027 设计修订记录；运维文档；路线图 7.1 行补注；CLAUDE.md 完成的定义加入 `pnpm tls:capture`；按 T001 结论核对清单中服务端认证连接的列表与 NFR-SEC-007 一致。
  - 验证：`pnpm docs:check`；docs-consistency-reviewer。
- [ ] T015 运行完成的定义中的全部检查：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm tls:capture --target compose`、`pnpm chart:check`、k3s 单节点与两节点（T012、T013）、`pnpm e2e`；security-reviewer 与 kernel-boundary-reviewer 审查；更新路线图 4.12 状态与进展日志；跳过的检查在提交说明中写明原因与风险。

修订记录：2026-11-15 初稿；同日按安全复审（N1 CRL 刷新与告警、N2 `guling-cert-auto` 自动续期、T001 第 2、3、5、9 项为通过条件）修订；同日按协调者决定（DSH 验证与退路）、文档审查（`runtime-images.test.ts`、runtime-host 日志中继 T006、命名测试）与安全审查（名称身份、CRL 与吊销、覆盖与监听扫描、`guling_bao`、`wireguard-native`、窄仪式令牌、`ssl*` 参数拒绝、`pg_hba` 静态测试）修订。
