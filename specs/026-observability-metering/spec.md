---
status: approved (autonomous, 2026-11-15)
spec: 026-observability-metering
requirements: [REQ-OPS-005, REQ-MOD-003, NFR-SEC-001, NFR-SEC-002, NFR-SEC-003, NFR-PRIV-001, NFR-PRIV-002, NFR-OPS-001, NFR-CMP-001, NFR-CMP-002, NFR-PERF-001, NFR-PERF-002, REQ-EGR-001, REQ-KER-001, REQ-OPS-004]
roadmap-step: 4.7
---

# 可观测（profile `obs`）、告警外发、按空间 / 成员计量与成本报表

## 目标

- **REQ-OPS-005 可观测与成本**：四条验收标准逐条验证。
  - 第 1 条（runtime-host 与连接器的导出）是**部分交付**：只交付"可交付、偏离"一节所写的范围，偏离与后续步骤都如实登记。
  - 其余三条完整交付。
- **REQ-MOD-003 计量**：在 3.4 的"租户 / 模型"之上，补齐按空间、成员的 token 计量与费用。
  - 先做内核侧实验 V7：DSH 的模型请求能否带出会话信息。
  - 实验结论决定按成员归属的方式。内核做不到时，按空间仍可在有限条件下归属，按成员如实记为"未归属"，并作为偏离登记（AC11）。
- **告警的唯一出口**：现有全部 `level: alert` / `level: fatal` 事件进入同一份告警目录，按严重级别路由，并送到宿主之外。规格 025 要求外发的宿主级告警也在其中。
- **数据不出域、遥测最小化**：
  - 遥测只存放在域内组件中；
  - 遥测只含白名单内的 L0 / L1 字段，未登记的字段一律不导出；
  - 发往云端模型的请求中不出现古灵内部的租户、空间、成员 UUID（若 V7 证实它们现在会出现，AC17）。
- **规格 019 推迟项**：生产环境中 OpenBao 审计日志转存到日志系统，保留 ≥ 186 天（NFR-CMP-002）。

## 可交付、偏离

| 条目 | 交付 | 偏离与后续 |
|---|---|---|
| REQ-OPS-005 第 1 条：server、data-plane、model-gateway 导出指标、日志、链路 | 完整 | — |
| 第 1 条：runtime-host | 只有**指标**，由 server 经现有的已鉴权接口拉取后代为导出（`service=runtime-host`）；链路以 server 侧的客户端 span 表示 | runtime-host 与 DSH 同在一个容器、同在 kernel 网络。kernel 网络上不放任何遥测接收端（安全审查 M1）。runtime-host 的日志仍只在容器标准输出中。后续：**4.12**（服务间 mTLS 给出可认证的身份后，重新评估直接导出） |
| 第 1 条：连接器 | 只有**链路**：连接器在响应中返回 `Server-Timing`（处理耗时与结果码），data-plane 据此代为生成 `connector.tool` 子 span | 连接器网络上不放接收端（同上）。连接器的日志与指标不收集。后续：**4.12** |
| 第 1 条："一次工具调用从网关追到连接器" | 完整：同一个 trace 中，从 server（接入网关）经 data-plane 到 `connector.tool` | 连接器 span 由 data-plane 代为生成（见上） |
| 第 2 条：审计 → 链路 | 完整：反向关联，由 span 与日志携带审计序号，不改审计表（AC4） | — |
| 第 3、4 条 | 完整 | — |
| REQ-MOD-003 按空间 | V7 为 `request-field` 或 `working-directory` 时完整；为 `none` 时，只在"该实例上只有一个空间的活动会话"时归属 | V7 为 `none` 时登记偏离，后续：**7.1**（合用实例与按模型分实例的机制同时决定"空间是否独占实例"） |
| REQ-MOD-003 按成员 | V7 为 `request-field` 或 `working-directory` 时完整 | V7 为 `none` 时不交付，登记偏离：PRD 注、路线图、进展日志。后续：**7.1**；此外每次 `kernel:check` 都复测 V7 的契约用例，DSH 提供载体后即可启用 |

