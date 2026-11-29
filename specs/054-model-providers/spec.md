---
status: approved (autonomous, 2026-11-26；原型期，用户要求"设置 › 模型像 DSH 一样配置模型")
spec: 054-model-providers
requirements: [REQ-MOD-001, REQ-MOD-002, REQ-EGR-001, REQ-EGR-004]
roadmap-step: 原型期（模型提供商）
---

# 模型提供商：在设置 › 模型中填入 API 密钥即可使用其模型

## 目标

DSH 的"设置 › 模型"：一行一个提供商（状态圆点、编辑 / 删除），下方虚线"+ 添加模型提供商"，填入 API 密钥即可使用其模型。古灵多租户：

| 角色 | 能做什么 |
|---|---|
| 租户管理员 | 在工作台设置 › 模型（与 DSH 同样的界面）和控制台"模型目录"页添加、编辑、删除本租户的提供商，测试连接。两处共用同一后端。 |
| 成员 | 看到本空间可用的提供商与模型（状态圆点、"可能出域"），选择自己的默认模型；看到"由管理员配置"，不能填密钥。 |

成员个人 API 密钥不在本规格（P1 选项）。

## 添加提供商

1. 类型（OpenAI 兼容 / Anthropic 兼容 / DeepSeek）、显示名、Base URL（Anthropic 缺省 `https://api.anthropic.com/v1`，DeepSeek 缺省 `https://api.deepseek.com/v1`）、API 密钥。
2. 模型列表：经模型网关 `GET {base}/models` 自动发现；失败时手工填写。
3. "测试连接"：经模型网关发一个固定的极小请求（`max_tokens: 1`，内容为常量 `ping`，不含任何租户数据）。

**协议**：模型网关只转发 OpenAI 兼容的 `/chat/completions`。"Anthropic 兼容"指提供商的 OpenAI 兼容端点（Anthropic 官方 `https://api.anthropic.com/v1/chat/completions`）；原生 `/v1/messages` 协议转换不在本规格（P1）。发现模型时对 Anthropic 类型另带 `x-api-key` 与 `anthropic-version` 头。

## 数据与密钥

- 迁移 0051：`model_providers`（`tenant_id`、`id`、`kind`、`display_name`、`base_url`、`key_version`、时间与修改人；全部 L1、不加密；RLS）、`model_provider_status`（按"提供商键"记最后一次测试结果；L1）、`member_model_preferences`（成员默认模型；L1）。server（`guling_app`）读写；网关（`guling_gateway`）只读 `model_providers`。
- 提供商的每个模型是一行模型目录（`model_catalog`）：名称 `<id>.<模型名规整>`、后端 `tp-<id>`、`egress = true`、`key_ref = openbao:kv/guling/<租户>/models/tp-<id>`。目录行只由本功能在同一租户事务中维护；控制台"修改 / 删除目录项"对这些行返回 400 / 409 `provider-managed`；部署后端清单的名称不得以 `tp-` 开头（启动拒绝）。
- 密钥**只写**：经 server 写入 OpenBao `kv/guling/<调用者租户>/models/tp-<id>`（字段 `apiKey`，同 `pnpm secrets:model-key`）；server 策略只增加 `tp-*` 的 create / update 与元数据 delete，不能读。响应、日志、错误、审计都不含密钥；编辑时留空表示不改。每次换密钥 `key_version + 1`，网关的密钥缓存以版本为键，换密钥立即生效。
- 删除提供商：其模型被任一空间路由引用时 409；否则删目录行、提供商行、状态行与 OpenBao 元数据（全部版本）。

## 出域（安全审查范围）

