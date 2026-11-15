---
spec: 025-production-deployment
---

# 任务

**前置**（硬性）：

- 步骤 4.3a（规格 019）已合入；
- 本规格与设计已批准，ADR-0030 为 accepted。

**贯穿全部任务的硬性约束**（设计第 17 节）：

- 不执行任何宿主范围的 Docker 清理（`docker system prune`、`docker volume prune`、`docker image prune -a`、`docker network prune`、`docker builder prune`）。只按完整名称删除本项目自己命名的资源。
- 不写 `guling/` 之外的任何文件；临时文件只写在 `.tmp/`。
- 不做全局安装：工具一律以锁定摘要的容器镜像运行。
- 只用合成数据；测试 PGP 私钥、kubeconfig 与测试证书只在 `.tmp/` 下，用后删除。

- [ ] T001 实测与摘要锁定（**硬闸门**：未完成前不得开始任何使用这些镜像的任务）：设计"待决问题"第 1–18 条，脚本放在 `experiments/deploy-4.6/`，结果写入 `experiments/results/deploy-4.6.json`。
  - **先写测试**：`tools/chart-check/test/pinning.test.ts`（`REQ-OPS-002 / NFR-SEC-006 每个第三方镜像引用都按摘要锁定`）扫描 compose 文件、`deploy/k3s/docker-compose.yml`、`deploy/docker/*.Dockerfile` 的 `FROM`、`tools/k8s/src/tools.ts`（工具、调试镜像与 k3s 系统镜像清单）与 chart 渲染结果；此时应失败。
  - **填入摘要**：设计第 1 节与第 3 节中每一个"由 T001 填入"的值，包括 kubeconform、`alpine:3.22.<补丁>` 与 `gnupg` 的确切包版本、Keycloak 基础镜像、k3s 系统镜像，以及 compose 中的 postgres、valkey、openbao、nginx、keycloak（seaweedfs 已锁定）。填完后 `pinning.test.ts` 通过。
  - 镜像按摘要拉取；记录实际下载量，合计须 < 5 GB。
  - 每条结论写回设计；与设计不符时先修订设计，再继续后续任务。
  - 第 2 条（NetworkPolicy 不生效）是阻断项：停止 Kubernetes 网络部分，回到设计。

  验证：实验脚本退出码与结果文件；进展日志记录下载量。

- [ ] T002 `__Host-` Cookie——测试先行（REQ-TEN-003，规格 AC9）：
  - `apps/server/test/auth-cookie.test.ts`（新），并修改 `oidc.test.ts`：
    - 两种模式下的名称与属性；
    - 状态 Cookie 的 `Path=/`；
    - 安全模式下只带旧名 → 401；
    - 响应按各自的原路径清除旧名：会话 Cookie 为 `/`，两种旧状态 Cookie 名为该租户的回调路径；
    - 登出时清除新名；
  - edge 回显桩测试增加 `__Host-` 两个名称被去掉的用例。

  验证：新增与修改的用例失败，失败原因正确。

- [ ] T003 `__Host-` Cookie 实现：
  - `apps/server/src/context.ts` 的名称函数与旧名清单；
  - `handlers/auth.ts`、`handlers/oidc.ts`、`handlers/sessions.ts`、`handlers/access.ts`、`app.ts` 的读取、写入与清除；
  - `onRequest` 钩子按原路径清除旧名；
  - 隔离测试的 `cookieOf` 辅助函数按模式取名；
  - `docs/04-api/openapi/internal.yaml` 的 `cookieAuth`，然后 `pnpm gen:contracts`。

  验证：`pnpm check`；`pnpm test:isolation`；`pnpm stack:up && pnpm stack:smoke`（本地 HTTP 模式行为不变）。

- [ ] T004 运行时状态目录与池回收——测试先行，再实现（规格 AC11，R12 扩展、R26）：
  - **测试先行**：
    - `packages/core/test/runtime-pool.test.ts`：注入时钟，覆盖排空、停止、配置校验、排空中的实例不接新会话；
    - `apps/server/test/recovery.isolation.test.ts`：真实数据库，覆盖回收中断与审计；
    - 冒烟 `runtimeStateTmpfsCheck`。
  - **实现**：
    - 运行时池的回收与 server 配置（`RUNTIME_INSTANCE_DRAIN_AFTER_DAYS` / `STOP_AFTER_DAYS`，拒绝非法组合）；
    - compose 的 `runtime-dsh` 改 tmpfs，删除 `dsh-instances` 卷；`stack:up` 提示存量卷可按名称删除，不自动删除。
  - **审查**：内核边界审查（只依赖通用状态与配置，不按 DSH 版本分支）。

  验证：`pnpm check`；`pnpm test:contract`（原地重启与恢复）；`pnpm test:isolation`；`pnpm stack:up && pnpm stack:smoke`（含 `recoveryCheck`）。

