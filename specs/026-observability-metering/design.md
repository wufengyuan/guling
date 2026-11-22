---
status: approved (autonomous, 2026-11-15)
spec: 026-observability-metering
adrs: [ADR-0031, ADR-0003, ADR-0004, ADR-0014, ADR-0006, ADR-0009, ADR-0010, ADR-0011, ADR-0016, ADR-0018, ADR-0020, ADR-0023, ADR-0024, ADR-0026, ADR-0027, ADR-0030]
---

# 可观测、告警外发、按空间 / 成员计量与成本报表 设计

决策记录见 [ADR-0031](../../docs/02-architecture/adr/0031-observability-alerting-model-attribution.md)（proposed）。ADR-0031 修订 ADR-0014（工作目录别名，条件性）、ADR-0020、ADR-0024、ADR-0030，修订文本写在 ADR-0031 中。

## 方案

### 1. 组件、版本与资源

**原则**：

- 每个组件都要回答"去掉它，用已有的东西能不能做到"（宪章 5）。
- 只用在域内运行的开源组件。
- **版本锁定是 T001 的硬性闸门**（与规格 025 相同）：
  - 下表每一个第三方引用，都必须在首次使用前由 T001 锁定：镜像摘要、Grafana 插件的版本与 SHA-256、`@opentelemetry/*` 的精确版本；
  - 规格 025 的锁定测试 `tools/chart-check/test/pinning.test.ts` 扩展扫描范围：obs 的 compose 文件、`deploy/docker/grafana.Dockerfile`（`FROM` 与插件下载的校验和）、`vmalert-tool` 的调用、`packages/telemetry/package.json`（不得出现范围版本）；
  - 新测试名：`REQ-OPS-005 / NFR-SEC-006 obs 的每个第三方引用都已锁定`。
  - 规格 025 尚未合入时，该测试先由本步以同名文件建立，规格 025 合入时合并。

| 组件 | 版本（2026-11-15，T001 锁摘要） | 作用 | 为什么不能省 | mem_limit / cpus | 稳态（估） | 磁盘 |
|---|---|---|---|---|---|---|
| OTel Collector（contrib） | `<T001：0.1xx 稳定版>` | 唯一的遥测接收方：每服务一个带令牌的接收端；覆盖 `service`；指标名白名单；第二道清洗；读取宿主告警文件、OpenBao 审计文件、Grafana 日志文件 | 后端的写接口与查询接口在同一端口、不鉴权，不能让服务直接写；文件读取也只有它能做 | 384m / 0.5 | 150 MiB | 1 GiB |
| VictoriaMetrics（单机） | `v1.148.9`（LTS） | 指标；OTLP 接收；采集 Alertmanager、vmalert、Collector 的自身指标 | 比例与基线类阈值需要指标 | 512m / 1 | 150 MiB | 90 天 < 5 GiB |
| VictoriaLogs（单机） | `v1.53.<T001>` | 日志，186 天 | NFR-CMP-002 与规格 019 的 OpenBao 审计转存 | 512m / 1 | 150 MiB | 默认上限 20 GiB |
| Jaeger v2（Badger） | `2.22.0` | 链路 | REQ-OPS-005 第 1、2 条；VictoriaTraces 仍为 0.x | 384m / 0.5 | 150 MiB | 7 天 < 3 GiB |
| vmalert | `v1.148.9` | 规则评估 | `vmalert-tool unittest` 让规则可测试 | 128m / 0.25 | 30 MiB | — |
| Alertmanager | `v0.35.0` | 分组、去重、静默、外发 | vmalert 只会发 Alertmanager 协议；不用它就要自写通知与重试 | 128m / 0.25 | 30 MiB | 5 天 |
| Grafana | `13.3.1`，加 VictoriaLogs 数据源插件 `<T001 版本与 SHA-256>`，构建为 `guling-grafana` | 唯一需要登录的运维界面 | 否则要分别暴露三个不鉴权的界面 | 384m / 0.5 | 150 MiB | 账户数据卷 |
| `alert-sink`（仅本地与冒烟） | `guling-sim-model` 镜像的新入口 | 记录收到的告警 | — | 64m | — | — |

- **合计**：`mem_limit` 2.43 GiB，稳态约 0.8–1.0 GiB。
- **Grafana 许可**：AGPLv3。以独立进程运行未修改的上游版本。
- **加固**：
  - 非 root、`cap_drop: [ALL]`、`no-new-privileges`；
  - 根文件系统只读（例外由 T001 实测后列出）；
  - VictoriaMetrics、VictoriaLogs 的管理端点（删除、快照、强制合并等）用随机密钥保护；
  - Jaeger 只启用 `otlp` 接收与查询扩展。

**OpenTelemetry 的程度**：

- 进程内只用官方 JS SDK 的 `api`、`sdk-trace-base`、`sdk-metrics`、`sdk-logs`、`resources`、`core`，以及 OTLP/HTTP **JSON** 导出器。
- 不用 `sdk-node`，不用自动插桩。
- `@opentelemetry/*` 只允许出现在 `packages/telemetry` 中（依赖规则）。

**新包 `packages/telemetry`**：

- `initTelemetry({ service, version, env, endpoint?, token? })`：缺少端点或令牌即返回空实现。
- `logger(service)`：结构化日志。
  1. 按本服务的字段白名单删除未登记字段，并计数；
  2. 对字符串值执行清洗；
  3. 把错误对象规约为 `{ error.type, error.code }`；
  4. 写标准输出，并经 OTLP 导出。两路内容相同。
  - 对 `level: alert|fatal` 递增 `guling_alert_events_total`。
- `metrics`：实现 `packages/core` 新增的窄接口 `MetricsPort`（counter / histogram / gauge）。core 不依赖 OpenTelemetry。
- `tracing`：
  - `withSpan`、`currentTraceId`、`traceparent` 的注入与提取；
  - 属性经白名单过滤；
  - 不提供 `recordException`，状态只设码，不设消息。
- `flush(timeoutMs)`。

### 2. 网络、接收端与访问

**compose 地址**：

- 以下地址按 `deploy/compose/docker-compose.yml` 与规格 018–025 已使用的地址核对：app 网络上 .10 .15 .16 .17 .20 .25 .30 .50 .60 .70 .71 .72 .73 .80 已被占用，`ip_range` 为 .128/25。
- T001 再核对一次。

| 网络 | 成员与地址 | 说明 |
|---|---|---|
| app 172.30.10.0/24 | collector **172.30.10.90** | 每服务一个 OTLP 接收端：server `:4318`、data-plane `:4319`、model-gateway `:4320`、archiver `:4321`（含 Kubernetes CronJob `openbao-login-check`，使用 archiver 之外的独立令牌与端口 `:4322`） |
| obs 172.30.60.0/24（新，internal） | collector .10、victoria-metrics .20、victoria-logs .21、jaeger .22、vmalert .30、grafana .40 | 后端只在此网络 |
| alerting 172.30.63.0/24（新，internal） | vmalert .30、alertmanager .31、victoria-metrics .20（只采集 Alertmanager 的 `/metrics`） | 只有 vmalert 能向 Alertmanager 发送告警；Grafana 不在此网络 |
| obs-ui 172.30.61.0/24（新，internal） | grafana .40、edge .10 | edge 只到达 Grafana |
| alert-out 172.30.62.0/24（新） | alertmanager .31，alert-sink .90（仅本地） | 本地：internal。单机生产：非 internal，出站由 `egress-lock` 限定到登记的接收方 |

- kernel 与 connectors 网络**不加入任何 obs 组件**（安全审查 M1）。

**接收端的鉴别与限制**（安全审查 H1）：

- **令牌**：每个服务一个随机令牌（`glo_` 加 256 位随机值的 base64url），存放在 OpenBao `platform/<服务>/otlp-token`。
  - 落在该服务已有的策略范围 `platform/<服务>/*` 内，服务自己读取；
  - Collector 不是 OpenBao 客户端，由渲染入口（规格 025 的 `render-secrets-main.ts`；compose 中由 `stack:up` 渲染到只挂载给 Collector 的内存文件）取得全部令牌，新增策略 `guling-render-collector`：只读 `platform/data/{server,data-plane,model-gateway,archiver,openbao-login-check}/otlp-token`；
  - 本地由 `stack:up` 生成并按规格 019 的方式播种（只写不存在的路径）。
- **每个接收端一条独立流水线**：
  1. `bearertokenauth`：令牌不符即拒绝；
  2. `memory_limiter`；
  3. `resource`：**覆盖** `service.name` 为该接收端对应的服务名，写入 `guling.ingress=app`；
  4. `filter`：
     - 指标名不在该服务的白名单内即丢弃，白名单见第 4 节的指标表"来源"列；
     - span 事件全部删除；
  5. `redaction`：资源、span、日志记录的属性按白名单与"不得出现"模式处理；
  6. `batch`。
  - 导出器的 `sending_queue` 按接收端分开（每个流水线一组导出器实例），队列满即丢弃。一个服务的洪泛不会挤占其他服务。
  - `max_request_body_size: 4 MiB`。
  - T001 验证 Collector 能否在 `resource` 处理器中覆盖接收端身份，以及每流水线导出器是否独立排队；不能则改为每服务一个 Collector 实例（相应增加内存预算）。
- **宿主级文件**（只读挂载）：
  - `/var/log/guling/alerts/*.jsonl`：`service` 取文件名；
  - `baoaudit` 卷：`service=openbao-audit`；
  - Grafana 日志卷：`service=grafana`。
  - 统一写 `guling.ingress=host`。
  - 写这些文件的进程：宿主脚本（root）；一次性检查容器只以读写方式挂载它自己的那一个文件；OpenBao；Grafana。
- **runtime-host 指标**：
  - server 每 30 秒经现有的已鉴权 runtime-host 接口（`GET /v1/status` 扩展为带进程指标：实例数、重启次数、RSS、CPU）拉取；
  - 以 `service=runtime-host` 经 server 的接收端导出。Collector 对 server 接收端放行这组指标名。
  - runtime-host 不连接任何 obs 组件。