- 租户添加的提供商**一律出域**：网关把 `tp-` 后端当作 `egress: true, auth: tenant`，经 EgressGuard 规则、监督复核、别名、审计；租户出域开关关闭时改投域内缺省（REQ-EGR-004）；只限域内的实例照旧改投 / 拒绝。只有平台的部署后端清单能声明域内后端。
- Base URL 必须 `https://`，不得带用户信息、查询或片段；server 写入时检查，网关使用时再检查。只有本机开发显式设置 `GULING_DEV_PROVIDER_PRIVATE=1`（且 `GULING_DEPLOYMENT=compose-dev`，否则网关拒绝启动）才接受 `http://` 与私网地址；远程测试服务器不设（安全审查 M4：它面向公网）。
- 防 SSRF：网关连接租户提供商时每次解析并只交给套接字**公网地址**（拒绝回环、私网、共享、链路本地、未指定，以及 NAT64、6to4、IPv4 兼容、基准测试、保留与组播地址），不跟随重定向。
- 改 Base URL 的主机（origin）必须同时重新填写密钥（400 `provider-key-required`，安全审查 M2）；密钥版本取自全局序列，删除后同 id 重建也不会拿到网关缓存中的旧密钥（M1）。
- 新增模型时列出本单位将可选用它们的空间，确认（`confirmEgress`）后才保存，审计记录这些空间（409 `egress-confirmation-required`，M3）。
- 网关每次请求在同一查询（RLS）中读目录行与提供商行，不缓存提供商；租户只能用到本租户的行与本租户路径的密钥。
- 发现与测试经网关内部监听 `POST /internal/providers`（server 服务令牌 `typ: model-provider`）；网关按租户从数据库取 URL，server 不能指定地址。部署关闭出域（`EGRESS_ENABLED=false`）或租户未允许出域时拒绝。

## 可用模型与默认模型

- 每个空间的内核配置（profile）在空间路由与 preset 路由之外，加入本租户全部提供商模型（租户级可用；按空间限制为 P1）。
- 成员默认模型存在 `member_model_preferences`；新建会话没有 preset 编排模型时，若默认模型在该空间可用且内核支持按会话指定模型（`KernelCapabilities.perSessionModel`），会话使用它。
- 平台后端的目录模型（如 `claude` 经 `claude-gate`）按后端分组显示为"平台提供"的一行（`claude` → "anthropic / Claude"），管理员可测试，不能编辑或删除。

## 状态圆点与审计

绿：最后一次测试成功；红：失败或从未测试。审计 `model-provider.created` / `updated` / `deleted` / `test-requested`（发出前）/ `tested` / `discovered`（发出前）（只记 id、类型、显示名、主机名、模型数、结果码，从不记密钥或完整 URL 路径之外的内容）；审计写入失败则拒绝该操作（创建 / 编辑 / 删除时审计与写入在同一租户事务中，OpenBao 写入失败回滚）。

## 接口

`docs/04-api/openapi/model-providers.yaml`（server）与 `model-gateway-internal.yaml` 的 `/internal/providers`。错误码：400 `invalid`、`provider-invalid`、`provider-url-invalid`、`provider-managed`；403；404 `not-found`；409 `provider-in-use`；503 `credential-store-unavailable`、`provider-gateway-unavailable`、`audit-unavailable`、`egress-off`。

## 验证

单元测试：core（服务：权限、只写密钥、审计失败拒绝、https、托管目录行）、网关（租户隔离、`tp-` 一律出域、地址检查、内部端点）、server（接口装配）、web（设置 › 模型的管理员与成员视图）。测试服务器上以 Playwright：管理员添加提供商 → 测试连接为绿 → 医生选为默认模型并得到回复。

## 换密钥 / 换模型即时生效（2026-11-26 补充）

- 网关每次请求都按 RLS 重读目录行、提供商行与密钥覆盖行；密钥缓存（5 分钟）以密钥版本为键，换密钥后下一次请求即用新密钥，已有会话无需重启。
- 平台提供的行：部署后端 `auth: tenant`（如 `claude-gate`）时，租户管理员可点"编辑"填入本单位自己的密钥，写到 `kv/guling/<租户>/models/tp-o-<后端>`，记录于 `model_backend_keys`（版本取全局序列），网关以它取代目录行的密钥引用；`auth: platform` 的密钥由平台管理员以 `pnpm secrets:platform` 配置，网关启动时读取（换后需重启网关）。
- 会话记录创建时使用的模型（`sessions.model`，L1）；输入框下方显示会话自己的模型。
- 提供商拒绝密钥（401/403）时网关返回 502 `backend_auth_failed`「模型提供商拒绝了 API 密钥：请管理员在“设置 › 模型”中检查并更新密钥」；测试连接为红（`auth-failed`）。
- 端到端单元测试 `apps/model-gateway/test/model-provider-switch.test.ts`：server 接口 → 网关 → 本地 HTTPS 假提供商。