## 现状（2026-11-15）

- **日志**：
  - server 使用 Fastify 自带的 pino，请求日志带 `remoteAddress`（客户端 IP）与 URL；
  - 其他服务向标准输出写一行 JSON；
  - 约 40 处调用点把 `String(error)` 写进日志，其中可能带有上游的错误文本；
  - `handle.collision` 日志带句柄值；
  - 告警（`level: alert`）只在各容器的标准输出中，没有汇集，也没有通知。
- **计量**：
  - 网关按 `(租户, UTC 日期, 模型, 后端, 是否出域, 结果)` 累计（`model_usage`，迁移 0012）；
  - 没有单价、报表与按空间 / 成员的维度。
- **会话信息**：
  - 实例按 `(租户, 内核版本, profile)` 共享。不同空间只要 profile 相同就共用实例（`routeKeyOf`，ADR-0003）。
  - DSH 发往网关的请求只额外带 `user-agent` 头（源码级观察，未经实验验证）。
  - 会话工作目录为 `<WORKSPACE_ROOT>/<租户>/<空间>/<成员>`（三个 UUID）。据包文档，DSH 以一条 user-context 把它告诉模型，因此它很可能已经随请求发往云端模型（未经实验验证，R48）。

## 推迟项台账

### 其他规格推到 4.7 的事项

| # | 来源 | 事项 | 处理 |
|---|---|---|---|
| 1 | 规格 013 AC7、ADR-0020 | 按空间 / 成员计量，先做内核侧实验 | **覆盖**：AC10、AC11（`none` 时的偏离见上节） |
| 2 | 规格 013 | 计费单价、用量查询界面 | **覆盖**：AC12、AC13 |
| 3 | 规格 013 | `contextWindow` 由模型目录登记 | **移出 → 7.1**：改的是 profile 编译与路由键，与可观测无关 |
| 4 | 规格 019 | OpenBao 审计日志在生产环境转存 | **覆盖**：AC15 |
| 5 | 规格 022 | 按会话的缓存与计量 | 计量**覆盖**；按会话的缓存**移出 → 7.1**（V7 结论写入规格 022 修订记录） |
| 6 | 规格 022 / 023 / 024 / 020 / 021 / 018 | 各自的 alert 日志 | **覆盖**：AC7（目录测试强制登记） |
| 7 | 规格 023 | 显示接口的 span 不得记录请求体与响应体 | **覆盖**：AC5（任何 span 都不记录） |
| 8 | 规格 025 | `openbao.issuer-unexpected-use`、`openbao.login-unexpected-pod`、`egress-lock.missing` 送到宿主之外 | **覆盖**：AC9 |
| 9 | 规格 025 | Kubernetes 中 archiver CronJob 失败告警 | **覆盖**：AC9（心跳） |
| 10 | arc42 8.10 | 模型调用按 GenAI 语义约定打点 | **覆盖**：AC2 |

### 本规格移出的事项

| # | 事项 | 移到 |
|---|---|---|
| 11 | 遥测连接（OTLP、obs 内部）的 mTLS | **4.12** |
| 12 | runtime-host 与连接器的直接遥测导出（日志、连接器指标） | **4.12** |
| 13 | 按成员归属在 V7 = `none` 时的替代方案 | **7.1** |
| 14 | `model_usage.member_id` 在成员删除与租户下线时的处理（外键阻止删除成员；下线需要清理）；VictoriaLogs 中含成员 UUID 的日志的删除钩子（删除权） | **5.3**（删除权与租户下线清理） |

## 用户故事

- 作为运维人员：
  - 我用自己的账户登录一个独立主机名的观测界面，查看指标、日志与链路；
  - 出问题时，我在宿主之外（域内邮件或 webhook）收到告警；
  - 告警链路本身失效、或有人加了静默时，外部也能发现。