- **连接器**：
  - mcp-kit 在每个响应中加 `Server-Timing: guling;dur=<毫秒>;desc=<结果码>`，结果码为枚举；
  - data-plane 在 `connector.request` span 之下生成 `connector.tool` 子 span（开始时间按耗时回推），属性 `guling.connector` 取 `CONNECTORS` 清单中的精确名称（不是通配）；
  - 连接器不发送任何遥测。

**运维入口与 Grafana**（安全审查 M3）：

- **入口**：edge 的第三个监听 `8082`，只反向代理到 Grafana。
  - 本地为 `127.0.0.1:${OBS_PORT:-18082}`（与工作台不同源）；
  - 单机生产以独立主机名 `OBS_HOSTNAME` 与独立证书，绑定管理网段地址 `OBS_BIND`；
  - Kubernetes 中为独立主机名的 Ingress，并带来源地址白名单；
  - 去掉古灵 Cookie。
- **账户**：每位运维一个本地账户，没有共用管理员。
  - 首次启动时，Grafana 以随机的一次性管理员口令初始化。口令写在只挂载给 Grafana 与 `obs:grafana-user` 的内存文件中，不进入 OpenBao。
  - `pnpm obs:grafana-user init <姓名>` 用它创建第一位运维管理员，然后删除内置的 `admin` 账户，并删除口令文件。
  - 之后由运维管理员以自己的账户执行 `pnpm obs:grafana-user add|disable <姓名>`。新账户的初始口令只显示一次，首次登录强制修改。
  - 因此**不设** `platform/grafana/admin`（初稿中的路径作废）。
  - T001 核对 Grafana 13 中删除内置管理员与"首次登录修改口令"的做法。
- **配置**：
  - 关闭匿名、注册、Gravatar、更新检查、使用统计、新闻；
  - 数据源以文件预置并锁定（`editable: false`）；
  - 普通运维为 Viewer，不能编辑面板与数据源；
  - Grafana 日志（含登录成功与失败）写入日志卷，经 Collector 转存到 VictoriaLogs。
- **Alertmanager**：Grafana 不在 `alerting` 网络上，不能查看或创建静默；静默只能在容器内以 `amtool` 创建（运维文档）。

**Alertmanager 的出站**（单机生产 compose；扩展规格 025 的 `egress-lock.sh`）：

```sh
# gl-alert: only to registered receivers (rendered, IPs only), nothing else, never the host itself.
while IFS=, read -r ip proto port; do
  $t -C DOCKER-USER -i gl-alert -d "$ip" -p "$proto" --dport "$port" -m conntrack --ctstate NEW -j RETURN 2>/dev/null \
    || $t -I DOCKER-USER 1 -i gl-alert -d "$ip" -p "$proto" --dport "$port" -m conntrack --ctstate NEW -j RETURN
done < /etc/guling/alert-receivers
$t -C DOCKER-USER -i gl-alert ! -o gl-alert -m conntrack --ctstate NEW -j DROP 2>/dev/null \
  || $t -A DOCKER-USER -i gl-alert ! -o gl-alert -m conntrack --ctstate NEW -j DROP
$t -C INPUT -i gl-alert -m conntrack --ctstate NEW -j DROP 2>/dev/null || $t -I INPUT 1 -i gl-alert -m conntrack --ctstate NEW -j DROP
```

- 检查定时器同样覆盖这些规则。规则缺失时停止 Alertmanager，并写 `egress-lock.missing`；外发随之中断，由外部 Watchdog 发现。
- **Kubernetes**：
  - chart 的 `obs.enabled` 在生产 values 的 schema 中必须为 `true`；
  - NetworkPolicy 与上表等价：Alertmanager 的出站只到 `obs.alertReceivers[]` 的 CIDR 与端口；Alertmanager 的入站只来自 vmalert；Collector 的入站只来自四个服务与 CronJob 的 Pod 标签；
  - 其他 obs Pod 没有出站。

### 3. 埋点与链路衔接

| 服务 | span | 父 | 关键属性 |
|---|---|---|---|
| server | 每个 HTTP 请求 `<METHOD> <route 模板>` | 无（不信任入站的 `traceparent`） | `http.route`、`http.response.status_code`、`guling.tenant_id` |
| server | `session.turn` | 发消息请求 | `guling.tenant_id`、`guling.outcome` |
| server | `runtime-host.<操作>`（客户端 span） | 当前 span | `http.route`、`guling.outcome` |
| data-plane | `tool.call` → `pep.decide`、`connector.request` → `connector.tool`（代生成） | 会话的 `turn_trace` | `guling.tool`、`guling.connector`、`guling.decision`、`guling.reason`、`guling.outcome`、`guling.tenant_id` |
| model-gateway | `gen_ai.chat` | 归属到的会话的 `turn_trace` | `gen_ai.request.model`、`gen_ai.usage.*`、`guling.backend`、`guling.egress`、`guling.outcome` |
| archiver | `archive.round` | 无 | `guling.outcome` |
| 写审计的 span | — | — | `guling.audit.seq`（整数或整数数组） |

**跨越内核的衔接**：

- 迁移 0025 增加 `sessions.turn_trace` 与 `sessions.turn_started_at`。
- server 在把消息交给内核之前写入这两列（与现有的会话状态更新同一语句）。
- data-plane 经 `auth_kernel_credential` 的返回取得这两列：
  - 30 分钟以内以它为父；
  - 否则另起新 trace，记 `guling.trace.orphan=true`。
- 会话结束时置空。
- 这两列不进入内核、模型上下文、事件与接口响应。

**审计关联**（文档审查第 1 项：不改审计表）：

- `AuditSink.record` 改为返回 `{ seq }`：插入语句加 `returning seq`，环境事务内同样适用。
- 调用方在当前 span 上追加 `guling.audit.seq`，并在同一调用点的日志中写 `auditSeq`。
- 审计表、链哈希输入、检查点、归档与取证包都不变。ADR-0016、NFR-SEC-005、REQ-AUD-001 不受影响。
- 控制台审计页（平台管理员）的"查看链路"链接按模板 `OBS_TRACE_SEARCH_URL` 生成：Grafana Explore 中 Jaeger 数据源的标签检索 `guling.tenant_id=<租户> guling.audit.seq=<序号>`。
- 不新增接口字段：`AuditEntry` 已有 `seq`。

**对外的 `traceparent`**：

- 网关转发模型请求时只复制自己构造的头集合，`traceparent`、`tracestate`、`baggage` 从不出现在发往后端的请求中（测试：后端桩记录的请求头）。
- server 调用外部 IdP 时同样不带。

**采样**：默认 100%（`parentbased_always_on`），可调。

### 4. 遥测内容规则

**指标**（Prometheus 侧名称，T001 按 VictoriaMetrics 的实际转换结果校正）：

| 指标 | 类型 | 标签 | 唯一来源（接收端白名单） |
|---|---|---|---|
| `guling_process_up` | gauge | `service` | 每个服务本身（runtime-host 由 server 代发，`service=runtime-host`） |
| `guling_alert_events_total` | counter | `service`、`event`、`level` | 各服务；宿主文件 |
| `http_server_request_duration_seconds` | histogram | `service`、`route`、`method`、`status_class` | server、data-plane、网关 |
| `guling_pep_decisions_total` | counter | `tenant_id`、`decision`、`reason` | data-plane |
| `guling_tool_call_duration_seconds` | histogram | `outcome` | data-plane |
| `guling_egress_decisions_total` | counter | `tenant_id`、`outcome`、`backend` | model-gateway |
| `gen_ai_client_token_usage` | histogram | `gen_ai_token_type`、`model`、`backend`、`egress`、`tenant_id` | model-gateway |
| `gen_ai_client_operation_duration_seconds` | histogram | `model`、`backend`、`outcome` | model-gateway |
| `guling_metering_requests_total` | counter | `attributed`、`level`（`member` / `space` / `none`） | model-gateway |
| `guling_metering_unattributed_total` | counter | `reason` | model-gateway |
| `guling_metering_write_failures_total` | counter | — | model-gateway |
| `guling_audit_write_failures_total` | counter | `path` | server、data-plane、model-gateway |
| `guling_instance_restarts_total` | counter | `tenant_id`、`kind` | server |
| `guling_instances` | gauge | `status` | server |
| `guling_runtime_host_*`（实例数、RSS、CPU） | gauge | — | server（代发） |
| `guling_db_pool_connections` | gauge | `state` | 每个连库服务 |
| `guling_db_pool_acquire_timeouts_total` | counter | — | 每个连库服务 |
| `guling_db_server_connections`、`guling_db_server_max_connections` | gauge | — | server |
| `guling_job_last_success_timestamp_seconds` | gauge | `job` | archiver（`job=archiver`）、`openbao-login-check`（`job` 与之同名）；宿主文件（`openbao-audit-check`、`egress-lock-check`） |
| `guling_telemetry_redactions_total`、`guling_telemetry_fields_dropped_total`、`guling_telemetry_export_dropped_total` | counter | `kind` | 每个服务 |

- `service` 与 `guling_ingress` 由 Collector 写入，发送方无法设置。
- **白名单按服务定义**：接收端只放行本表中以该服务为来源的指标名，`job` 的取值也按服务限定（archiver 只能写 `job=archiver`，由 `filter` 的条件表达式检查）。
- **连接池**：`packages/db` 设 `connectionTimeoutMillis: 5000`，获取超时即请求失败（503），并计数。这是行为变更：原来是无限等待。
- **标签值约束**：枚举、目录名正则、UUID（只限 `tenant_id`）、路由模板；其他值记为 `invalid`。每个指标 `cardinalityLimit: 2000`。

**日志字段白名单**（安全审查 H2）：