- [ ] T005 OpenBao Kubernetes 认证与初始化容器渲染——测试先行，再实现（规格 AC5）：
  - **测试先行**：`packages/secrets/test/kubernetes-auth.test.ts`（假 OpenBao）覆盖：
    - 登录请求体；
    - 每次登录重新读取令牌文件；
    - 403 与受众不符 → 拒绝启动；
    - 续期与宽限期沿用规格 019 的归类。
  - **实现**：
    - `packages/secrets` 的 `OPENBAO_AUTH=kubernetes`；
    - `apps/server/src/render-secrets-main.ts`（KV 与 PKI 条目、0400、内存目录、令牌用完即删）及其单测；
    - 三个渲染策略文件（`deploy/compose/openbao/policies/`，带服务策略的显式拒绝），并加入策略矩阵测试（`packages/secrets/test/openbao-policies.isolation.test.ts`，允许与拒绝都测）。
  - **冒充防护（安全审查 H1）——测试先行，再实现**：
    - `tools/k8s/test/rbac-check.test.ts`（`NFR-SEC-002 只有部署身份能在 guling 命名空间创建工作负载`）：以绑定与 `can-i` 结果夹具覆盖允许的主体、拒绝的主体、组展开、对工作负载的 `patch`；
    - `apps/server/test/openbao-login-check.test.ts`（`NFR-SEC-002 以非预期 Pod 登录 OpenBao 产生告警`）：以审计日志夹具覆盖预期 Pod、未知 Pod、UID 不符与日志轮转；
    - 实现 `tools/k8s/src/rbac-check.ts`、`apps/server/src/openbao-login-check-main.ts` 与 CronJob；T001 第 14 条的结论决定用 Kubernetes 认证还是 JWT 认证，写回设计第 6 节。
  - **审查**：安全审查。

  验证：`pnpm check`；`pnpm test:isolation`。

- [ ] T006 生产引导 `pnpm secrets:bootstrap` / `pnpm secrets:unseal`——测试先行，再实现（规格 AC6，规格 019 推迟项）：
  - **测试先行**：`tools/stack/test/bootstrap.test.ts`（假执行器）断言：
    - 命令序列；
    - 5/3 与 PGP 参数；
    - 秘密值不出现在任何参数与环境变量中；
    - 已有值不覆盖；
    - 根令牌在收尾时吊销；
    - 工具不读取任何令牌文件，令牌只经标准输入（安全审查 M1）；
    - 运维令牌仪式：`generate-root` → 签发 15 分钟、限次的 `guling-ops` 孤儿令牌 → 吊销临时根令牌，且吊销发生在任何运维操作之前（`REQ-OPS-004 运维令牌只经仪式签发且根令牌立即吊销`）。
  - **实现**：
    - `tools/stack/src/bootstrap-cli.ts`：执行器抽象为 compose `exec` 与 `kubectl exec`，复用本地引导的步骤函数；
    - 随机值在容器内生成；Ed25519 密钥对在无网络的一次性容器中生成；
    - `pnpm secrets:ops-token`（仪式记录与 `secrets:renew` 等运维命令的接入）；
    - 安装记录；
    - `cmdline-leak` 并发采样扩展到本命令。
  - **文档**：在规格 019 设计的修订记录中追加一条，指向本规格设计第 6 节（只追加修订记录）。

  验证：`pnpm check`；`pnpm test:isolation`（`cmdline-leak`）；k3s 中的完整仪式在 T013 执行。

- [ ] T007 edge 镜像：
  - 非 root（nginx 101），监听 8080 / 8443；
  - TLS 模式按 SNI 区分两个主机名，使用 nginx 模板机制渲染；
  - 启动时校验证书 SAN 覆盖两个主机名，不覆盖即退出；
  - 覆盖（不追加）`X-Forwarded-*`；未知 SNI 拒绝握手；未知 Host 与 SNI / Host 不一致返回 421（`REQ-TEN-003 edge 覆盖转发头并拒绝未知主机名`）；
  - TLS 模式加 HSTS；
  - IdP 源改为按主机名区分（TLS 模式），HTTP 模式保留 8081；
  - compose 本地映射改为 `127.0.0.1:${EDGE_PORT}:8080`。

  验证：edge 现有回显桩测试与新增 TLS 模式测试；`pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`。