- 作为平台管理员，我在审计记录上点"查看链路"，就能看到那次操作经过了哪些服务。
- 作为租户管理员，我按日查看各空间、成员、模型的用量与费用，并维护本租户的单价。
- 作为审计员，我只读地查看同样的报表。
- 作为安全负责人，我确认：
  - 遥测里没有真实标识、句柄、凭据、错误原文与客户端 IP；
  - 遥测没有离开医院；
  - 被攻破的服务不能伪造他人名下的告警数据；
  - 云端模型看不到内部 UUID。

## 验收标准

<!-- 测试名以 REQ / NFR 编号开头；验收标准与测试的对应见设计"验收标准 → 测试" -->

### 观测栈

- **AC1 profile `obs`**：
  - `COMPOSE_PROFILES=obs pnpm stack:up` 启动七个组件：OTel Collector、VictoriaMetrics、VictoriaLogs、Jaeger、vmalert、Alertmanager、Grafana。
  - **版本锁定是硬性前置**：每个第三方引用在首次使用前由 T001 锁定。范围包括镜像摘要、Grafana VictoriaLogs 数据源插件的版本与校验和、`@opentelemetry/*` 的精确版本。测试扫描 compose、Dockerfile 与 `package.json`，任何未锁定的引用即失败（与规格 025 的锁定测试同一机制，扩展其扫描范围）。
  - **加固**：非 root、`cap_drop: [ALL]`、`no-new-privileges`、`mem_limit`；根文件系统尽量只读，例外逐个写明。
  - **不启用 `obs` 时**：core 配置不变；遥测为空实现；标准输出日志照常（仍经 AC5 的白名单与清洗）。
  - **资源**：`obs` 稳态内存合计 ≤ 1.2 GiB，`mem_limit` 合计 ≤ 2.5 GiB。
  - **生产必须启用**：`stack:up --prod` 与 Helm 未启用 `obs` 即拒绝。

- **AC2 OpenTelemetry 导出**（REQ-OPS-005 第 1 条，范围见"可交付、偏离"）：
  - server、data-plane、model-gateway、archiver 以 OTLP 导出指标、日志与链路。
  - runtime-host 的指标由 server 代为导出。
  - 模型调用按 GenAI 语义约定（`gen_ai.client.token.usage`、`gen_ai.client.operation.duration`）。
  - 手工埋点，不使用自动插桩。
  - 网关从不把 `traceparent`（或任何遥测头）发给模型后端。

- **AC3 一条链路追到连接器**（REQ-OPS-005 第 1 条）：
  - 一次只读工具调用，在 Jaeger 中能找到同一个 trace，含以下 span：
    - server 的 `POST /api/sessions/{sessionId}/messages` 与 `session.turn`；
    - data-plane 的 `tool.call`、`pep.decide`、`connector.request`；
    - 由 data-plane 依据连接器 `Server-Timing` 生成的 `connector.tool`。
  - **跨越内核的衔接**：
    - server 在回合开始时登记当前回合的链路上下文（`sessions.turn_trace`）；
    - data-plane 以它为父；
    - 回合开始已超过 30 分钟或没有登记，则另起新 trace 并标记 orphan。
  - 网关的 `gen_ai.chat` span 在请求能归属到会话时挂在同一回合下。

- **AC4 从审计到链路**（REQ-OPS-005 第 2 条）：
  - **不改审计表**：`audit_events` 不增加列，链哈希、检查点、归档与取证格式都不变（ADR-0016、NFR-SEC-005、REQ-AUD-001 不受影响）。
  - 反向关联：
    - `AuditSink.record` 返回该行的序号 `seq`；
    - 写入审计时的活动 span 记录属性 `guling.audit.seq`（同一 span 写多条时为数组）与 `guling.tenant_id`；
    - 同一调用点的日志带 `auditSeq`。
  - 控制台审计页上，平台管理员（配置了 `OBS_TRACE_SEARCH_URL` 时）看到"查看链路"链接。链接打开 Grafana 中按 `guling.tenant_id` 与 `guling.audit.seq` 标签检索的 Jaeger 查询。
  - 审计员与租户角色没有链接：观测界面跨租户，不对租户开放。
  - 对外错误结构中的 `traceId` 改为当前 OpenTelemetry trace id。
  - 链路超过 7 天保留期后检索为空，页面提示"链路已过保留期"。