- 公共字段：`time`、`level`、`event`、`service`、`traceId`、`spanId`、`auditSeq`、`error.type`、`error.code`、`category`、`reason`、`code`、`outcome`、`count`、`lagDays`、`step`、`phase`、`kind`、`tool`、`connector`、`rules`（规则名数组）、`model`、`backend`、`status`、`path`（路由模板或 OpenBao 挂载前缀）、`checkpointSeq`。
- 标识字段（L1，排查需要）：`tenantId`、`tenantCode`、`spaceId`、`memberId`、`sessionId`、`instanceId`、`approvalId`、`grantId`、`breakGlassId`、`executorId`、`object`（归档对象键：只含租户与日期）。
- **各服务的白名单**是公共字段与标识字段的子集，加上按服务登记的少量字段，登记在 `packages/telemetry/src/fields.ts`。
- 未登记字段一律删除，并计数。
- **作用范围**：标准输出与导出同样适用。server 的 pino 由 `logger` 的序列化器接管：
  - 请求日志只保留 `method`、`route`（模板）、`statusCode`、`responseTime`；
  - 去掉 `remoteAddress`、`remotePort`、`host`、`url`。
- **错误规约**：
  - `error` 字段（Error 对象或字符串）一律改写为 `error.type`（`DomainError` 的码、`KernelError` 的标准码、`pg` 的 SQLSTATE 或 `Error` 的类名）与可选的 `error.code`。消息原文与栈不进入任何输出。
  - 现有约 40 处 `error: String(error)` / `errorText(error)` 调用点由 T006 逐一改写，静态测试禁止新的调用。
  - 注意：`errorText` 在规格 018 的归档服务中用于审计以外的告警细节，改写后排查依赖 `error.type` 与 `step`。如需原文，由运维在容器内以调试级别复现（运维文档）。
- **span**：
  - 属性白名单：`service.*`、`deployment.environment`、`http.route`、`http.request.method`、`http.response.status_code`、`gen_ai.request.model`、`gen_ai.operation.name`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、`guling.*`（`tenant_id`、`tool`、`connector`、`decision`、`reason`、`outcome`、`backend`、`egress`、`audit.seq`、`trace.orphan`）、`error.type`；
  - 不记录 span 事件，不记录状态消息。
- **日志正文**：只允许事件名（进程内保证并测试）。Collector 的 `redaction` 处理器只作用于**属性**，不处理日志正文（更正初稿的说法）。

**"不得出现"模式**（进程内 `packages/telemetry/src/scrub.ts`；Collector 的 `redaction.blocked_values` 由 `pnpm obs:render` 从同一源生成）：

| 类别 | 模式 |
|---|---|
| `credential` | `\bg(ls\|ws)2?_[A-Za-z0-9_-]{20,}`（`gls_`、`gls2_`、`gws_`、`gws2_`）；`\bglm[34]?_[A-Za-z0-9._-]{20,}`（`glm_`、`glm3_`、`glm4_`）；`\bhv[sbr]\.[A-Za-z0-9_-]{20,}`；`Bearer\s+\S{16,}`；`-----BEGIN [A-Z ]*PRIVATE KEY-----`；OTLP 令牌（按其前缀 `glo_`） |
| `handle` | 方案 1 与方案 2 的句柄格式（取自 `packages/crypto` 的句柄正则；两种方案格式相同时只有一条，T001 确认） |
| `cn-id` | 18 位身份证号（含校验位） |
| `mobile` | 中国大陆手机号 |
| `registered` | 部署登记的标识格式（与网关同一来源） |
| `workspace-uuid-path` | `<WORKSPACE_ROOT>/<UUID>/…`（防止工作目录被写进日志；AC17 之后为别名路径，同样屏蔽） |

- 命中即替换为 `[redacted:<类别>]`，并计数；计数 > 0 即 `TelemetryRedactionsSeen`。
- **哨兵**（冒烟）：每一类各一个合成值。另构造一次含哨兵文本的上游错误（脚本化模型返回带哨兵的 500 正文、合成连接器返回带哨兵的错误），验证错误规约。
- **杂凑**：`handle.collision` 改记 `handlePrefix = CryptoSuite.hash.hex(handle).slice(0, 8)`。遥测中不另做其他杂凑（客户端 IP 直接去掉）。原语登记到规格 021（第 10 节）。

### 5. 告警

#### 5.1 告警目录

**严重级别**：`C` = critical（立即外发），`W` = warning（汇总外发）。

| 事件 | 级别 | 来源 | 事件 | 级别 | 来源 |
|---|---|---|---|---|---|
| `audit.write-failed` | C | server、data-plane、网关 | `audit.checkpoint-failed` | C | archiver |
| `audit.archive-failed` | C | archiver | `audit.archive-mismatch` | C | archiver |
| `audit.worm-probe-failed` | C | archiver | `audit.chain-broken` | C | archiver |
| `audit.archive-lagging` | C | archiver | `audit.break-acked` | W | archiver |
| `archive.round-failed` | W | archiver | `archive.backfill-pending`（fatal） | C | archiver |
| `archiver.config-refused`（fatal） | C | archiver | `session.purge-mismatch` | C | archiver |
| `session.purge-failed` | W | archiver | `session.purge-stalled` | W | archiver |
| `secrets.unavailable`（fatal） | C | 各 OpenBao 客户端 | `secrets.<reason>`（`SecretsFatalReason` 全部取值） | C | 同上 |
| `secrets.unwrap-failed` | C | 同上（规格 025） | `handle.key-mismatch`（fatal） | C | data-plane |
| `internal.token-rejected` | C | server、data-plane | `credential.rejected`（仅 `instance-mismatch`） | C | data-plane |
| `pep.config-invalid` | C | data-plane | `pep.pdp-invalid` | C | data-plane |
| `pep.failed` | C | data-plane | `egress.check-failed` | C | 网关 |
| `gateway.failed` | W | 网关 | `model.key-unavailable` | W | 网关 |
| `handle.collision` | C | data-plane | `handle.echo` | W | data-plane |
| `handle.store-failed` | W | data-plane | `handle.integrity-failed` | C | data-plane |
| `handle.reveal-denied` | W | data-plane | `handle.reveal-limit-hit` | W | data-plane |
| `handle.reveal-anomaly` | C | data-plane | `handle.reveal-bucket-full` | W | data-plane |
| `crypto.integrity-failed` | C | server、data-plane | `crypto.dek-mismatch` | C | archiver |
| `crypto.unavailable` | C | server、data-plane | `crypto.dek-unavailable` | C | data-plane |
| `crypto.dek-create-failed` | W | server | `crypto.dek-churn` | W | server |
| `crypto.backfill-identity-outside-window` | C | server | `crypto.kek-version-conflict` | C | 运维命令 |
| `oidc.insecure-http-allowed` | W | server | `oidc.discovery-failed` | W | server |
| `oidc.login-failed-audit` | C | server | `oidc.login-not-committed` | W | server |
| `instance.restart-gave-up` | C | server | `instance.recover-gave-up` | C | server |
| `instance.host-unreachable` | C | server | `instance.remove-failed` | W | server |
| `instance.failure-handler-failed` | W | server | `instance.recovery-handler-failed` | W | server |
| `instance.recycled` | W | server | `credential.revoke-failed` | C | server |
| `session.recovery-abandoned` | W | server | `session.recovery-failed` | W | server |
| `session.event-dropped`（仅 `permission.requested`） | W | server | `session.interrupt-failed` | W | server |
| `session.ended-listener-failed` | W | server | `session.close-failed` | W | server |
| `session.sweep-failed` | W | server | `session.event-lost` | W | server |
| `session.event-truncated` | W | server | `break-glass.sweep-failed` | C | server |
| `break-glass.end-failed` | C | server | `space-grant.sweep-failed` | C | server |
| `approval.sweep-failed` | W | server | `approval.withdraw-failed` | W | data-plane |
| `tool.write-dispatch-failed` | W | server | `tool.write-sweep-failed` | W | server |
| `tool.write-late` | W | data-plane | `write.execute-failed` | W | data-plane |
| `catalog.duplicate-name` | W | data-plane | `instructions.render-refused` | W | server |
| `executor.seal-error` | W | data-plane | `config.invalid`（fatal，连接器） | C | 只在连接器标准输出中（连接器不导出遥测，偏离第 12 项）；由 data-plane 的目录刷新失败与 `catalog.*` 间接发现 |
| `openbao.issuer-unexpected-use` | C | 宿主文件 | `openbao.login-unexpected-pod` | C | CronJob（独立接收端） |
| `egress-lock.missing` | C | 宿主文件 | `telemetry.uncatalogued` | W | 各服务 |

- 规格 022 / 024 实现时新增的事件，由目录测试强制登记。默认规则：涉及失败即拒绝的为 C。

#### 5.2 规则文件

- `deploy/obs/rules/generated/events.yml`：由 `pnpm obs:rules` 从目录生成。每条规则限定可信来源：
  ```yaml
  - alert: GulingEvent_audit_write_failed
    expr: sum by (service) (increase(guling_alert_events_total{event="audit.write-failed", guling_ingress="app", service=~"server|data-plane|model-gateway"}[5m])) > 0
    labels: { severity: critical, event: audit.write-failed }
  ```
  `service` 的取值来自目录中该事件的"来源"列。宿主事件用 `guling_ingress="host"`。
- `deploy/obs/rules/thresholds.yml`：五项告警、平台规则与记录规则。
- `deploy/obs/rules/tests/*.test.yml`：`pnpm obs:rules-test`（`vmalert-tool unittest`）。
- `pnpm check` 中的 `obs:rules:check` 检查：
  - 生成结果一致；
  - 每条规则的每个选择器都含 `guling_ingress` 与 `service` 限定；
  - 每条阈值规则都有触发、不触发与"不可信来源不触发"三类用例。

#### 5.3 五项告警

