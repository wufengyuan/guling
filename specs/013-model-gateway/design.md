---
status: approved (autonomous, 2026-11-14)
spec: 013-model-gateway
adrs: [ADR-0020, ADR-0006, ADR-0009, ADR-0014, ADR-0016, ADR-0017]
---

# 模型网关与规则版出域判定 设计

## 方案

### 实例凭据

- `packages/crypto/src/model-token.ts`：`mintModelToken(key, instanceId)` = `glm_<instanceId>.<base64url(HMAC-SHA256(key, "guling-model-token-v1\0" + instanceId))>`；`verifyModelToken(key, token)` → 实例 id 或 undefined（格式、实例 id 语法、`timingSafeEqual`）。密钥 32 字节（`MODEL_TOKEN_KEY_FILE`，64 位十六进制，只给 server 与网关）。凭据不含密钥版本：轮换密钥需要重启所有实例（运维文档写明）。
- 接口先改 `docs/04-api/openapi/runtime-host.yaml`：`LaunchPlan` 增加 `instanceSecrets`，`secretEnv` 说明改为"由宿主注入；值来自宿主密钥或计划的 `instanceSecrets`（只限宿主允许的名称）"；`pnpm gen:contracts`。
- kernel-port `LaunchPlan` 新增可选 `instanceSecrets: Record<名称, 值>`：名称须出现在 `secretEnv`、不得出现在 `env`；值 `^[A-Za-z0-9._-]{1,512}$`（不做 `${INSTANCE_ROOT}` 替换）。适配器的 `plan()` 返回 `Omit<LaunchPlan, 'instanceSecrets'>`（适配器不能设置凭据，kernel-dsh 不改）；kernel-port 提供 `withInstanceSecrets(plan, secrets)` 校验并合并，`RuntimePool` 调用它。注释中"计划不携带密钥"的表述同步改写（`launch.ts`、`runtime-launcher`、规格 001 设计、`e2e/kernel/remote-dsh.contract.test.ts`）。
- **宿主侧白名单**（内核边界审查 H1 / 文档审查 H2）：runtime-launcher 启动策略与 runtime-host 配置新增 `allowedInstanceSecrets`（默认空；compose 只配 `GULING_MODEL_KEY`）。`buildEnv` 拒绝：不在名单内的名称、与 `allowedEnv` / `PATH` / `plan.env` 键重名的名称、与宿主持有密钥重名的名称。名单内的名称**不回退**到宿主密钥（宿主残留的旧共享密钥不会被悄悄使用）。
- runtime-host：响应、错误详情（含校验错误）、`GET /instances`、日志不含计划内容与密钥值（测试锁定，含超长与非法值）；内存中保存计划用于原地重启。`HOST_SECRETS_DIR` 不存在时按空处理。计划经 kernel 网络以明文 HTTP 传给 runtime-host（共享密钥认证），与 R17 同类，登记于 R17。
- core `RuntimePool`：新增依赖 `instanceSecrets(instanceId, profile)`（server 组合根必须提供；单测可省略），在 `try` 内调用（抛错时实例记为 failed），用 `withInstanceSecrets` 合并；重启沿用保存的计划。server 提供 `{ [profile.modelGateway.apiKeyEnv]: mintModelToken(key, id) }`。
- compose 移除 `host/GULING_MODEL_KEY`；`tools/stack` 停止生成 `MODEL_GATEWAY_KEY` 并删除旧文件，改为生成 `MODEL_TOKEN_KEY`（`.env`，不存在才生成）。
- **契约测试补充**（`packages/kernel-contract/src/suite.ts`，三个工厂：假内核、本机 DSH、经 runtime-host）：
  - a) 适配器 `plan()` 的 `secretEnv` 含 `profile.modelGateway.apiKeyEnv`；
  - b) 计划带实例凭据、宿主不提供该密钥时，模型端（sim-model 记录的请求头）收到 `Authorization: Bearer <实例凭据>`；
  - c) 原地重启后仍是同一凭据（锁定 DSH 的凭据来源：`dsh-home` 跨重启保留，其中的凭据文件不得优先于环境变量）——只通过模型端记录的请求头观察，不读写 DSH_HOME；
  - d) 凭据不出现在模型请求体与内核事件中（NFR-SEC-002 扩展）；
  - e) 模型端返回 403 时回合以失败结束、重试次数有上限（sim-model 增加脚本化错误指令）。结果写入接触面清单；若需要限制重试，只在方言的 provider 层配置。
  - 假内核的模型请求带上 `apiKeyEnv` 的值；`ContractFactory` 的 `secrets` 语义随之调整。