### 遥测内容与隔离

- **AC5 遥测只含白名单内的 L0 / L1**（NFR-SEC-002、NFR-PRIV-001）：
  - **日志**：
    - 每个服务只导出白名单字段（设计第 4 节）。未登记字段在导出前删除，并计数 `guling_telemetry_fields_dropped_total{service}`。
    - 同一套白名单与清洗**也作用于标准输出**：容器日志与导出内容相同。
    - 日志正文只是事件名，数据都在属性中。
  - **错误**：只导出 `error.type`（错误类名或枚举）与 `error.code`（错误码），从不导出错误消息原文或栈。现有约 40 处 `String(error)` / `errorText(error)` 调用点逐一改写（T006）。
  - **客户端 IP**：pino 请求日志去掉 `remoteAddress` 与 `remotePort`，URL 只记路由模板。
  - **span**：
    - 只允许白名单属性；
    - 不调用 `recordException`，不设置状态消息（只设状态码）；
    - Collector 删除全部 span 事件；
    - 不记录 URL 查询串、请求体、响应体、SQL、工具参数与结果、模型输入与输出、标题、指令文件内容（规格 023 的两个显示路由有专门测试）。
  - **指标标签**：只允许设计第 4 节的键与取值；空间、成员、会话、实例、待办、句柄的标识不得作为标签；每指标 ≤ 2000 条序列。
  - **两道清洗**：
    - 进程内：对白名单字段的字符串值按"不得出现"模式替换；
    - Collector：`redaction` 处理器作用于资源、span、日志记录的**属性**。它不处理日志正文，所以日志正文只允许事件名，由进程内保证并测试。
  - **"不得出现"模式**：
    - 凭据：`gls_`、`gls2_`、`gws_`、`gws2_`、`glm_`、`glm3_`、`glm4_`、OpenBao 令牌、Bearer、私钥；
    - 句柄：方案 1 与方案 2（规格 021）；
    - 身份证号、手机号、部署登记格式；
    - 本部署的租户、空间、成员 UUID **不在**其中（L1，排查需要），但不得出现在指标标签中。
  - **哨兵测试**：冒烟流量带上述每一类的合成哨兵，并造成至少一次含哨兵文本的上游错误。之后查询 VictoriaLogs、Jaeger、VictoriaMetrics 标签值与各容器的标准输出，哨兵出现次数为 0。
  - **杂凑**：`handle.collision` 日志改为只记句柄摘要前缀，摘要经 `CryptoSuite.hash`。遥测中的任何杂凑都经套件，并登记到规格 021 的原语清单（NFR-CMP-001）。
  - DSH 自身遥测保持关闭（`DSH_TELEMETRY_DISABLED=1`，契约测试断言）。