```yaml
- record: guling:egress_deny_ratio:15m
  expr: |
    sum by (tenant_id) (increase(guling_egress_decisions_total{guling_ingress="app", service="model-gateway", outcome="denied"}[15m]))
    / clamp_min(sum by (tenant_id) (increase(guling_egress_decisions_total{guling_ingress="app", service="model-gateway", outcome=~"allowed|denied"}[15m])), 1)
# :24h 与 pep（service="data-plane"，分母 decision=~"allow|deny"）同理

- alert: InstanceRestartLoop
  expr: sum by (tenant_id) (increase(guling_instance_restarts_total{guling_ingress="app", service="server"}[10m])) >= 3
  labels: { severity: critical }
- alert: EgressDenyRateSpike
  expr: |
    guling:egress_deny_ratio:15m > 0.2
    and guling:egress_deny_ratio:15m > 3 * guling:egress_deny_ratio:24h
    and sum by (tenant_id) (increase(guling_egress_decisions_total{guling_ingress="app", service="model-gateway", outcome="denied"}[15m])) >= 10
  labels: { severity: critical }
- alert: AuditWriteFailed
  expr: sum by (service) (increase(guling_audit_write_failures_total{guling_ingress="app", service=~"server|data-plane|model-gateway"}[5m])) > 0
  labels: { severity: critical }
- alert: PepDenyRateSpike
  expr: |
    guling:pep_deny_ratio:15m > 0.3
    and guling:pep_deny_ratio:15m > 3 * guling:pep_deny_ratio:24h
    and sum by (tenant_id) (increase(guling_pep_decisions_total{guling_ingress="app", service="data-plane", decision="deny"}[15m])) >= 20
  labels: { severity: warning }
- alert: DbConnectionsExhausted     # kind: pool-pending
  expr: max by (service) (guling_db_pool_connections{guling_ingress="app", state="pending"}) > 0
  for: 2m
- alert: DbConnectionsExhausted     # kind: acquire-timeout
  expr: sum by (service) (increase(guling_db_pool_acquire_timeouts_total{guling_ingress="app"}[5m])) > 0
- alert: DbConnectionsExhausted     # kind: server
  expr: max(guling_db_server_connections{guling_ingress="app", service="server"}) / max(guling_db_server_max_connections{guling_ingress="app", service="server"}) > 0.9
  for: 5m
```

**阈值依据**：

- 实例重启 3 次与运行时池"3 次即放弃"一致。
- 出域与 PEP 的比例与下限为试点初值；要求超过 24 小时基线的 3 倍，以识别"突增"；基线为 0 时退化为固定下限。
- 试点 30 天后复核，写入运维文档。
- PEP 拒绝率突增为 warning：拒绝说明控制在生效，突增提示的是探测或配置错误。出域拒绝率突增为 critical：它提示有真实标识正被送往出域模型。

#### 5.4 平台规则

| 告警 | 条件 | 级别 |
|---|---|---|
| `Watchdog` | `vector(1)`；注解带 `count(alertmanager_silences{state="active"} == 1)` 的当前值（VictoriaMetrics 采集 Alertmanager 的指标） | `watchdog` 接收方 |
| `SilenceActive` | `max(alertmanager_silences{state="active"}) > 0` | W |
| `ServiceTelemetryMissing` | 对预期服务清单（server、data-plane、model-gateway，以及由 server 代发的 runtime-host）：`absent_over_time(guling_process_up{guling_ingress="app", service="…"}[3m])` | C |
| `JobMissed` | 每个 `job` 以其可信来源选择（archiver → `service="archiver"`；宿主任务 → `guling_ingress="host"`）：`time() - max_over_time(…[3d]) > 3 × 周期`（archiver：轮间隔或 CronJob 计划；`openbao-audit-check` 15 分钟；`openbao-login-check` 5 分钟；`egress-lock-check` 30 秒） | C |
| `AlertDeliveryFailing` | `increase(alertmanager_notifications_failed_total[15m]) > 0` | C |
| `MeteringUnattributedHigh` | 能力不是 `none` 时，1 小时内未归属占比 > 5% | W |
| `TelemetryRedactionsSeen`、`TelemetryUncataloguedEvent` | 计数 > 0 | W |
| `TelemetryIngestRejected` | Collector 的认证失败或 `filter` 丢弃在 15 分钟内 > 0 | C |
| `LogStorageNearFull` | VictoriaLogs 磁盘用量 > 80% 上限 | W |

#### 5.5 路由与接收方

- `alertmanager.yml` 由 `pnpm obs:render` 生成（compose 与 chart 共用同一生成器）：
  ```yaml
  obs:
    alertReceivers:
      critical: [{ type: smtp, to: ops-oncall@hospital.local, smarthost: 10.1.2.3:587, tls: { caFile: /etc/guling/obs/smtp-ca.pem, serverName: mail.hospital.local } }]
      warning:  [{ type: smtp, to: ops@hospital.local, smarthost: 10.1.2.3:587, tls: { caFile: …, serverName: … } }]
      watchdog: [{ type: webhook, url: https://10.1.5.6/heartbeat/guling, tls: { caFile: …, serverName: hb.hospital.local }, tokenRef: platform/obs/watchdog-token }]
    alertReceiversAllowed: [10.1.0.0/16]
    deploymentCidrs: [172.30.0.0/16]   # Kubernetes 中由 chart 填入 Pod 与 Service 网段
  ```
- **渲染时拒绝**：
  - 接收方类型不是 `smtp` / `webhook`；
  - SMTP 未强制 TLS；webhook 不是 `https`；
  - 缺少 `caFile`；地址为 IP 时缺少 `serverName`；`insecure_skip_verify` 一律拒绝；
  - 地址或解析结果不在 `alertReceiversAllowed` 中，或不是私有地址（与规格 022 的域内地址判定同一规则，实现时把 `apps/model-gateway/src/backend-address.ts` 的判定移到 `packages/core` 共用）；
  - 地址落在 `deploymentCidrs`、OpenBao、数据库或任一服务的固定地址上；
  - 生产缺少 `watchdog` 接收方。
- **Watchdog 令牌**：放在 OpenBao `platform/obs/watchdog-token`，由渲染入口取出，写入只挂载给 Alertmanager 的内存文件。新增策略 `guling-render-alertmanager`：只读 `platform/data/obs/watchdog-token`。
- **路由与模板**：
  - `group_by: [alertname, event, service, tenant_id]`；
  - critical：`group_wait: 10s`、`repeat_interval: 1h`；warning：`group_interval: 5m`、`repeat_interval: 12h`；Watchdog：`repeat_interval: 5m`；
  - 自定义模板只输出 AC9 列出的字段。
- **抑制**：服务失联期间，抑制同一服务的 warning。

#### 5.6 宿主级告警文件

- **格式**：宿主脚本与一次性检查写 `/var/log/guling/alerts/<组件>.jsonl`。每行 `{ time, level, event, service }`；心跳行 `{ "level": "info", "event": "job.succeeded", "job": "<名称>" }`。
- **规格 025 的变化**：规格 025 中的 `/var/log/guling/egress-lock.log` 改为该路径（syslog 照写）。若 4.6 先合入，由本步修改其实现与运维文档。
- **轮转**：logrotate 保留 14 天。
- **Collector**：`filelog` 解析 JSON，`count` 连接器生成 `guling_alert_events_total{guling_ingress="host"}` 与心跳。心跳时间戳的写法由 T001 验证；做不到则由宿主脚本写 Prometheus 文本文件，由 Collector 的 `prometheus` 接收器读取文件，同样标为 `host`。

### 6. 计量归属与内核实验

#### 6.1 约束

- 不改 DSH、不读 DSH_HOME、不使用插件 API；网关不引用 kernel-dsh；归属不影响请求。
- 实例按 `(租户, 内核版本, profile)` 共享。profile 相同的不同空间共用实例（`routeKeyOf`），所以实例本身**不能**唯一确定空间。

#### 6.2 实验 V7

| # | 问题 | 方法 | 记录 |
|---|---|---|---|
| Q1 | 是否有按会话变化的请求头 | 同一实例两个并发会话，每轮多步 | 头名集合；值是否按会话不同、是否等于 ACP `sessionId` |
| Q2 | 请求体顶层是否有按会话变化的字段 | 同上 | 键集合；候选字段与 `sessionId` 的关系 |
| Q3 | 会话工作目录是否出现在每个请求中（含切换模型、原地重启恢复、上下文压缩之后） | 同上；小 `contextWindow` 触发压缩 | 出现率、角色、位置。**同时回答 R48**：工作目录中的 UUID 是否随请求发往模型 |
| Q4 | 用户伪造工作目录后，DSH 自己的那一条是否仍然存在 | 用户消息写入伪造路径 | 两者是否并存 |
| Q5 | 并发是否串线 | 两会话交错 20 轮 | 载体与会话一一对应 |
| Q6 | 规格 024 方式的子会话 | 第二个会话使用同一工作目录 | 与父会话的关系 |
| Q7 | 工作目录改为别名路径后，Q3–Q5 是否不变 | 以 AC17 的路径格式重复 Q3–Q5 | 同上 |

- 运行两个版本：0.2.2-rc.1 与 rc.2。
- 结果只含合成值；请求头的值只记 SHA-256 前缀，用来比较是否相同（非密码用途，规格 021 原语清单中登记为例外，见第 10 节）。

**结论到能力的映射**：

| 结论 | 能力 |
|---|---|
| Q1 或 Q2 找到值恒等于 `sessionId` 的载体，且 Q5 无串线 | `request-field` |
| 否则 Q3 = 100%、Q4 并存、Q5 无串线 | `working-directory` |
| 否则 | `none`（部分成立也按 `none`，不做弱化形态） |

- 结论写入：ADR-0031 的"实验结论"、DSH 接触面清单第 14 行、`experiments/README.md`、方言、R48 的状态。

#### 6.3 归属算法（网关）

- `auth_model_instance` 的返回增加 `model_attribution` 与 `model_attribution_field`。
- 归属在出域判定之后、规格 022 的别名改写之前进行。只读请求体，不改写请求。

```
attribute(auth, body, headers):
  switch auth.modelAttribution
    'request-field'     → v = field(...)；不合 ^[A-Za-z0-9._:-]{1,128}$ → unattributed('no-carrier')
                          r = attribute_model_request_by_session(instance, v)           // → member 级
    'working-directory' → 在消息字符串中查找本部署格式的工作目录（AC17 后为别名路径），找到第 2 种即停
                          0 → 'no-carrier'；> 1 → 'multiple'
                          r = attribute_model_request_by_workspace(instance, path)      // → member 级
    'none'              → r = attribute_model_request_by_instance(instance)             // → space 级或空
  r 为空 → 'not-active' / 'multi-space'；异常 → 'lookup-error'；超过 50 ms → 'timeout'
```