### profile 与路由

- server `profileFor(tenantId, spaceId)`：读空间配置 `modelRoute`，模型列表为 `[orchestrator ?? 'guling-default', executor]`（去重、去空），`defaultModel` 为第一个；名称须符合目录名规则或为 `guling-default`，否则拒绝建会话；`contextWindow` 暂固定 131072（4.7 起可由目录登记）；`baseUrl` 为 `MODEL_GATEWAY_URL`。`MODEL_IDS` 配置移除。
- 迁移 0012 给 `model_catalog` 加约束 `name <> 'guling-default'`；`putModel` 对该名返回 400。

### 出域规则（`packages/core/src/egress-guard.ts`，纯函数）

- `compileFormats(list)`：`IDENTIFIER_FORMATS` 为 JSON `[{ name, pattern, ignoreCase? }]`（名称 `^[a-z][a-z0-9-]{1,31}$`；≤ 20 条；pattern ≤ 200 字符，`u` 标志，可加 `i`；不得匹配空串）；不合规 → 网关拒绝启动。登记格式的回溯风险由运维控制（只登记简单格式），记入 R20。
- 归一化（每段文本）：全角数字、字母与加号转半角；遮蔽句柄 `h_[a-z2-7]{20}`；另生成一份"压紧"文本（数字之间的空格、连字符与点去掉），两份都扫描、命中取较大者。
- `scanRequest(body, formats)` → `{ rule, count }[]`：深度遍历请求体全部字符串与数字（含对象键），对每段文本运行：
  - `cn-id`：18 位（前后不紧邻数字；校验位正确；第 7–14 位为 1900 年起的合法日期）与 15 位旧号（前后不紧邻数字；第 7–12 位为合法 yymmdd）；
  - `cn-mobile`：前后不紧邻数字的 `1[3-9]` 开头 11 位，允许前缀 `+86` / `0086` / `86`；
  - 每个登记格式。
- 负例测试：合成连接器的检验、体征、医嘱结果文本、时间戳、工具调用 id、带小数的数值列表不得命中（"压紧"文本的误报回归，复审条件 2）。
- 已知局限（R20）：自由文本标识与准标识不在规则范围；固定格式之外的病历号依赖登记；随机 18 位数字约 1/11 恰好校验位正确（日期校验降低误报）。3.6 红队覆盖归一化变体。

### 网关领域（`packages/core/src/model-gateway.ts`）

- 端口：`ModelInstanceAuth.lookup(instanceId) → { tenantId, egressAllowed } | undefined`；`ModelRouteSource.get / list`；`UsageSink.add`；`AuditSink`。
- 配置：`backends: Map<名称, { egress: boolean }>`（每个后端必须声明是否在域外，部署事实）、`defaultLocal`（后端须为声明 `egress: false` 的 sim / ollama）、`egressEnabled`（全局开关，默认 true）。
- `authorize(header)`：校验 MAC → 查实例；失败 401 `invalid_credential`。
- `route(auth, model)`：`guling-default` → 默认本地；查目录：不存在 404；目录标为出域且出域不被允许 → 先改投（REQ-EGR-004：所有路由指向本地）；后端未配置 → 503；**实际出域 = 后端声明 egress 或 目录 egress**；实际出域且（租户不允许或全局关闭）→ 改投默认本地（`rerouted`）；`keyRef` 非空 → 503 `key_unavailable`。
- `checkEgress(auth, route, body)`：只对实际出域的路由；命中 → 审计 `egress.denied` 后 403；未命中 → 审计 `egress.allowed` 后放行；扫描或审计抛错 → 403 `egress_check_failed`。审计载荷 `{ instanceId, model, backend, rules? }`。每次出域请求一条审计，在租户咨询锁下串行（ADR-0016）；本步接受，4.4 增量缓存时一并评估。
- `meter(...)`：失败只记日志。