- **AC6 网络与接收端**（NFR-PRIV-002、REQ-EGR-001、NFR-SEC-001）：
  - **Collector 只接入 app 与 obs 两个网络**。kernel、connectors 网络上没有任何遥测接收端；runtime 容器与连接器不发送遥测。
  - **按服务鉴别接收端**：
    - app 网络上每个服务一个 OTLP 接收端（不同端口），以该服务独有的令牌认证（`bearertokenauth`，令牌在 OpenBao）；
    - Collector 依据接收端（而不是发送方声明的资源属性）**覆盖** `service` 标签，并写入 `guling_ingress="app"`；
    - 每个接收端有**指标名白名单**：不在白名单内的指标丢弃并计数；
    - 每个接收端有独立的导出队列与请求体上限（4 MiB），一个服务的洪泛不会挤掉其他服务的数据（测试）。
  - **宿主级来源**（只读挂载的告警文件、OpenBao 审计文件、Grafana 日志文件）标为 `guling_ingress="host"`，`service` 取自文件路径。
  - **告警规则只认可信来源**：每条 REQ 告警与平台规则只选择 `guling_ingress="app"` 或 `guling_ingress="host"`，且限定产生该指标的 `service`。
  - **伪造测试**：
    - 以 data-plane 的令牌发送出域判定计数、以 data-plane 的令牌发送 `service=server` 的 `guling_process_up`、以 server 的令牌发送 archiver 的任务心跳；
    - 结果都被丢弃，或被改记为真实发送方；
    - 任何告警规则的结果都不受影响。
  - **网络**：
    - VictoriaMetrics、VictoriaLogs、Jaeger 只在 `obs` 网络上。
    - Alertmanager 只在 `alerting` 与 `alert-out` 网络上。`alerting` 上只有 vmalert、Alertmanager 与 VictoriaMetrics（采集指标），只有 vmalert 能向 Alertmanager 发送告警（Grafana 到不了 Alertmanager）。
    - Grafana 在 `obs` 与 `obs-ui` 网络上，`obs-ui` 上只有 Grafana 与 edge。
  - **外网探测**（冒烟）：七个组件访问外网全部失败；Alertmanager 只能到达测试接收方；runtime 容器与连接器到不了任何 obs 组件。

### 告警

- **AC7 告警目录**：
  - `packages/telemetry/src/alert-catalog.ts` 登记每个告警事件：名称、级别、来源服务、处置文档锚点。
  - 静态测试扫描全部 `level: 'alert'` / `level: 'fatal'` 调用点（含 `secrets.${reason}` 的全部展开），每个都必须已登记。
  - 运行时出现未登记的事件计为 `uncatalogued`，并告警。
  - 规则由目录生成，`pnpm check` 检查生成结果是否一致。
  - 运维文档"告警处置"一节，每个目录项一个锚点。

- **AC8 REQ-OPS-005 第 4 条的五项告警**（阈值见设计第 5.3 节）：

  | 告警 | 触发条件（摘要） |
  |---|---|
  | `InstanceRestartLoop` | 同一租户 10 分钟内实例重启 ≥ 3 次，或出现 `instance.restart-gave-up` / `instance.recover-gave-up` |
  | `EgressDenyRateSpike` | 15 分钟出域拒绝率 > 20%、超过 24 小时基线的 3 倍，且拒绝数 ≥ 10 |
  | `AuditWriteFailed` | 5 分钟内审计写失败数 > 0（critical，立即） |
  | `PepDenyRateSpike` | 15 分钟 PEP 拒绝率 > 30%、超过 24 小时基线的 3 倍，且拒绝数 ≥ 20 |
  | `DbConnectionsExhausted` | 连接池等待 > 0 持续 2 分钟、5 分钟内出现获取超时，或数据库连接数 / 上限 > 0.9 持续 5 分钟 |

  - 每条规则至少两个 `vmalert-tool unittest` 用例：刚好触发、刚好不触发。
  - 另有用例证明：来自非可信来源（标签不符）的同名序列不触发规则。