**函数**（迁移 0025，`security definer`，只授予 `guling_gateway`；都以实例的租户为准）：

- `attribute_model_request_by_session(p_instance text, p_kernel_session text)` → `(space_id, member_id, turn_trace, turn_started_at)`：该实例上 starting / active 的会话（含执行者子会话）。
- `attribute_model_request_by_workspace(p_instance text, p_path text)` → 同上：
  - 按 `sessions.workspace_alias`（AC17 之后），或由行上 `tenant/space/member` 拼出的 UUID 路径（AC17 不实施时）匹配；
  - 多个会话匹配时 `turn_trace` 为空（链路不确定，空间与成员仍确定）。
- `attribute_model_request_by_instance(p_instance text)` → `(space_id)`：只有当该实例上的全部相关会话属于同一个空间时，返回该空间。
  - "相关会话"包括 starting / active 的会话，也包括在监督复核的最长截止时间（规格 022 的出域请求截止时间，取配置值，默认按其上限）之内结束的会话。迟到的模型请求可能来自刚结束的会话，所以这些会话也要计入。
  - 多于一个空间：返回空，原因 `multi-space`。
  - 该实例上没有任何相关会话：返回空，原因 `not-active`。没有会话支撑的请求一律未归属。

**防伪造**：

- `request-field` 由 DSH 依会话写入，消息内容改变不了它，内核会话 id 也不对外暴露。
- `working-directory`：DSH 自己的那一条在每个请求中都存在（Q3）。伪造只会让请求变为 `multiple`，即未归属，不能把用量记到他人名下。最坏情况是成员让自己的用量未归属：总量仍计入租户，报表单列，有占比告警。
- `none` 的空间级归属只依据数据库中的会话分布，与请求内容无关。

#### 6.4 能力与契约

- **kernel-port**：
  ```ts
  /** How a model request can be attributed to a kernel session (spec 026, ADR-0031). */
  modelAttribution: z.enum(['none', 'request-field', 'working-directory']),
  modelAttributionField: z.object({ in: z.enum(['header', 'body']), name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).optional(),
  ```
  不进入 `REQUIRED_CAPABILITIES`。
- **方言**：按 V7 声明。**假内核**：声明 `request-field`（`x-fake-session` 头）。
- **契约测试** `REQ-MOD-003 模型请求按声明携带会话归属`：
  - 三种取值各有断言；
  - `none` 时断言确实没有可用载体；
  - 同时断言请求中不出现原始 UUID 路径（AC17 实施后）。
- **server**：启动实例时，把这两项写入 `kernel_instances`。

#### 6.5 工作目录别名（AC17，安全审查 M2）

- **实施条件**：只在 V7 Q3 证实工作目录随请求发往模型时实施。否则 R48 记为"已核实不存在"，由契约测试持续断言。
- **路径**：`packages/core/src/workspace.ts` 的 `prepare` 改为 `<root>/<aT>/<aS>/<aM>`。
  - `aX = base32lower(CryptoSuite.hmac(K, '<tenant|space|member>:' + uuid))[0:26]`；
  - 段类型参与计算，同一 UUID 在不同层级得到不同别名。
- **密钥 K**：
  - 存放在 OpenBao `platform/server/workspace-alias`，落在 server 已有的策略 `platform/server/*` 内，不改策略；
  - 本地按规格 019 的方式播种，生产在 OpenBao 内生成（规格 025 `secrets:bootstrap` 的条目增加一项）。
- **会话行**记录 `workspace_alias`（`aT/aS/aM`）。网关经函数按它匹配，不持有 K。
- **国密**：`sm` 模式下为 HMAC-SM3（套件决定），登记到规格 021。
- **迁移**：别名路径从部署本步开始生效；已有会话保持原路径直到结束。server 维护任务删除不再被任何活动会话使用的旧 UUID 目录（工作目录卷由 server 读写）。这改变了 ADR-0014 中的工作目录树 `/data/ws/<tenant>/<space>/<user>`：路径段改为别名，层级、`.guling-root` 标记与只读挂载不变。ADR-0031 修订 ADR-0014。
- **测试**：
  - `packages/core/test/workspace.test.ts`：路径无 UUID、三级嵌套与 AGENTS.md 渲染不变；
  - `apps/model-gateway/test/egress-uuid.isolation.test.ts`：出域后端收到的请求中，本租户、空间、成员 UUID 出现 0 次；
  - 冒烟 `egressUuidCheck`（真实 DSH，脚本化模型作为出域后端）。

#### 6.6 计量写入

- `UsageRow` 增加 `spaceId?`、`memberId?`、`dayZone`。
- 日期按 `GULING_REPORT_TZ` 切分；时区名不合法即拒绝启动。
- 唯一索引 `(tenant_id, day, day_zone, model, backend, egress, outcome, coalesce(space_id, nil), coalesce(member_id, nil))`。不用 `NULLS NOT DISTINCT`：NFR-OPS-002 要求兼容 openGauss。
- 写入失败只记日志并计数（规格 013 AC7）。

### 7. 成本报表

- **`GET /api/admin/usage`**：
  - 在 `inTenant` 事务中执行；
  - 价格以 lateral 子查询取 `effective_from <= day` 的最近一行；`rerouted` 按 `guling-default` 计价；
  - 金额以 `numeric` 计算；
  - 行数上限 5000，超出返回 400 `usage-too-many-rows`；
  - 同一事务写审计 `usage.report-viewed`（`after`：范围、维度与"是否带过滤"，不含过滤值与结果）。审计失败即拒绝。
- **`GET /api/admin/model-prices`**：返回全部历史。
- **`POST /api/admin/model-prices`**：
  - `model` 必须是目录名或 `guling-default`，否则 400 `model-unknown`；
  - 生效日期早于当天：400 `price-retroactive`；
  - 已存在：409 `price-exists`；
  - 同一事务写审计 `model.price-set`。**审计失败即整体回滚并返回 503**（测试 `REQ-MOD-003 / NFR-SEC-003 价格写入的审计失败即拒绝`）。
- **授权**：租户管理员、审计员可读；只有租户管理员可写；其他角色 403。
- **控制台**：
  - "用量与费用"页：日期范围与维度、表格与合计、未定价、未归属及原因（`member` / `space` 级）、UTC 存量注释；
  - 租户管理员可见"单价"标签页。

### 8. 保留期

| 数据 | 实现 |
|---|---|
| 指标 | `-retentionPeriod=90d` |
| 日志 | `-retentionPeriod=186d`，`-retention.maxDiskSpaceUsageBytes` 取 `OBS_LOGS_MAX_BYTES`（默认 20 GiB，最小 5 GiB），80% 告警 |
| 链路 | Badger `ttl.spans: 168h` |
| Alertmanager | `--data.retention=120h` |
| `model_usage` | server 维护循环每日调用 `purge_model_usage(p_before)`；函数拒绝晚于"今天减 13 个月"的截止日；写审计 `metering.purged` |
| 配置下限 | `obs:render` 与 `stack:up` 校验 |

### 9. 顺序与依赖

| 依赖 | 状态 | 做法 |
|---|---|---|
| 4.3a（规格 019） | **已提交**（`0fa3b56`） | 本步在其组合根、`packages/secrets` 与 compose 上实现 |
| 4.3b（规格 020） | 进行中（另一实现者） | 本步的代码任务在 4.3b 合入之后开始（同样改组合根、日志调用点与 compose）。T001 可以现在进行 |
| 4.3c（规格 021） | todo | 别名 HMAC 与句柄摘要经 `CryptoSuite`。4.3c 未合入时，按规格 021 的增补约定提供 intl 实现（与规格 022 相同） |
| 4.4（规格 022） | todo | 网关部分（T009）在 4.4 之后。归属插在出域判定之后、别名改写之前 |
| 4.6（规格 025） | todo | 生产形态（T013）在 4.6 之后；锁定测试先由本步建立（第 1 节） |
| 4.10（规格 024） | todo | 执行者子会话按行上的空间与成员归属；迁移 0025 晚于 0024 |
| 4.12 | todo | 遥测连接的 mTLS；重新评估 runtime-host 与连接器的直接导出 |
| 5.3 | todo | 成员与租户删除时 `model_usage` 的处理；VictoriaLogs 中成员 UUID 的删除钩子 |
| 迁移编号 | — | **0025**。合入时 0019–0024 必须已存在，否则改用当时的下一个空闲编号 |
| 风险编号 | — | R46、R47、R48。规格 025 中条件性的 JWT 退路风险，届时取下一个空闲编号 |

### 10. 规格 021 原语清单的增补

本步在 `specs/021-national-crypto-mode/design.md` 中加一条带日期的增补记录，并在原语表中加行（与规格 022 的增补同一做法）：

| 表 | 用途 | 位置 | intl | sm |
|---|---|---|---|---|
| 杂凑 | 遥测中的句柄摘要前缀（`handle.collision`） | `core/entity-handles.ts` | SHA-256 | SM3（`CryptoSuite.hash`） |
| 杂凑 | V7 实验结果中请求头值的前缀 | `experiments/` | SHA-256 | **例外（非密码用途，实验数据）** |
| MAC | 会话工作目录别名（AC17） | `core/workspace.ts` | HMAC-SHA256 | HMAC-SM3（`CryptoSuite.hmac`） |

- 测试名：`NFR-CMP-001 原语清单：遥测句柄摘要`、`NFR-CMP-001 原语清单：工作目录别名`。

## 接口改动

**`docs/04-api/openapi/internal.yaml`**（先改 YAML，再 `pnpm gen:contracts`）：