## 安全审查（2026-11-26）

无高危。M1–M4 与 L1、L4 已修。余下记待办：L2（OpenBao 写入 / 删除在数据库事务内，提交失败会留下孤立密钥或缺密钥的行，不泄露）、L3（网关 `/internal/providers` 只查部署出域开关，租户开关由 server 检查）、L5（开发开关下 http 明文发送密钥，只用合成数据）、L6（控制台目录行可引用 `tp-` 密钥路径，同租户、可忽略）。

## 成员自己的提供商与平台行多模型（2026-11-27，用户决定"两者都要"）

**成员自己的提供商（像 DSH）**
- 每位成员（不只租户管理员）在工作台"设置 › 模型"看到"+ 添加模型提供商"，添加只属于自己的提供商（`scope: personal`），可编辑、删除、测试、发现模型。界面分"我的提供商"（标"只你可用"）与"由管理员配置"两组；管理员添加时可选"全单位"或"只我自己"。
- 键 `mp-<id>`（`id` 为 8 位随机小写字母数字，租户内唯一），模型名 `mp-<id>.<模型>`，**不是模型目录行**。迁移 0054：`member_model_providers`（`tenant_id`、`member_id`、类型、显示名、Base URL、后端模型名清单、`key_version`；全部 L1、不加密；RLS；server 读写、网关只读）。仓储每个查询都带（租户、成员）。
- 密钥只写到 OpenBao `kv/guling/<租户>/models/tp-m-<id>`（沿用 server 现有 `tp-*` 只写策略，无需改策略）；租户提供商 id 不得以 `m-` 开头。响应、日志、审计都不含密钥。控制台目录不得使用 `mp-` 名称或 `tp-m-*` 密钥路径（服务拒绝 + 迁移 0054 的检查约束），网关对引用 `tp-m-*` 的目录行一律"密钥不可用"；部署后端清单不得用 `mp-` 前缀。
- 只有本人能看到与管理：其他成员（含租户管理员）对 `mp-` 键一律 404；审计 `model-provider.*` 带 `scope: member`，审计失败拒绝、OpenBao 写入失败回滚。
- 可用范围：本人的模型只加入**本人个人实例**的内核配置（`SessionConfig.profileFor(…, memberId)` 只在个人实例路径传入成员；共享 / 试跑 / 创作实例从不含）。默认模型可以选它；会话照旧经 `perSessionModel` 以 `openSession({ model })` 使用，记入 `sessions.model`。未配置个人实例的部署中个人模型不可用（新会话退回空间缺省）。
- 模型网关：`mp-` 名称只解析成员提供商行（带所属成员），只有 `auth_model_instance` 给出的同一成员的个人实例可用；实例类别不是 personal、成员缺失或不一致一律 403 `model_not_allowed`（宪章 4）。一律出域：https、公网地址、EgressGuard、复核、别名、审计；租户出域开关关闭或只限域内的实例照旧改投域内缺省。
- `/internal/providers` 新增 `op: member-models`（`providerId` + `memberId`）；`mp-` 模型的 `op: test` 须带 `memberId`，网关核对所属成员，否则 `not-found`、不发请求。

**平台提供的行多模型**
- 租户管理员在平台行（如 `claude-gate`）"编辑"中添加模型名（同一后端、同一密钥；`auth: tenant` 时用本单位密钥覆盖），每个成为一行目录模型（名称为规整后的后端模型名，如 `claude-opus-4-1`），记在 `model_platform_models`（迁移 0054），像租户提供商的模型一样加入本单位每个空间的内核配置。出域模型须先确认空间（M3）。平台配置的目录行不受影响；Base URL 与认证方式不可改。
- "获取模型列表"：`/internal/providers` 新增 `op: backend-models`，经该行的一个目录模型取部署后端地址与密钥 `GET {base}/models`。