- **AC9 告警外发与告警链路自身的失效**：
  - **路由**：
    - `critical` → `ops-critical`（等待 10 秒，1 小时重复）；
    - `warning` → `ops-warning`（分组 5 分钟，12 小时重复）；
    - `Watchdog` 每 5 分钟发到 `watchdog` 接收方。Watchdog 的内容带当前活动静默数；接收方须配置"超过 15 分钟收不到即告警"（部署验收项）。
  - **接收方**：只允许 SMTP（STARTTLS / TLS）与 HTTPS webhook。TLS 必须校验证书：配置 CA，地址为 IP 时必须配置 `server_name`。
  - **登记与校验**（`pnpm obs:render`），以下情况拒绝渲染：
    - 地址不在 `alertReceiversAllowed` 中，或不是私有地址；
    - 地址落在部署自身的网段内：compose 的 `172.30.0.0/16`、Kubernetes 的 Pod 与 Service 网段、OpenBao、数据库与各服务的固定地址；
    - 使用了其他接收方类型；
    - 生产缺少 `watchdog` 接收方。
  - **静默**：只能在 Alertmanager 容器内以 `amtool` 创建。任何活动静默都触发 `SilenceActive`（warning），并体现在 Watchdog 内容中。因此即使静默覆盖了 `SilenceActive` 本身，外部仍能看到。
  - **告警内容**：只含告警名、事件名、服务、级别、计数、开始时间、`tenant_id`（如有）与处置锚点。
  - **宿主级告警**：`egress-lock.sh`、`openbao-audit-check`、`openbao-login-check` 统一写 `/var/log/guling/alerts/<组件>.jsonl`；Collector 只读挂载，转为 `guling_alert_events_total{guling_ingress="host"}`；每次运行写心跳。
  - **任务心跳**：archiver（compose 每轮 / CronJob 每次）、`openbao-audit-check`、`openbao-login-check`、`egress-lock-check` 成功即更新心跳；超过 3 个周期没有成功即 `JobMissed`（critical）。
  - **服务失联**：预期服务 3 分钟内没有 `guling_process_up` 即 `ServiceTelemetryMissing`（critical）。
  - **冒烟**：本地接收方为 `alert-sink`。断言：
    - 服务告警与宿主级告警 2 分钟内到达；
    - Watchdog 持续到达；
    - 加一条静默后，Watchdog 内容中的静默数变为 1，`SilenceActive` 到达。

### 计量

- **AC10 内核侧实验 V7 与能力声明**（REQ-MOD-003、REQ-KER-001）：
  - 实验 `experiments/src/v7-model-attribution.ts` 只观察模型端收到的请求，不读写 DSH_HOME。它回答设计第 6.2 节的问题，包括会话工作目录（含 UUID）是否随请求发给模型（R48）。
  - kernel-port 能力 `modelAttribution`：`request-field`（带字段位置）、`working-directory` 或 `none`。
  - 能力值只写在 kernel-dsh 方言中；server 把它记入实例；网关只按记录分支。
  - 契约测试"模型请求按声明携带会话归属"在假内核与真实 DSH 上运行；`none` 时断言确实没有可用载体。
  - DSH 接触面清单新增一行。

- **AC11 按空间 / 成员归属**（REQ-MOD-003）：
  - **`request-field`**：按声明字段取内核会话 id，经安全定义函数查得会话（执行者会话按其行上的空间、成员）。
  - **`working-directory`**：在消息文本中查找本部署格式的工作目录（AC17 之后为别名路径）。只在恰好出现一种、且该实例上存在对应的活动会话时归属。伪造的路径只会让请求变为未归属，不能把用量记到他人名下。
  - **`none`**：
    - 空间：该实例上所有 starting / active 会话，以及在监督截止时间（规格 022）内刚结束的会话，都属于同一个空间时，归属到该空间，成员为空；否则未归属；没有会话支撑的请求未归属；
    - 成员：一律未归属。
  - 归属从不影响请求：不拒绝、不延迟（查询超时 50 ms）。
  - 计量行增加空间、成员与 `day_zone`。新行的日期按 `GULING_REPORT_TZ`（默认 `Asia/Shanghai`）切分，存量行保持 `UTC` 并在报表中标注。
  - 未归属按原因计数；能力不是 `none` 时，1 小时未归属占比 > 5% 即告警。

- **AC12 单价与费用**（REQ-MOD-003）：
  - `model_prices` 只追加：生效日期不得早于部署时区的当天；元 / 百万 token；输入、输出分开；`CNY`。
  - 费用在查询时计算：`rerouted` 行按 `guling-default` 的单价计；没有单价的行费用为空，标"未定价"。
  - 金额按行舍入到分，合计以未舍入值求和后再舍入。
  - 唯一来源是租户管理员维护的价格表。
  - `model.price-set` 审计写入失败时，写入被拒绝并回滚（测试）。