### 网关应用（`apps/model-gateway`，新进程）

- node:http；只在 `MODEL_GATEWAY_HOST:PORT`（compose 172.30.20.40:8090）监听。
- `GET /v1/models`；`POST /v1/chat/completions`：读体（≤ 4 MiB，JSON 对象，`model` 为字符串）→ 授权 → 路由 → 出域判定 → 改写 `model`；流式时补 `stream_options.include_usage`（客户端未要求时，转发时丢弃只含用量的块）→ 以新对象序列化转发（只发 `content-type` 头）到 `BACKENDS[backend].url + /chat/completions`（超时 120 秒）。后端非 2xx → 502（不转发正文）。
- 配置：`DATABASE_URL_APP_FILE`、`MODEL_TOKEN_KEY_FILE`、`BACKENDS`（JSON：`{ "sim": { "url": "…/v1", "egress": false }, "openai-compatible": { "url": "…", "egress": true } }`，`egress` 必填）、`DEFAULT_LOCAL`、`IDENTIFIER_FORMATS`、`EGRESS_ENABLED`；生产环境（`NODE_ENV=production`）使用 `sim` 后端须 `GULING_ALLOW_SIM_MODEL=1`；不合规拒绝启动。
- 依赖规则 `model-gateway-boundaries`（允许名单）：core、db、crypto、Node 内置模块。

### 数据（迁移 0012）

- `tenants.egress_allowed boolean not null default false`（L1）。**不授予列级 update**（`tenants` 无 RLS）：security definer 函数 `set_tenant_egress(p_allowed boolean) returns boolean`（返回修改前的值）只作用于 `current_setting('app.tenant_id')` 的租户；未设置租户上下文即报错。强度与 RLS 相同（必须带租户上下文、经仓储）——它防止误改他租户，防不住持有应用角色且能切换租户上下文的服务（R18）。只授予应用角色。
- `auth_model_instance(p_instance_id)`：PL/pgSQL security definer，见规格 AC2。
- `model_usage`：RLS force；应用角色 `select`、`insert`、`update (requests, prompt_tokens, completion_tokens, updated_at)`。
- `model_catalog`：`check (name <> 'guling-default')`。
- 仓储：`PgModelInstanceAuth`、`PgModelRouteSource`、`PgUsageSink`；`PgModelCatalogStore.getEgress / setEgress`（后者经函数）。

### server 与控制台

- `internal.yaml`：`getTenantEgress`（`model.list`）、`setTenantEgress`（`model.manage`）；`ModelInput` 增加 `confirmEgress`（布尔，可选）；`putModel` 增加 409 `egress-confirmation-required`（`details.spaces: [{ id, name }]`）。`pnpm gen:contracts`。
- server 不知道网关的后端声明，按保守口径判定**可能出域**：`egress` 为真，或后端不是 sim / ollama（复审条件 1）。
- core `ConsoleService.putModel`：被空间引用的条目从"不可能出域"变为"可能出域"（改标志或改后端）时，没有 `confirmEgress` → 409 列出空间；有则保存并在审计 `model.upserted` 的载荷中记 `affectedSpaces`。
- 空间配置（规格 007 安全审查 M3）：空间负责人新把角色路由指向"可能出域"的模型时需要 `model.manage`（原规则只看 `egress` 标志）。
- `setEgress`：经仓储函数，审计 `tenant.egress-changed`（before / after）。
- 控制台模型目录页：出域开关（只租户管理员可改）；保存模型遇 409 时弹出确认框列出空间，确认后带 `confirmEgress` 重发。
- server 配置：`MODEL_TOKEN_KEY_FILE` 必填。