- [ ] T008 生产 Keycloak：
  - `deploy/docker/keycloak.Dockerfile`（优化构建）；
  - server 的 `OIDC_CA_FILE`，只交给 OIDC 客户端的调度器，并附单测：不进全局信任库；其他主机名的请求拒绝该 CA 签发的证书；
  - edge 以 HTTPS 转发并校验 Keycloak 证书；
  - Keycloak 的 `proxy-trusted-addresses`：compose 为 edge 在 sso 网络上的固定地址（新增 172.30.40.30），Kubernetes 为 Pod 网段；
  - 运维文档的临时管理员步骤。

  验证：`pnpm check`；T013 中的 SSO 冒烟。

- [ ] T009 单机生产 compose 覆盖文件（规格 AC7）：
  - **测试先行**：
    - `tools/stack/test/prod-override.test.ts` 以提交的 `docker compose config` 夹具逐项断言 AC7 清单，包括每个读取 secret 的服务都有数字 `user:`、属主表覆盖全部 secret 文件（规格 019 I1）；
    - `tools/stack/test/approle-delivery.test.ts`：服务角色参数（`secret_id_ttl=48h`、`secret_id_num_uses=40`、/32 绑定）、响应包装、宿主 tmpfs 路径、权限与属主、签发方从不解包、运行日志（安全审查 H2，规格 019 I3）；
    - `packages/secrets/test/approle-unwrap.test.ts`：容器内解包、重启复用、运行中替换、48 小时或次数用尽后拒绝启动、包装已被消费时告警；
    - `packages/secrets/test/openbao-policies.isolation.test.ts` 增加签发身份 `guling-issuer`：只能签发带包装的服务 `secret_id`；读 KV、创建令牌、触碰其他角色或自身角色、放宽 `cidr_list` / `ttl` / `num_uses`、从其他地址登录均被拒；
    - `apps/server/test/openbao-login-check.test.ts` 增加：签发在定时窗口外或来自非预期地址即告警；
    - 交换分区检查的单测（`/proc/swaps` 与 `dmsetup` 夹具）。
  - **实现**：
    - 基础文件：profile `dev`（dev-ports、valkey、sim-model、connector-synthetic）、`GULING_IMAGE_TAG`、tmpfs（T004）；
    - `docker-compose.prod.yml`；`postgres/pg_hba.prod.conf`；`prod.env.example`；
    - `deploy/compose/prod/egress-lock.sh` 与 `guling-egress-lock.service`；
    - migrate 的 `--migrate-only` 与 `pnpm ops:bootstrap-tenant`（口令经标准输入）；
    - `tools/stack` 的 `--prod` 模式：版本检查、不生成本地密钥、要求已引导、探测出站规则、交换检查、启动前运行一次 `secret-issuer`、按属主表 `chown`；
    - 签发身份：`secrets:bootstrap --target compose` 创建 `guling-issuer` 角色、策略 `issuer.hcl` 与 `/etc/guling/issuer/secret_id`（root、0400）；一次性服务 `secret-issuer`（`apps/server/src/secret-issuer-main.ts`，固定地址 172.30.10.17）；`pnpm secrets:renew approle --prod`；宿主定时器 `guling-approle-renew.timer` 与 `guling-issuer-audit.timer`；
    - `packages/secrets` 的容器内解包、tmpfs `secret_id` 复用与运行中替换；
    - `smoke --prod` 子集。
  - **动态验证**：开发栈停止时，以项目 `guling-prodtest` 运行：
    1. `pnpm secrets:bootstrap --target compose`（测试 PGP 密钥，3/5）；
    2. `pnpm stack:up --prod`；
    3. `pnpm stack:smoke --prod`；
    4. `docker compose -p guling-prodtest down -v`。

  验证：上述命令；`pnpm check`。