- **AC13 用量与费用报表**（REQ-OPS-005 第 3 条、REQ-MOD-003、NFR-SEC-001）：
  - **接口**：`GET /api/admin/usage`（范围 ≤ 92 天，`groupBy` ⊆ {day, space, member, model}），以及 `GET` / `POST /api/admin/model-prices`。
  - **授权**：

    | 角色 | 报表 | 价格读取 | 价格写入 |
    |---|---|---|---|
    | 租户管理员 | 本租户 | 是 | 是 |
    | 审计员 | 本租户，只读 | 是 | 否（403） |
    | 其他角色（含空间负责人、普通成员、平台管理员） | 403 | 403 | 403 |

  - 跨租户参数得到空结果。
  - 每次查询写审计 `usage.report-viewed`，审计失败即拒绝。
  - **控制台"用量与费用"页**：按日表格与合计；未定价、未归属（附原因）、UTC 存量的标注；租户管理员维护单价。

- **AC14 保留期**：

  | 数据 | 保留期 |
  |---|---|
  | 指标 | 90 天 |
  | 日志 | 186 天（另有磁盘上限，达到 80% 告警） |
  | 链路 | 7 天 |
  | Alertmanager 通知记录与静默 | 5 天 |
  | `model_usage` | 默认 25 个月，最少 13 个月；由函数清理，写审计 `metering.purged` |
  | `model_prices` | 永久 |
  | `sessions.turn_trace` | 每回合覆盖，会话结束置空 |

  - 配置低于下限即拒绝。

- **AC15 OpenBao 审计日志转存**（规格 019 推迟项、NFR-CMP-002）：Collector 只读挂载 `baoaudit` 卷，经 `filelog` 写入 VictoriaLogs（186 天）。轮转后不丢、不重。

- **AC16 开销**（NFR-PERF-002、NFR-PERF-001）：
  - 启用遥测后，`bench:pep` 默认场景的 P95 增加 ≤ 1 ms，且仍 < 20 ms。
  - 网关的归属提取在 4 MiB 请求上 ≤ 5 ms。
  - 导出不阻塞请求路径（队列有界，满了即丢弃并计数）。

- **AC17 工作目录别名**（安全审查 M2，R48；只在 V7 证实工作目录随请求发往模型时实施，否则只登记 R48 为"已核实不存在"）：
  - 会话工作目录改为 `<WORKSPACE_ROOT>/<租户别名>/<空间别名>/<成员别名>`，保留三级嵌套与三级 AGENTS.md。
  - 别名 = base32(`CryptoSuite.hmac`(部署别名密钥, `<段类型>:<UUID>`)) 的前 26 个字符。密钥在 OpenBao `platform/server/workspace-alias`。
  - 会话行记录其别名路径 `sessions.workspace_alias`，归属函数按它查找；网关不需要密钥。
  - 测试：出域后端收到的请求中，本租户、空间、成员的 UUID 出现次数为 0（隔离与冒烟各一）。
  - 原语登记到规格 021 的清单，国密模式下为 HMAC-SM3。
  - 旧目录不再使用，由 server 的维护任务删除（工作目录卷由 server 读写）。

## 边界情况

- **Collector 或后端不可用**：服务照常工作，导出丢弃并计数；由 `ServiceTelemetryMissing` 或 Watchdog 发现。遥测不是安全控制，审计写失败仍拒绝操作。
- **短命进程**：退出前刷新导出，最多 5 秒；心跳规则兜底。
- **致命退出**：导出可能来不及；标准输出（同样经白名单）仍有记录。
- **OTLP 令牌不可用**（OpenBao 不可达）：遥测降为空实现并写标准输出告警。服务的可用性不依赖遥测，但 `ServiceTelemetryMissing` 随即触发。
- **他租户、已关闭会话、迟到的请求**：一律记为未归属并附原因。
- **执行者会话**：与父会话同一工作目录，同一空间与成员。
- **压缩上下文后载体消失**（V7 Q3）：该能力不成立，声明为 `none`，不采用弱化形态。
- **价格当天生效**：当天全部用量按新价计算，页面写明。
- **时区变更**：新行写新的 `day_zone`，存量不重切。
- **别名密钥轮换**：已有会话的工作目录不变（在创建时固定）；新会话使用新别名；按成员的 AGENTS.md 随新路径重新渲染。