- `GET /api/admin/usage`（`x-req: [REQ-OPS-005, REQ-MOD-003]`）：响应 `UsageReport`（`zone`、`currency`、`rows[]`、`totals`、`unattributed: { share, byLevel }`）。错误 400 `usage-range-too-large` / `usage-too-many-rows` / `invalid`，401，403，503。
- `GET`、`POST /api/admin/model-prices`（`x-req: [REQ-MOD-003]`）：`ModelPrice`、`ModelPriceInput`。错误 400 `model-unknown` / `price-retroactive`，409 `price-exists`，401，403，503。
- `AuditEntry`：**不改**（初稿中的 `traceId` 作废）。
- 新错误码与中文提示：
  - `usage-range-too-large`："查询范围不能超过 92 天"；
  - `usage-too-many-rows`："结果过多，请缩小日期范围或减少维度"；
  - `model-unknown`："模型不在本租户目录中"；
  - `price-retroactive`："单价不能从过去的日期开始生效"；
  - `price-exists`："该模型在该日期已有单价"。

**其他接口文档**：

- `runtime-host.yaml`：`GET /v1/status` 的响应增加进程指标（实例数、重启次数、RSS、CPU）；登记 `traceparent` 请求头。
- `data-plane-internal.yaml`、`server-internal.yaml`：登记 `traceparent`。
- `docs/04-api/mcp/`：连接器响应头 `Server-Timing` 的格式（mcp-kit）。
- `model-gateway.yaml`：说明网关不向后端转发遥测头。

## 数据改动

迁移 `packages/db/migrations/0025_observability_metering.sql`，然后运行 `pnpm db:docs`：

| 对象 | 改动 | 数据级别 / 加密 |
|---|---|---|
| `model_usage.space_id uuid null` | 外键 → `spaces`；空 = 未归属 | L1 加密:否 |
| `model_usage.member_id uuid null` | 外键 → `members`；`check (member_id is null or space_id is not null)`（`none` 时允许只有空间）。成员删除与租户下线的处理 → 5.3 | L1 加密:否 |
| `model_usage.day_zone text not null default 'UTC'` | 时区名格式检查；原主键改为第 6.6 节的唯一索引；列级授权给 `guling_gateway` | L1 加密:否 |
| `model_prices` 新表 | 见规格 AC12；主键 `(tenant_id, model, effective_from)`；RLS；`guling_app` 只有 select、insert | 各列 L1 加密:否 |
| `kernel_instances.model_attribution`、`model_attribution_field` | 枚举与格式检查 | L1 加密:否 |
| `sessions.turn_trace`、`sessions.turn_started_at` | traceparent 格式检查 | L1 加密:否 |
| `sessions.workspace_alias text null` | `check (… ~ '^[a-z2-7]{26}/[a-z2-7]{26}/[a-z2-7]{26}$')`；部分索引 `(instance_id, workspace_alias) where status in ('starting','active')`（只在 AC17 实施时使用） | L1 加密:否 |
| 函数 | 重建 `auth_model_instance`、`auth_kernel_credential`；新增三个归属函数（授予 `guling_gateway`）与 `purge_model_usage`（授予 `guling_app`）；全部 `security definer`，固定 `search_path`，`revoke … from public` | — |
| 索引 | `sessions (instance_id, kernel_session_id) where status in ('starting','active')`；`sessions (instance_id, space_id) where …`；`model_usage (tenant_id, day)` | — |

- `audit_events` 不变。
- 服务角色列级授权矩阵（0018）同步，隔离测试 `service-roles` 同步。

## 安全与隐私影响

- **租户隔离**：
  - 报表与价格在 RLS 下按租户查询；
  - 归属函数以实例的租户为准；
  - `tenant_id` 指标标签只给运维看；观测界面不对租户开放。
- **令牌与凭据**：
  - 清洗覆盖全部古灵凭据前缀（含国密前缀）与 OpenBao 令牌；
  - OTLP 令牌每服务一个，存放在 OpenBao；
  - `traceparent` 只在已鉴权的服务间请求上提取，从不发给模型后端与外部 IdP。
- **PEP**：判定逻辑不变，指标只在判定之后计数。
- **出域**：
  - 遥测后端只在 internal 网络上；Collector 没有出口。
  - Alertmanager 只到登记的域内接收方，并排除部署自身网段（R47）。
  - AC17 消除内部 UUID 随出域请求离开（R48）。
- **审计**：
  - 审计表与链不变；
  - 新审计事件 `usage.report-viewed`、`model.price-set`、`metering.purged`，审计失败即拒绝。
- **敏感数据**：
  - 日志、span、指标全部为白名单；错误只导出类型与错误码；去掉客户端 IP；
  - 标准输出与导出同一规则；
  - 哨兵覆盖全部类别与错误路径；
  - 每成员的用量只对租户管理员与审计员可见，查看即审计。
- **伪造与资源争用**（H1、M1）：
  - 接收端按服务认证，`service` 由 Collector 写入，指标名白名单按服务限定；规则只认可信来源；
  - 每接收端独立队列；
  - kernel 与 connectors 网络上没有接收端。
  - 剩余：一个被攻破的应用服务仍能在它**自己的**名下伪造它本来就产生的指标（例如被攻破的网关伪造出域判定计数），这与它被攻破后能做的其他事相比不构成新的能力。
- **观测界面**（M3）：每位运维一个账户、登录日志转存、数据源锁定、独立主机名、来源网段限制。
- **风险登记**（`docs/02-architecture/arc42/11-risks.md`）：
  - **R46**：应用服务被攻破后能在其自身名下伪造遥测；obs 后端之间以明文通信（→ 4.12）。缓解：按服务认证与白名单、可信来源规则、独立队列。
    - 另：runtime-host 的指标由 server 经已鉴权接口拉取后代发，但这些数值在 DSH 所在的运行时容器内产生。被攻破的 DSH 实例（与 runtime-host 同 uid，R11）能伪造它们（实例数、RSS、CPU）。
    - 因此任何 REQ 告警都不依赖这组指标：`InstanceRestartLoop` 用的是 server 自己的运行时池计数。面板中这组指标标注为"来自运行时容器，不可信"。
  - **R47**：Alertmanager 是第二个有出站的容器；接收方系统的安全不在古灵控制之内。缓解：IP 白名单、排除部署网段、证书校验、内容只有 L0 / L1、Watchdog 带静默数。
  - **R48**（无条件登记）：DSH 把会话工作目录告诉模型，按现有布局，其中包含租户、空间、成员的 UUID，并随出域请求离开，使云端提供方能关联同一成员的会话。V7 核实；成立则由 AC17 消除，不成立则标为"已核实不存在"，并由契约测试持续断言。
    - **别名消除的是原始 UUID，不是可关联性**：三级 AGENTS.md 布局需要每个成员有稳定的目录，所以同一成员的别名在其所有会话中都相同。
    - 云端提供方仍能把同一成员（以及同一空间、同一租户）的会话彼此关联，只是看不到古灵内部的 UUID，也无法与其他系统中的这些 UUID 对应。
    - 这一剩余写入 R48。

## 被否决的更简单方案

1. **只有结构化日志加日志库**：没有链路；比例类阈值难以写成可测试的规则。
2. **Prometheus 拉取**：后端要进入各网络拉取，与网络隔离冲突；也没有链路。
3. **自写 OTLP 导出器**：维护成本高于锁定版本的官方子集。
4. **服务直接写后端**：后端不鉴权、读写同端口。
5. **vmauth 代替 Collector**：读不了文件，做不了按服务覆盖身份与清洗。
6. **Grafana 告警或 vmalert 直发**：规则不可单元测试，或缺少外发能力。
7. **直接暴露 vmui、VictoriaLogs UI、Jaeger UI**：三个不鉴权的入口。
8. **VictoriaTraces**：仍为 0.x。
9. **在 kernel、connectors 网络上放接收端，以服务名过滤**（初稿方案）：服务名可被同网络的被攻破实例冒用；收益（runtime-host 日志、连接器日志）不值这块攻击面（M1）。
10. **共用一个接收端，按发送方声明的 `service.name` 区分**（初稿方案）：发送方可以冒充其他服务（H1）。
11. **审计表增加 `trace_id` 列**（初稿方案）：触及审计表与相关 ADR / NFR；反向关联（span 带审计序号）无需改审计（文档审查第 1 项）。
12. **按时间窗关联归属**：并发时误归属。
13. **每会话一个模型名或一个实例**：违背 ADR-0003。
14. **DSH 插件加请求头**：违背 ADR-0010。
15. **把实例当作空间的唯一标识**：profile 相同的空间共用实例，会误归属；改为"实例上只有一个空间的活动会话"时才归属。
16. **只对出域请求改写工作目录**：同一会话的不同请求可能经不同后端，前缀不一致会破坏规格 022 的锚点与缓存；从源头（工作目录布局）改更简单。
17. **成本写入计量行**：价格变更后无法重算。
18. **按小时聚合**：行数增加约 24 倍，目前不需要。
19. **共用 Grafana 管理员，口令放在 OpenBao**（初稿方案）：无法区分操作者（M3）。

## 待决问题（T001 实测，结论写回本设计；T001 是全部代码任务的闸门）

1. V7 全部问题，以及 `modelAttribution` 的取值与 R48 的结论。
2. **版本锁定**：全部镜像摘要（Collector、VictoriaMetrics、VictoriaLogs、Jaeger、vmalert、`vmalert-tool`、Alertmanager、Grafana）、Grafana 插件的版本与 SHA-256、`@opentelemetry/*` 的精确版本。锁定测试先于任何使用建立。
3. Collector：
   - `bearertokenauth` 按接收端区分令牌；
   - `resource` 处理器能否覆盖身份；
   - 每流水线导出器是否独立排队；
   - `filter` 能否删除 span 事件、按指标名与标签值过滤；
   - `redaction` 对日志属性与指标属性是否生效；
   - `filelog`、`count` 与心跳时间戳。