### compose

- `model-gateway`：kernel `172.30.20.40`（监听）、app `172.30.10.60`（出站：postgres、sim-model）、egress（出站）；`read_only`、`cap_drop`、非 root；secrets `database_url_app`、`model_token_key`。
- `sim-model`：只接 app 网络（`172.30.10.50`）。
- `BACKENDS`：`sim` → sim-model（`egress: false`）；`openai-compatible` → sim-model（`egress: true`：本地栈中由脚本化模型扮演"云端"，仍经出域判定）。`IDENTIFIER_FORMATS`：`[{ "name": "synth-mrn", "pattern": "SYN\\d{8}", "ignoreCase": true }]`。
- server 与 runtime-dsh：`MODEL_GATEWAY_URL=http://172.30.20.40:8090/v1`；server 挂 `model_token_key`；runtime-dsh 配 `ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY`，移除宿主模型密钥。

### 冒烟

- 现有对话检查改经网关（`guling-default` → sim）。
- "出域判定"：管理员登记 `cloud-sim`（`openai-compatible`，`egress: true`），开启租户出域，新空间编排模型指向它；普通消息得到回复；含 `SYN12345678` 的消息 → 该轮失败、审计有 `egress.denied`；关闭租户出域后在新会话发含病历号的消息 → 得到回复（改投本地）。
- 网络：kernel 网络访问 sim-model 不可达、网关端口可达；`docker network inspect` 断言 egress 网络上只有 model-gateway；kernel 与 connectors 网络无外网（已有检查）。

## 接口改动

- `docs/04-api/openapi/runtime-host.yaml`：`LaunchPlan.instanceSecrets`、`secretEnv` 说明。
- `docs/04-api/openapi/internal.yaml`：`getTenantEgress`、`setTenantEgress`；`putModel` 的 `confirmEgress` 与 409。
- 新文件 `docs/04-api/openapi/model-gateway.yaml`：`/v1/models`、`/v1/chat/completions`（错误结构、错误码表）。
- 审计事件类型：`egress.allowed`、`egress.denied`、`tenant.egress-changed`；`model.upserted` 载荷增加 `affectedSpaces`。

## 数据改动

迁移 `0012_model_gateway.sql`：

| 表.列 | 说明 | 级别 / 加密 |
|---|---|---|
| tenants.egress_allowed | 是否允许出域（默认否） | L1，加密：否 |
| model_usage.tenant_id / day / model / backend / egress / outcome | 计量维度（主键） | L1，加密：否 |
| model_usage.requests / prompt_tokens / completion_tokens / updated_at | 累计值 | L1，加密：否 |

另：`model_catalog` 保留名约束；函数 `auth_model_instance`、`set_tenant_egress`。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 内核凭据 | 每实例 HMAC 凭据，随实例失效；密钥不在 runtime-host；宿主只接受白名单内的实例密钥名、不回退共享密钥 | crypto、runtime-launcher、runtime-host 单测；契约测试；隔离测试 |
| 计划中的凭据 | 不回显、不记日志；明文经 kernel 网络（R17 同类）；同容器实例可读彼此环境变量（R11 扩充） | runtime-host 测试；记录 |
| 出域判定 | 按后端实际位置判定，不信任目录标志一方；归一化后扫描全部字符串；异常即拒绝；每次判定审计、不含命中文本 | 单测；隔离测试；冒烟 |
| 全域内 | 租户默认不允许出域；全局开关 | 单测；冒烟 |
| 出域开关 | 只能经函数改本租户；租户管理员；审计 | 隔离测试（不能改他租户）；单测 |
| 出域影响 | 被引用的模型变为可能出域（标志或后端）时须确认，审计受影响空间；空间负责人新指向可能出域的模型需管理员权限 | 单测；控制台测试 |
| 转发 | 不转发客户端请求头、后端响应头与错误正文；转发重新序列化的对象 | 网关单测 |
| 租户隔离 | 租户由实例凭据决定；目录与计量 RLS | 隔离测试 |
| 网络 | 网关唯一接 egress；kernel 网络到不了 sim-model；app 网络出口 4.6 关闭（R21） | 冒烟 |
| 残余 | 网关用应用角色（R18 扩展）；规则局限（R20）；app 网络出口（R21） | 记录 |