**验证**：`packages/core/test/model-providers.test.ts`（成员只能管自己的、管理员看不到也管不了、只写密钥、审计失败拒绝、平台行添加模型）、`packages/core/test/model-gateway-providers.test.ts`（成员隔离、一律出域、`tp-m-*` 目录行拒绝）、`apps/model-gateway/test/providers.test.ts`（内部端点核对成员）、`apps/model-gateway/test/model-provider-switch.test.ts`（端到端：医生添加自己的提供商并得到回复，其他成员的个人实例与共享实例 403；平台行添加 `claude-opus-4-1`）、server 与 web 测试。`pnpm db:docs` 需要数据库，本机未运行（原型期栈只在测试服务器），待部署时补跑。

**安全审查（2026-11-27）**：无高危。M2（租户管理员可在 `auth: platform` 后端上添加用平台密钥的模型）已修：只有 `auth: tenant` 的平台行可添加模型（否则 400 `provider-managed`），界面只对这样的行显示"编辑"。L1（旧租户提供商 id 可能以 `m-` 开头而与成员密钥路径重合）已修：0054 给 `model_providers` 加检查约束。L3（恢复会话时个人实例 profile 缺少成员模型）、L5（每人 20 个上限的并发）已修。M1（任何成员都能把自己个人实例的出域请求指向自己选的主机，租户没有单独开关）为用户 2026-11-27 的产品决定，保留：请求仍经 EgressGuard、复核、别名与审计，租户出域开关与只限域内实例照旧生效，`model-provider.created`（`scope: member`）记录主机名；租户级"允许成员自带提供商"开关与主机白名单记为 P1 待办。余下记待办：L2（成员被删除后其 `tp-m-*` 密钥留在 OpenBao）、L4（管理员可在审计中看到成员所选主机名，属监督所需）、L6（成员可触发网关对任意公网 https 主机的发现 / 测试请求，未限速）。

## 按模型的回复上限（2026-11-29）

f8aa08a 给所有目录模型统一回复上限 32768；部分后端只允许更少（DeepSeek 类端点只允许 8 K 输出，超出时上游 400）。改为按模型：

- **设置**：管理员在"设置 › 模型"中为租户提供商的模型与平台行添加的模型填写"回复上限（token）"，成员为自己的提供商填写；留空为缺省。平台配置的目录行不能在此设置（400 `provider-invalid`）。接口 `maxOutputTokens`（按后端模型名的对象，256–1048576 的整数；编辑时给出即整体替换，不给则保留；平台行须与 `models` 一起提交），视图中每个模型带生效值 `maxOutputTokens` 与 `maxOutputTokensSet`；控制台"模型目录"表格显示"回复上限"列（控制台的目录修改不改变它）。审计 `model-provider.created` / `updated` 记录所设的值。
- **缺省**（`packages/core/src/model-output-limits.ts`，按后端模型名）：Claude Haiku 4.5 为 64000；Claude 3 为 4096、Claude 3.5 为 8192，其他 Claude 为 32000（Opus 4 / 4.1 恰为 32000）；deepseek-reasoner 为 32768；deepseek-chat 与其他 DeepSeek 为 8192；未知模型 8192；平台缺省模型 `guling-default` 为 32768（与原先相同）。
- **存储**：迁移 0062：`model_catalog.max_output_tokens`（可空）与 `member_model_providers.model_max_output_tokens`（jsonb 对象），L1、不加密；两表沿用已有 RLS 与授权。
- **生效**：内核配置（profile）的每个模型条目带各自的 `maxTokens`（共享、个人、执行者池实例）；模型网关解析路由时取同一值（改投本地缺省时用平台缺省模型的值），转发前把请求的 `max_tokens` / `max_completion_tokens` 收紧到它（不是不超过上限的正整数时改为上限；缺省或 null 不动），作为安全网。部署后每个实例的组合杂凑变化，下一次新建会话时重启一次。
- **验证**：`packages/core/test/model-output-limits.test.ts`、`model-providers.test.ts`、`model-gateway.test.ts`，`apps/model-gateway/test/http.test.ts`（转发体被收紧），`apps/workbench/test/model-providers.test.tsx`，真实 DSH 契约「回复长度上限」（两个上限不同的模型，缺省模型的 8192 生效）。`pnpm db:docs` 需要数据库，待部署时补跑。