4. VictoriaMetrics 对 OTLP 指标的命名转换。
5. 只读根文件系统与非 root 下各组件能否启动。
6. `vmalert-tool unittest` 对记录规则与 `for` 的支持。
7. `guling_app` 读 `pg_stat_activity` 行数与 `max_connections`。
8. OTel JS SDK 2.x 在只用可擦除语法的 `.ts` 工程中的用法；`cardinalityLimit` 的视图写法。
9. 地址与网段冲突复核；Docker 内置 DNS 的上游查询不经 `gl-alert`。
10. Grafana 13：删除内置管理员、首次登录强制改口令、日志写文件、数据源锁定。
11. 句柄方案 1 与方案 2 的格式是否相同（决定清洗模式的条数）。
12. 启用遥测后 `bench:pep` 的差值。

## 需要同步的文档

- **需求**：
  - `docs/01-requirements/PRD-ops.md` REQ-OPS-005 注：第 1 条的部分交付（runtime-host 只有指标且由 server 代发；连接器只有链路且由 data-plane 代生成；后续 4.12）；"网关"指接入网关；审计关联采用反向方式。
  - `docs/01-requirements/PRD-data-plane.md` REQ-MOD-003 注：V7 结论；`none` 时空间级归属的条件与成员级偏离（后续 7.1）。
  - `docs/01-requirements/PRD-session.md` REQ-SES-005 注（AC17 实施时）：工作目录的三段改为部署密钥派生的别名，不再是 UUID；层级与三级 AGENTS.md 不变。
  - `docs/01-requirements/NFR.md`：
    - NFR-PRIV-002 注：Alertmanager 的受限出站；
    - NFR-CMP-002 注：OpenBao 审计日志与运维日志在 VictoriaLogs 保留 186 天。
- **架构**：
  - `docs/02-architecture/arc42/05-building-blocks.md`：可观测组件与 `packages/telemetry`。
  - `docs/02-architecture/arc42/07-deployment.md`：网络 `obs`、`obs-ui`、`alerting`、`alert-out`；Collector 只在 app 与 obs 网络上。
  - `docs/02-architecture/arc42/08-crosscutting.md`：
    - 8.9 错误处理：`traceId` 为 OpenTelemetry trace id；日志中错误只记类型与错误码；
    - 8.10 可观测：白名单、清洗、链路衔接、审计反向关联、可信来源。
  - `docs/02-architecture/arc42/11-risks.md`：R46、R47、R48。
  - `docs/02-architecture/kernel-surface.md`：第 14 行（模型请求的会话归属载体、工作目录是否进入模型请求）。
  - ADR-0031：实验结论，改为 accepted；按 ADR-0031 的"对既有 ADR 的修订"写入 ADR-0020、ADR-0024、ADR-0030；`adr/README.md` 同步。
- **接口与数据库**：`docs/04-api`（见"接口改动"）；`docs/05-database/design.md`（计量、价格、会话的新列）。
- **运维**：
  - `docs/07-operations/README.md`：
    - profile `obs`；
    - Grafana 账户（`obs:grafana-user`）；
    - 告警接收方的登记、证书与外部 Watchdog 的要求；静默只用 `amtool`；
    - "告警处置"一节；
    - 宿主告警文件与 logrotate；
    - 单价维护；
    - 第 166 行"生产转存日志系统并保留 ≥ 186 天"改为指向 VictoriaLogs 与 AC15；
    - 错误原文的排查方法。
  - `docs/07-operations/dsh-upgrade.md`：升级时复核 V7 契约用例（模型请求的会话归属与工作目录别名）。
- **合规**：`docs/08-compliance/README.md` 证据项：
  - 遥测保留期配置记录（日志 186 天）；
  - 告警接收方登记与 Watchdog 外部配置的确认；
  - 哨兵扫描结果；
  - R48 的核实结论。
- **路线图与日志**：
  - `docs/06-roadmap/roadmap.md`：4.7 完成标准改为"REQ-OPS-005 验收标准逐条验证（第 1 条按规格 026 登记的部分交付）"；4.7 状态；台账第 3、5、13 项到 7.1；第 11、12 项到 4.12；第 14 项到 5.3；
  - `docs/06-roadmap/progress-log.md`：V7 结论与全部偏离。
- **其他规格**：
  - 规格 003 AC5 增加注记（AC17 实施时）：路径段为别名，`only UUID` 改为"只含别名（由 UUID 经部署密钥 HMAC 派生）"；
  - 规格 001：说明会话工作目录的格式由古灵定义，只经 `openSession` / `resumeSession` 的 `workingDirectory` 传给内核，kernel-port 不变；V7 增加对工作目录进入模型请求的观察；
  - `experiments/README.md`：V7；
  - 规格 021 设计：第 10 节的增补；
  - 规格 022 修订记录：V7 结论（按会话缓存的输入）；
  - 规格 025：告警文件路径、`gl-alert` 规则、锁定测试的扫描范围、`secrets:bootstrap` 增加 `platform/server/workspace-alias` 与 `platform/obs/watchdog-token`、新渲染策略。

## 验收标准 → 测试

| AC | 测试（文件 · 名称） |
|---|---|
| AC1 | `tools/chart-check/test/pinning.test.ts` · `REQ-OPS-005 / NFR-SEC-006 obs 的每个第三方引用都已锁定`；`tools/stack/test/obs-compose.test.ts` · `REQ-OPS-005 obs 组件非 root、cap_drop、mem_limit 合计不超过上限`、`REQ-OPS-005 生产形态未启用 obs 即拒绝`；`packages/telemetry/test/init.test.ts` · `REQ-OPS-005 缺少端点或令牌时为空实现且启动不失败`；冒烟 `obsResourceCheck` · `NFR-OPS-001 obs 稳态内存不超过 1.2 GiB` |
| AC2 | `packages/telemetry/test/export.test.ts` · `REQ-OPS-005 标准输出与 OTLP 内容相同、alert 递增计数`；`apps/model-gateway/test/telemetry.test.ts` · `REQ-OPS-005 模型调用按 GenAI 语义约定打点`、`NFR-PRIV-002 网关不向模型后端发送 traceparent 等遥测头`；`apps/server/test/runtime-host-metrics.test.ts` · `REQ-OPS-005 server 代发 runtime-host 指标`；冒烟 `obsExportCheck` |
| AC3 | 冒烟 `obsTraceCheck` · `REQ-OPS-005 一次工具调用在同一 trace 中从 server 追到 connector.tool`；`apps/data-plane/test/turn-trace.test.ts` · `REQ-OPS-005 以回合链路为父、超过 30 分钟另起并标记 orphan`、`REQ-OPS-005 依据 Server-Timing 代生成 connector.tool 且连接器名取自清单`；`packages/mcp-kit/test/server-timing.test.ts` · `REQ-OPS-005 Server-Timing 只含耗时与枚举结果码` |
| AC4 | `packages/core/test/audit.test.ts` · `REQ-OPS-005 record 返回 seq 且当前 span 带 guling.audit.seq`；`packages/db/test/audit-unchanged.isolation.test.ts` · `NFR-SEC-005 审计表结构与哈希输入不变`；`apps/workbench` 组件测试 · `REQ-OPS-005 平台管理员见查看链路、审计员不见`；`apps/server/test/errors.test.ts` · `REQ-OPS-005 错误结构的 traceId 等于当前 trace id` |
| AC5 | `packages/telemetry/test/fields.test.ts` · `NFR-SEC-002 日志只输出白名单字段、未登记字段删除并计数、标准输出同样适用`；`packages/telemetry/test/errors.test.ts` · `NFR-SEC-002 错误只输出类型与错误码`；`packages/telemetry/test/scrub.test.ts` · `NFR-SEC-002 清洗全部凭据前缀（含 gws2_ gls2_ glm4_）、句柄两种方案、证件号、手机号、登记格式、工作目录路径`；`packages/telemetry/test/attributes.test.ts` · `NFR-PRIV-001 span 无事件无状态消息、属性与标签只取白名单、基数上限`；`apps/server/test/request-log.test.ts` · `NFR-PRIV-001 请求日志不含客户端 IP 与 URL 原文`；`tools/lint/test/no-error-string.test.ts` · `NFR-SEC-002 禁止把错误原文写入日志`；`apps/data-plane/test/reveal-span.test.ts` · `NFR-PRIV-001 显示路由的 span 不含请求体与响应体`；`packages/core/test/entity-handles.test.ts` · `NFR-CMP-001 handle.collision 只记经套件杂凑的前缀`；`deploy/obs/test/collector-config.test.ts` · `NFR-SEC-002 Collector 删除 span 事件、redaction 作用于属性`；冒烟 `obsSentinelCheck` · `NFR-SEC-002 哨兵与上游错误原文在日志、链路、指标标签与容器标准输出中出现 0 次` |
| AC6 | `deploy/obs/test/collector-config.test.ts` · `NFR-SEC-001 每服务独立接收端与令牌、service 由接收端覆盖、指标名白名单、独立队列`；`deploy/obs/test/forgery.test.ts`（以 Collector 容器与 vmalert 规则运行）· `NFR-SEC-001 伪造的出域计数、他服务的 process_up、他服务的任务心跳被丢弃或改记、任何规则不受影响`；同文件 · `NFR-SEC-001 一个接收端洪泛不影响其他服务的数据到达`；冒烟 `obsNetworkCheck` · `NFR-PRIV-002 obs 组件访问外网全部失败、只有 vmalert 能到 Alertmanager、Alertmanager 只到测试接收方、runtime 与连接器到不了任何 obs 组件`；`tools/k8s/test/obs-netpol.test.ts`（4.6 之后） |
| AC7 | `packages/telemetry/test/alert-catalog.test.ts` · `REQ-OPS-005 全部 alert 与 fatal 调用点都已登记`、`REQ-OPS-005 未登记事件计为 uncatalogued`；`pnpm obs:rules:check` |
| AC8 | `deploy/obs/rules/tests/thresholds.test.yml` · `REQ-OPS-005 五项告警各有触发、不触发与不可信来源不触发用例`；`packages/core/test/runtime-pool.test.ts` · `REQ-OPS-005 实例重启计数`；`packages/db/test/pool.test.ts` · `REQ-OPS-005 获取连接超时即失败并计数` |
| AC9 | `tools/obs/test/render.test.ts` · `NFR-PRIV-002 接收方只允许域内 SMTP 与 HTTPS、必须校验证书、排除部署自身网段与服务地址、生产缺少 watchdog 即拒绝`；`deploy/obs/rules/tests/platform.test.yml` · `REQ-OPS-005 Watchdog 带静默数、SilenceActive、ServiceTelemetryMissing、JobMissed`；`tools/obs/test/templates.test.ts` · `NFR-PRIV-001 告警内容只含登记字段`；`tools/obs/test/grafana-user.test.ts` · `NFR-SEC-001 内置管理员在首位运维创建后删除、无共用账户`；`packages/secrets/test/openbao-policies.isolation.test.ts` 扩展 · `REQ-OPS-004 渲染策略只读 OTLP 令牌与 Watchdog 令牌`；冒烟 `alertDeliveryCheck` |
| AC10 | `experiments/src/v7-model-attribution.ts`；`packages/kernel-contract/src/suite.ts` · `REQ-MOD-003 模型请求按声明携带会话归属`；`packages/kernel-port/test/capabilities.test.ts` · `REQ-KER-001 modelAttributionField 只在 request-field 时存在` |
| AC11 | `packages/core/test/model-attribution.test.ts` · `REQ-MOD-003 三种能力的归属、伪造路径变为未归属、none 时仅单一空间时归属空间、超时与异常不影响请求`；`apps/model-gateway/test/attribution.isolation.test.ts` · `REQ-MOD-003 他租户与已关闭会话未归属、profile 相同的两个空间共用实例时为 multi-space`、`REQ-MOD-003 空间 B 刚关闭的会话发出的迟到请求不记到空间 A（none 能力）`、`REQ-MOD-003 实例上没有会话支撑的请求未归属`；`packages/core/test/model-gateway.test.ts` · `REQ-MOD-003 计量按部署时区切日并带空间与成员`；`apps/model-gateway/test/attribution.bench.test.ts` · `NFR-PERF-001 4 MiB 请求的路径提取不超过 5 ms` |
| AC12 | `packages/db/test/model-prices.isolation.test.ts` · `REQ-MOD-003 价格只追加、不能早于当天、RLS 隔离`；`packages/core/test/usage-report.test.ts` · `REQ-MOD-003 费用按当日单价、rerouted 按默认模型、未定价为空、舍入`；`apps/server/test/model-prices.test.ts` · `REQ-MOD-003 / NFR-SEC-003 价格写入的审计失败即拒绝` |
| AC13 | `apps/server/test/usage-api.test.ts` · `REQ-OPS-005 用量报表按日、空间、成员、模型汇总`；`apps/server/test/usage-authz.isolation.test.ts` · `NFR-SEC-001 报表与价格的角色授权、跨租户参数得到空结果`、`NFR-SEC-003 报表查询审计失败即拒绝`；`apps/workbench` 组件测试；`e2e/browser/usage.spec.ts` · `REQ-OPS-005 设置单价后报表显示费用` |
| AC14 | `tools/obs/test/render.test.ts` · `NFR-CMP-002 保留期低于下限即拒绝`；`packages/db/test/metering-purge.isolation.test.ts` · `REQ-MOD-003 清理拒绝少于 13 个月的截止日并写审计` |
| AC15 | `deploy/obs/test/collector-config.test.ts` · `NFR-CMP-002 OpenBao 审计文件只读、轮转后不丢不重`；冒烟 `baoAuditShippingCheck` |
| AC16 | `pnpm bench:pep`（遥测开 / 关）· `NFR-PERF-002`；`packages/telemetry/test/backpressure.test.ts` · `REQ-OPS-005 导出队列满即丢弃并计数、不阻塞` |
| AC17 | `packages/core/test/workspace.test.ts` · `NFR-PRIV-001 工作目录别名路径无 UUID、三级嵌套与指令渲染不变`；`apps/model-gateway/test/egress-uuid.isolation.test.ts` · `NFR-PRIV-001 出域请求中本租户、空间、成员的 UUID 出现 0 次`；冒烟 `egressUuidCheck`；规格 021 原语清单测试（第 10 节） |