## 不做

- 自动插桩；收集 DSH 自身遥测；DSH 进程内的任何埋点（宪章 2）。
- kernel、connectors 网络上的遥测接收端（→ 4.12 再评估）。
- 租户级观测界面；审计员与租户管理员进入 Grafana。
- 云端或公有 SaaS 的遥测与告警渠道。
- 空间负责人与成员的自助用量视图、CSV 导出、预算与配额（7.1）。
- 按会话的费用；阶梯价与缓存折扣。
- Grafana 单点登录（每位运维一个本地账户）。
- 告警的自动处置（规格 025 的 `egress-lock` 停 edge 不变）。

## 修订记录

- 2026-11-15 初稿。
- 2026-11-15 按安全审查（2 高 3 中、低项）与文档审查（8 项）修订：
  - **H1**：每服务独立接收端与令牌、Collector 覆盖 `service` 标签、指标名白名单、规则只认可信来源、伪造测试（AC6、AC8）。
  - **H2**：日志字段白名单（标准输出同样适用）、错误只导出类型与错误码（约 40 处改写）、去掉客户端 IP、不记录 span 异常事件与状态消息、Collector 删除 span 事件；更正"`redaction` 覆盖日志正文"的说法（AC5）。
  - **M1**：去掉 kernel、connectors 网络上的接收端；runtime-host 指标由 server 代为导出，连接器 span 由 data-plane 代为生成，偏离登记；只有 vmalert 能到达 Alertmanager；静默告警；每接收端独立队列（"可交付、偏离"、AC6、AC9）。
  - **M2**：R48 无条件登记；V7 证实时实施工作目录别名（AC17）。
  - **M3**：每位运维一个 Grafana 账户、Grafana 登录日志转存、数据源锁定、独立主机名；接收方校验排除部署自身网段并要求校验证书（AC9）。
  - **低项**：成员外键与 VictoriaLogs 删除钩子移到 5.3；连接器名用精确清单；Collector 地址改为空闲地址；网关不向后端发送 `traceparent`。
  - **文档 1**：不给审计表加列，改为 span 与日志携带审计序号（AC4）；ADR-0031 写明对 ADR-0020 / 0024 / 0030 的修订。
  - **文档 2**：V7 = `none` 时的空间归属与成员偏离（"可交付、偏离"、AC11）。
  - **文档 3**：清洗模式补齐 `gws_`、`gws2_`、`gls2_`、`glm4_` 与句柄方案 2；杂凑经 `CryptoSuite`；规格 021 原语清单增补。
  - **文档 5**：T001 是锁定全部版本的硬性前置，有锁定测试（AC1）。
  - **文档 6**：OpenBao 路径与策略（设计第 2 节）。
  - **文档 7**：同步清单补充。
  - **文档 8**：前言补 NFR-SEC-001、NFR-PERF-001；4.3a 已提交；`model.price-set` 审计失败测试。
- 2026-11-15 按安全复审（通过，附条件）修订设计：R48 的可关联性剩余（M2）、按实例归属空间时计入刚结束的会话（N1）、R46 中代发的 runtime-host 指标可被伪造（N2）。
- 2026-11-15 按文档复审修订设计与 ADR-0031：别名路径修订 ADR-0014；同步清单增加规格 003 AC5、规格 001、REQ-SES-005 注与路线图 4.7 完成标准。

- 注记（2026-11-16，[规格 036](../036-agent-factory-presets/spec.md) 实施，步骤 6.2）：4.7 恢复时：preset 会话的工作目录为 `<aT>/<aS>/<aM>~p<32 位十六进制>`，匹配器须接受该形态并按 `preset_hash` 区分会话（规格 036 E4）。