## 修订记录（实现审查，2026-11-14）

- 安全审查（不通过：1 高 4 中 5 低）后的修改：
  - H1 规则版判定改为：NFKC 归一化、删除格式字符、各文字的十进制数字映射为 ASCII；数字按"数字组链"读取，只按常见书写布局（11、3-4-4、3-8、7-4；18、6-8-4、6-4-4-4；15、6-6-3）组合相邻的组——分段书写后面再跟一个数字组也能识别，长数字串不开窗口；分隔符扩到 `/ _ – ， 、` 等；登记格式另在"去掉字母数字之间分隔符"的视图上匹配；不再遮蔽句柄（真实句柄为随机 base32，伪句柄可藏登记格式）；字符串中的 JSON（工具调用参数）解析后扫描，`\uXXXX` 转义解码。原"压紧视图"方案删除。
  - M1 出域路由中非文本的内容部件（图片、音频、文件）一律拒绝（规则名 `non-text-content`）。
  - M2 实例凭据改为 `glm_<实例 id>.<模型集合>.<MAC>`（MAC 覆盖 profile 的模型 id 集合）；网关拒绝集合外的模型名（403 `model_not_allowed`），`guling-default` 始终可用——实例不能借他空间路由的出域模型。
  - M3 `EGRESS_ENABLED` 只接受未设置 / `true` / `false`。
  - L1 冒烟只认本次运行新增的审计；L2 网关日志只记错误名、非流式响应限 16 MiB 且无法解析时 502；L4 流式单事件限 1 MiB、客户端断开即中止上游、超时改为空闲 120 秒；L5 网关拒绝把 sim / ollama 声明为出域。
  - 信息项：409 的 `details` 为字符串"名称（id）"（Error 结构的 `details` 是字符串数组），规格 AC6 据此理解；契约测试的占位进程只回报 `*_KEY` 变量。
- 内核边界审查（通过：2 中 2 低，已修）：kernel-dsh 测试锁定 DSH 遇 403 的具体行为（恰好一次、以错误结束、无事件、同一会话再被拒）与"换凭据重启后模型端看到新凭据"；适配器 `plan()` 返回 `AdapterLaunchPlan`，运行时池丢弃适配器自带的 `instanceSecrets`；契约用例 d 检查工具端；路由键对账只忽略无效路由，其他错误中止本次对账。

- 实现缺陷（步骤 3.5 冒烟发现，迁移 `0013_tenant_egress_lock.sql`）：`set_tenant_egress` 用 `for update` 锁租户行；同租户另一事务的审计触发器先取得审计咨询锁，随后 `audit_events` 对 `tenants` 的外键检查要该行的 KEY SHARE 锁，与 FOR UPDATE 冲突，而本函数接着写审计又在等那把咨询锁——死锁（40P01，表现为"审计暂不可用"）。改为 `for no key update`（只改非键列，与 KEY SHARE 兼容）。回归测试：`audit.isolation.test.ts`"审计并发"（旧锁级别下复现死锁）。`audit_events` 只引用 `tenants`，其余行锁（`spaces`、`model_catalog`）不构成此环。