## 验证方式

- `pnpm check`：含 `obs:rules:check`、告警目录、锁定测试、禁止错误原文的静态测试。
- `pnpm test:contract`：归属契约用例（假内核与真实 DSH）。
- `pnpm test:isolation`：归属、价格、报表授权、审计不变、服务角色矩阵、OpenBao 策略、出域 UUID。
- `pnpm obs:rules-test`。
- `COMPOSE_PROFILES=obs pnpm stack:up && pnpm stack:smoke`：
  - 新增 `obsResourceCheck`、`obsExportCheck`、`obsTraceCheck`、`obsSentinelCheck`、`obsNetworkCheck`、`alertDeliveryCheck`、`baoAuditShippingCheck`、`egressUuidCheck`；
  - 不启用 `obs` 的冒烟也必须通过。
- `pnpm e2e`；`pnpm bench:pep`。
- 4.6 之后：`pnpm chart:check`、`k8s:smoke` 与 R21 测量中的 obs 部分。
- **资源清理约束**：同规格 025 第 17 节。测试只删除自己以 `guling-obs-` 前缀创建的资源，从不执行宿主范围的 Docker 清理。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按安全审查与文档审查修订（对应关系见规格修订记录）：
  - 第 1 节：版本锁定闸门；
  - 第 2 节：只在 app 与 obs 网络上接收、每服务接收端与令牌、`alerting` 网络、Grafana 账户与主机名、新地址 172.30.10.90；
  - 第 3 节：审计反向关联，审计表不变；遥测头不外发；
  - 第 4 节：日志字段白名单与错误规约、清洗模式补齐、经套件的杂凑；
  - 第 5 节：可信来源选择器、静默告警、接收方校验；
  - 第 6 节：`none` 时的空间级归属、Q7、工作目录别名；
  - 第 9 节：4.3a 已提交、4.3b 进行中；
  - 第 10 节：规格 021 增补；
  - 数据改动：去掉 `audit_events.trace_id`，增加 `sessions.workspace_alias`；
  - 同步清单与测试表相应更新。
- 2026-11-15 按安全复审（通过，附 3 项条件）修订：
  - **M2**：写明别名保留同一成员会话之间的可关联性，消除的只是原始 UUID（R48）。
  - **N1**：按实例归属空间时，计入在监督截止时间内结束的会话；没有会话支撑即未归属；增加迟到请求的测试。
  - **N2**：R46 写明由 server 代发的 runtime-host 指标在 DSH 所在容器内产生，可被被攻破的 DSH 伪造。
- 2026-11-15 按文档复审修订：别名路径修订 ADR-0014（ADR-0031 `amends`）；同步清单增加规格 003 AC5、规格 001、REQ-SES-005 注与路线图 4.7 完成标准的措辞。
- 2026-11-15 增补（规格 027，步骤 4.8；先合入者负责实现）：
  - **data-plane 指标名白名单**增加 `guling_lake_queries_total{tool,outcome}`、`guling_lake_query_duration_seconds{tool}`（依据连接器 `Server-Timing`）、`guling_lake_cells_suppressed_total{tool}`、`guling_lake_narrow_bursts_total`、`guling_pep_aggregate_violations_total{connector}`；标签值为枚举或 `CONNECTORS` / 目录中的精确名称。
  - **告警目录**（第 5.1 节，data-plane）：`lake.source-disabled`（C）、`pep.aggregate-violation`（C）、`lake.source-role-invalid`（C），规则由目录生成，不另写。
  - **手写指标规则**：只有 `lake-narrow-burst`（W，`increase(guling_lake_narrow_bursts_total[10m]) > 0`）；对应的日志事件 `lake.narrow-burst`（字段 `tenantId`、`memberId`、`count`）不进告警目录，避免重复告警。连接器仍不导出遥测。
  - 哨兵测试流量增加一次 `lake` 调用。
- 2026-11-15 注记（规格 033，步骤 5.4，草稿；合入时写入第 4、5.1 节）：
  - **server 指标名白名单**增加 `guling_artifact_ops_total{op,outcome}`（`op`：`submit` / `request` / `approve` / `reject` / `retract` / `delete` / `view` / `expire`；`outcome`：`ok` / `denied` / `invalid` / `limit` / `unavailable` / `error`）与 `guling_artifacts_bytes`（无标签）。
  - **告警目录**（第 5.1 节，server）：`artifact.view-burst`（W）——同一成员 10 分钟内产物详情读取超过 100 次时 server 记一条日志事件（字段 `tenantId`、`memberId`、`count`，每成员每窗口至多一条），规则由目录生成；三个字段进入 server 日志字段白名单。日志不含产物标题、内容、句柄与内容杂凑。
  - 测试：规格 033 的 `REQ-OPS-005 产物指标与日志不含标题内容与句柄`、`REQ-OPS-005 详情读取突增时记 artifact.view-burst`（`apps/server/test/artifacts-metrics.test.ts`），以及本规格告警目录测试的增补。
- 2026-11-22 注记（规格 027 实施，步骤 4.8）：data-plane 在进程内生成 `guling_lake_queries_total{tool,outcome}`、`guling_lake_cells_suppressed_total{tool}`、`guling_lake_narrow_bursts_total`、`guling_pep_aggregate_violations_total{connector}` 与事件 `lake.narrow-burst`、`lake.source-disabled`（`apps/data-plane/src/lake-telemetry.ts`）；4.7 实施时导出并登记指标名白名单、告警目录（`lake.source-disabled`、`pep.aggregate-violation`、`lake.source-role-invalid`，级别 C）与 vmalert 规则 `lake-narrow-burst`（W）；`guling_lake_query_duration_seconds` 依据 `Server-Timing`。另增加告警（级别 C）：OpenBao 审计日志中经 `connsecrets` 专用监听（172.30.71.73）对未认证端点（`sys/unseal`、`sys/init`、`sys/generate-root`、`sys/rekey*`）的调用（规格 027 R50，OpenBao 2.4 监听不能按路径限制）。