- [ ] T010 R21 测量（规格 AC8）：
  - **测试先行**：`tools/stack/test/egress-lock.test.ts`（记录型假 iptables，`REQ-EGR-001 出站规则幂等、含 INPUT、先于 Docker 创建、缺失时停止 edge`）。
  - 实现 `egress-lock.sh` 的 `--check` 模式、`guling-egress-lock.service`（`Before=docker.service`）与核对定时器；运维文档写明 firewalld / ufw 的持久化写法（安全审查 H3）。
  - `pnpm stack:r21-measure`（`tools/stack/src/r21-measure.ts`），按设计第 10 节第 1–11 步执行，含宿主地址探测、链被清空、先于 Docker 创建与 secret 文件属主四项；
  - 第 9 步的结论（是否需要 `dns: [127.0.0.1]`）写回设计与覆盖文件；
  - 结果写入 `experiments/results/r21-linux.json`；
  - 冒烟在 `--prod` 下对 edge 外网探测的判定改为"必须失败"（Docker Desktop 上跳过并注明）。

  验证：命令退出码 0（配置 C 的断言全部成立）；结果文件含 A、B、C 三组记录；只删除了 `guling-r21-` 前缀的资源。

- [ ] T011 chart 骨架、values schema 与校验工具——测试先行，再实现（规格 AC1、AC2）：
  - **测试先行**：
    - `tools/chart-check/test/*.test.ts`：以 YAML 夹具覆盖每条策略检查，并断言工具不构造任何禁止的清理命令；
    - `deploy/helm/guling/ci/invalid/*.yaml`：每条 schema 约束一个负例，首行注释写明预期错误；包括出站白名单与 Pod 网段、服务网段、API server、`169.254.0.0/16`、`127.0.0.0/8` 重叠（安全审查 M2），类似密钥的字段（M4），多节点未声明 CNI 加密（M3），运行时与连接器镜像未锁定（M5）；
    - `tools/chart-check/test/schema-secrets.test.ts`：schema 中没有类似密钥的字段。
  - **实现**：
    - `Chart.yaml`、`values.yaml`、`values.schema.json`、`values-k3s-local.yaml`、`ci/production-example.yaml`；
    - `_helpers.tpl`（restricted 安全上下文、固定 IP 校验、`guling.cidrOverlap`、镜像引用）；
    - 全部组件模板（设计第 3、8 节）；
    - OpenBao 配置与策略从 `deploy/compose/openbao` 复制，并由 `chart-check` 比对一致；
    - `tools/chart-check`（使用工作区已有的 `yaml` 2.8.1，不新增依赖）；
    - `tools/k8s/src/tools.ts`（helm、kubeconform、kubectl 的镜像引用只在此处）；
    - `pnpm chart:check`。

  验证：`pnpm chart:check` 通过，且负例全部按预期失败；`pnpm check`。

- [ ] T012 NetworkPolicy 与流量矩阵——测试先行，再实现（规格 AC4）：
  - **测试先行**：`tools/k8s/test/flows.test.ts`：矩阵每一行在 compose 中可达（"新增"两行除外）；反方向差异以快照固定。
  - **实现**：
    - `networkpolicy-default-deny.yaml`；
    - `networkpolicies.yaml`：由 `tools/k8s/src/flows.ts` 的矩阵生成到 `templates/_flows.tpl`，并由 `chart-check` 比对一致；
    - `tools/k8s/src/netcheck.ts`：每个 Pod 附加临时调试容器（不带 `--target`、不挂卷，单测 `tools/k8s/test/netcheck-cmd.test.ts` 断言），逐对穷举允许与拒绝、外部 TCP 与 DNS、元数据地址 / kubelet / API server（安全审查 M2）、无标签探测 Pod、`hostNetwork` 伪造 `X-Forwarded-For`（低项）；结束时滚动重启被探测的工作负载；
    - server 的 `TRUSTED_PROXIES_EXCLUDE`（节点地址与 `cni0` 网关）及其单测。

  验证：`pnpm check`；`pnpm chart:check`；`pnpm k8s:netcheck` 在 T013 中运行。