- 规格 015 安全复审（2026-11-14）：多组窗口只在两种情况下成立——常见布局（任意分隔符；布局表补带点日期等）或全部组间为同一个非列表 / 时间分隔符（空白只用于逐位书写）且不是递增列表；X 后可接汉字；私有网段地址不参与读取，公网地址带端口按点分读取；JSON 原文视图中结构字符断开数字链。误报实测（各 3000 条）：日期、时间段、体征、检验数值列表、版本号、JSON 数字数组均为 0，公网 IPv4 12.7%（有意取舍，R20）。回归：`egress-guard.test.ts`"步骤 3.6 安全复审"。
- 规格 015 安全审查（2026-11-14）：分隔符改为任意非字母非数字字符（≤ 8 个）并删除控制字符；按数字组滑动窗口读取（11 / 15 / 18 位、取最短、非逐位书写时至多 5 组）取代布局表与整链读法；合法 IPv4（含端口）不参与；字符串中的 JSON 同时扫描原文与解析值（重复键、超长数字）。回归：`egress-guard.test.ts`"步骤 3.6 安全审查"。
- 规格 015 红队发现（2026-11-14，出域红队语料之外的独立探测，修复不降级）：(1) 非格式类不可见字符（组合符号、变体选择符、韩文 / 盲文填充符）打断数字——`normaliseText` 改为先 NFKD 分解、删除格式字符与组合符号等不可见字符、再 NFKC（组合符号叠在字母上，如 `N` + U+0307 → `Ṅ`，也能拆开）；(2) `+86` 粘在首组（`+86139 1234 5678`）或逐位书写——国家码从粘连组中拆出，整链读法去掉前缀；(3) 少见书写——分隔符加 `~ *`、组间分隔最多 8 个字符（原 3 个）、单独一组的校验字符 X；没有常见布局命中时把整条数字链按一个数读（逐位书写、4-4-4-4-2、6-6-6、⑴ 等），长度为 11 / 15 / 18 且校验通过才算。回归：`egress-guard.test.ts`"规格 015 红队发现"、`redteam.isolation.test.ts` 新增 9 种变体（修前放行 619 / 2688，修后 0）；对照组 440 条仍全部放行。

## 被否决的更简单方案

见 ADR-0020：LiteLLM、host 级静态密钥、runtime-host 派生凭据、按角色别名路由、默认允许出域（"默认混合"）。另：出域判定放在 data-plane（拦不住用户自己输入的标识，执行点必须在出口）；出域开关授予列级 update（`tenants` 无 RLS，任一持应用角色的服务都能改他租户）。

## 偏离

- AC9：NFR-PERF-003 要求 20 并发会话的基准；本步只在单测中测单次规则判定，并发基准与监督模型在 4.4 一并做。
- REQ-EGR-002"连接器登记的 id 格式"实现为部署登记的 `IDENTIFIER_FORMATS`（连接器自报格式的机制与真实连接器接入 7.x 一并设计）。
- REQ-MOD-003 按空间 / 成员计量推迟到 4.7；REQ-EGR-001 / NFR-PRIV-002 本步部分交付（app 网络出口 4.6）。
- 默认不允许出域，偏离实施方案"默认混合"（拿不准就拒绝）。
- 流程：本规格批准前已写了部分实现（模型凭据、出域规则、网关服务与 HTTP、迁移 0012 初版、出域开关接口与控制台开关），批准后按本设计调整。

## 需要同步的文档

- ADR-0020 定稿；ADR-0019 验证步骤与 R19：(f) 由登记格式拦截对话中的病历号（3.4），(b) 移到 4.4。
- `docs/02-architecture/kernel-surface.md`（#3 网关调用方式、模型 id 即路由键、DSH 对 4xx / 5xx 的行为；#11 实例凭据经 `instanceSecrets`；已知行为：`dsh-home` 与凭据来源；`verified-by`）。
- arc42 `05`（model-gateway 构件与依赖规则）、`06`（6.2 实现说明）、`07`（网络与服务、固定地址、app 网络出口）、`08`（8.5 规则版实现；8.9 网关错误结构例外）、`11`（R11 扩充、R17 扩充、R18 扩展到网关、新增 R20 规则局限、R21 app 网络出口）。
- `docs/04-api/README.md`、新 `model-gateway.yaml`、`runtime-host.yaml`；审计事件说明。
- `docs/05-database/design.md`（0012）与数据字典。
- `docs/07-operations/README.md`：网关配置、`MODEL_TOKEN_KEY_FILE`（轮换需重启实例）、`IDENTIFIER_FORMATS`（只登记简单格式）、`EGRESS_ENABLED`、告警；删除 `MODEL_IDS`、`MODEL_GATEWAY_KEY`。
- PRD 注记：REQ-MOD-001（"短期"= 与实例同生命周期）、REQ-MOD-002（路由在 3.4 生效）、REQ-MOD-003（3.4 按租户 / 模型；空间 / 成员 4.7）、REQ-EGR-001（部分交付）、REQ-EGR-002（部署登记格式）。
- 术语表：实例模型凭据（`glm_`）、全域内模式、实际出域。
- 路线图：4.3（OpenBao 按 `key_ref` 读模型密钥并按租户前缀授权、`MODEL_TOKEN_KEY` 迁入、网关专用数据库角色）、4.4（NFR-PERF-003 并发基准、准标识）、4.6（关闭 compose app 网络出口）、4.7（按空间 / 成员计量，先做内核侧实验）；进展日志。
- 规格 001 设计、`launch.ts` 与 runtime-launcher 注释、`e2e/kernel/remote-dsh.contract.test.ts`。