- [ ] T013 本机 k3s 与部署工具（规格 AC3、AC4、AC5、AC6、AC10）：
  - **实现**：
    - `deploy/k3s/docker-compose.yml`；
    - `pnpm k3s:up` / `k3s:down [--purge]`（前置检查、镜像逐个导入、命名空间与 PSA 标签）；
    - `pnpm k3s:up` 的系统镜像离线目录（按摘要拉取后放入 k3s 数据卷，安全审查 M5）；
    - `pnpm k8s:deploy --env k3s-local`：设计第 7 节第 1–11 步，含安装前检查（RBAC、节点数、交换，`tools/k8s/test/preflight.test.ts`）、NetworkPolicy 生效探测、所有者 Secret 窗口、运行时主机 Secret；
    - `pnpm k8s:smoke`：AC3 全部项，以及 AC5 的身份与 Secret 清单检查（四个例外、Helm 发布记录扫描、裸 Pod 登录告警）、AC10 的持久与 HTTP 失败检查；
    - 本机演示 realm 的导入。
  - **执行**：开发栈停止时依次运行：
    1. `pnpm k3s:up`；
    2. `pnpm k8s:deploy --env k3s-local`（含一次 3/5 测试仪式）；
    3. `pnpm k8s:smoke`；
    4. `pnpm k8s:netcheck`；
    5. 封存 OpenBao 并解封；
    6. `pnpm k3s:down --purge`。

  验证：上述命令全部通过；记录写入进展日志。

- [ ] T014 浏览器端到端在 k3s 上运行（规格 AC9）：
  - e2e 配置支持 `E2E_BASE_URL` 与测试 CA（缺少则补上）；
  - Chromium 使用 `--host-resolver-rules`；
  - 运行登录用例，并新增"兄弟主机抛入 Cookie"用例。

  验证：`pnpm e2e`（compose）与 k3s 上的运行均通过。

- [ ] T015 本地 CI（规格 AC12）：
  - **测试先行**：`tools/ci/test/*.test.ts` 覆盖：
    - 阶段编排；
    - 互斥检查；
    - 清理命令只针对 `guling-ci` 项目、`ci-<短哈希>` 镜像与 worktree；
    - 不构造禁止的清理命令；
    - 报告格式。
  - **实现**：
    - `tools/ci/src/cli.ts` 与 `pnpm ci:local [--with-k3s] [--skip-k3s]`；
    - `tools/stack` 支持项目名参数（`-p`），网络与容器名由项目名推导（`network-checks.ts`、`smoke.ts`）；
    - `--with-k3s` 以 `K3S_PROJECT=guling-ci-k3s` 运行，从不使用也从不删除 `guling-k3s`（单测断言）；
    - `.github/workflows/ci.yml` 改为调用该脚本的参考实现。

  验证：开发栈停止时 `pnpm ci:local --with-k3s` 完整通过一次；报告写入 `.tmp/ci/reports/`；开发栈数据卷未受影响（`pnpm stack:up` 后原有数据仍在）。

- [ ] T016 静默基准（规格 AC13，NFR-PERF-002）：
  - **实现**：`e2e/bench/quiet.ts` 与 `pnpm bench:quiet`，覆盖前置检查、负载采样、作废与重跑、往返时延、4.11 基线（若已合入）、结果文件；以单测覆盖判定逻辑（采样与作废）。
  - **执行**：在静默窗口中运行。
  - **结果处理**：
    - 写入 `experiments/results/quiet-bench-4.6.json` 与进展日志；
    - 计时测试在静默环境仍超限 → 按缺陷修复，不放宽阈值；
    - 得不到有效窗口 → 记录尝试过程，路线图 4.9 补充该项。

  验证：结果文件中 `verdict` 各项与进展日志一致。

- [ ] T017 文档同步：设计"需要同步的文档"中"本规格批准时写入"的全部条目。路线图行文、NFR-SEC-007 与 ADR-0014 / ADR-0021 的补充已在规格修订时写入，此处只核对它们与实现一致，ADR-0030 接受时填入补充的生效日期。条目包括：
  - arc42 第 7、11 章；
  - ADR-0024、ADR-0009 的补充；
  - 规格 015、016、019 的修订记录（只追加）；
  - 需求注；
  - 运维文档；
  - CLAUDE.md 完成的定义；
  - 术语表。

  验证：`pnpm docs:check`；文档一致性审查。

- [ ] T018 运行完成的定义中的全部检查，更新路线图与进展日志：
  - `pnpm check`、`pnpm chart:check`、`pnpm test:contract`、`pnpm test:isolation`；
  - `pnpm stack:up && pnpm stack:smoke`；
  - `pnpm ci:local --with-k3s`；
  - `pnpm e2e`；
  - 安全审查（身份、密钥例外、网络矩阵、Cookie、出站规则）与文档一致性审查；跳过的检查在提交说明中写明原因与风险；
  - 路线图 4.6 状态改为 `done`；静默基准无窗口时改为 `done`，并在 4.9 登记复测。

  验证：命令输出与审查结论记入进展日志。