## 验收标准 → 测试

测试名以 REQ 编号开头。

| AC | 测试 |
|---|---|
| AC1 | `apps/model-gateway/test/http.test.ts`（路径、方法、体上限、错误结构、不回显、不转发请求头 / 响应头 / 后端正文） |
| AC2 | `packages/crypto/test/model-token.test.ts`；`packages/kernel-port/test/*`（`withInstanceSecrets`）；`packages/runtime-launcher/test/*`（白名单、重名、`NODE_OPTIONS` 被拒、不回退）；`apps/runtime-host/test/*`（不回显）；`packages/core/test/runtime-pool.test.ts`（合并、抛错记 failed、重启沿用）；契约测试 a–e；隔离测试（停止实例凭据被拒） |
| AC3 | `packages/core/test/model-gateway.test.ts`（路由各分支）；server 测试（`profileFor`）；`packages/core/test/space-config.test.ts`（保留名） |
| AC4 | `packages/core/test/egress-guard.test.ts`（归一化变体、日期、校验位、15 位、登记格式与忽略大小写、句柄、键名）；`model-gateway.test.ts`（后端声明出域而目录标不出域时仍扫描、审计内容、异常即拒绝）；冒烟 |
| AC5 | `model-gateway.test.ts`（租户与全局改投）；`space-config.test.ts`（开关权限与审计）；`packages/db/test/rls.isolation.test.ts`（函数只改本租户）；控制台测试；冒烟 |
| AC6 | `space-config.test.ts`（409 列出空间、确认后保存并审计、改后端也触发、空间负责人指向可能出域的模型被拒）；控制台测试（确认框） |
| AC7 | `model-gateway.test.ts`；`http.test.ts`（流式用量、丢弃未要求的用量块）；隔离测试（`model_usage` RLS） |
| AC8 | 冒烟 |
| AC9 | `egress-guard.test.ts` |

## 验证方式

`pnpm check`、`pnpm test:contract`（改了启动计划）、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`。

## 修订记录（规格 019，步骤 4.3a，2026-11-15）

- 实例模型凭据改为 v3：`glm3_<实例 id>.<模型列表>.<密钥版本>.<Ed25519 签名>`，server 经 OpenBao Transit `guling-model-token` 签名并以公钥验证后写入启动计划，版本记入 `kernel_instances.model_key_version`；网关只持公钥集合（每 60 秒整体替换，遇未知版本提前刷新一次）。`glm_` 凭据按前缀一律 401（`reason: legacy-token`）；v2 校验与 `MODEL_TOKEN_KEY` 已删除。
- 带 `key_ref` 的目录项可用：网关只取 RLS 下本租户目录行的 `key_ref`、校验路径前缀后从 OpenBao 读取（5 分钟缓存），失败 503 `key_unavailable` 并告警 `model.key-unavailable`。
- 对后端的请求一律 `redirect: 'error'`（修复：原实现未设置，带密钥的请求可被重定向）。
- 网关使用专用数据库角色 `guling_gateway`（迁移 0018）。
