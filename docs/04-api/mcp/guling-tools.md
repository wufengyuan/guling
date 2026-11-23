---
status: approved (autonomous, 2026-11-14)
---

# `guling` 工具服务（MCP）

会话挂载名 `guling`，模型看到的工具名为 `mcp__guling__<工具>`（DSH 方言 `toolName`）。传输：MCP Streamable HTTP（无状态、JSON 响应）。每次调用的身份只来自挂载请求头 `x-guling-session`（会话凭据，ADR-0010）；挂载地址中的实例 id 由会话代理写入，服务端与凭据绑定的实例比对。

提供方：步骤 3.1 起由数据平面工具总线提供（规格 010），挂载地址 `${TOOL_BUS_URL}/i/<instanceId>`；人在回路工具与写操作审批以服务令牌转调 server 的内部接口（步骤 2.7–2.12 期间由 server 的临时 `/mcp` 提供，已删除）。总线调用连接器所带的服务令牌在国际模式为 `EdDSA`、国密模式为 `SM2SM3`（规格 021 AC11）；连接器以 `GULING_CRYPTO` 选择校验器（`packages/mcp-kit` 的 `serviceTokenVerifier`），国密模式下不接受 `EdDSA`。

## `ask_user`（REQ-KER-004、REQ-APR-001，规格 004）

向会话本人提问。立即返回，不等待回答；回答（或拒绝、超时）稍后作为一条新的用户消息进入会话：`[古灵待办 <编号>] 已回答：<答复>` / `已拒绝` / `已超时（按拒绝处理）`。

输入：

| 字段 | 类型 | 说明 |
|---|---|---|
| `question` | string，1–2000 字 | 问题 |
| `options` | string[]，可选，≤ 8 项，每项 1–100 字 | 供用户选择的候选答案（用户仍可自由回答） |

输出（文本内容）：`问题已发送给用户（待办 <编号>）。回答会作为新消息发给你；在此之前不要假设答案，可以先结束本轮。`

错误一律以 MCP 工具结果 `isError: true` 返回，且不创建待办：

| 情形 | 文本 |
|---|---|
| 会话凭据缺失、无效、已吊销或到期；会话不在创建中 / 进行中；实例不匹配；执行者会话；成员已不能进入空间或已停用 | `身份校验失败` |
| 参数违反上表的类型或长度约束（由 MCP 协议层按输入 Schema 校验） | MCP SDK 的校验错误（`MCP error -32602: Input validation error: …`，英文） |
| 问题去掉首尾空白后为空、候选答案为空白 | `参数不正确` |
| 本会话待回答的问题已达 20 个（规格 004 AC2b） | `待回答的问题过多，请等待用户处理后再提问` |
| 审计或存储暂不可用（失败即拒绝，AC7） | `服务暂不可用` |


## 连接器工具（规格 010）

- 名称：`<连接器>_<工具>`（连接器名 `^[a-z][a-z0-9-]{1,30}$`，不含下划线；工具名 `^[a-z][a-z0-9_]{0,47}$`）。`tools/list` 只列出该会话 PEP 不会直接拒绝的工具（空间角色白名单、平台禁止清单、用途 × 级别）；凭据无效时为空列表。
- 每次调用逐次判定；结果：
  - 允许 / 已裁剪：文本为连接器结构化结果（已按路径裁剪超出级别的字段，替换为 `[已裁剪：Lx]`）的 JSON；
  - 拒绝：`isError: true`，文本为原因（如 `空间未对你的角色开放此工具`、`用途不允许访问该级别的数据`、`工具不存在或暂不可用`、`结果无法按字段裁剪`、`身份校验失败`、`服务暂不可用`；规格 020：`加密服务暂不可用，请稍后重试`（原因 `crypto-unavailable`：租户密钥不可用或没有可用 DEK）、`句柄暂不可用（映射尚未迁移），请稍后再试`（原因 `handle-unavailable`：回填窗口内尚未重加密的旧映射）、`数据完整性校验失败，已告警`（`crypto-integrity`：密文或句柄 HMAC 不符））；
  - 连接器返回错误（允许 / 已裁剪判定下）：`isError: true`；工具级别 ≤ 会话允许级别时文本为连接器的固定提示（如 `未找到患者`），否则为 `工具返回错误（详情超出可见级别，未展示）`（规格 011）；
  - 转审批（写工具）：结构化结果 `{ "status": "pending_approval", "approvalId": "<uuid>" }`，文本 `已提交审批（待办 <编号>）：用户同意后才会执行，执行结果会作为新消息发给你；在此之前不要假设已执行，可以先结束本轮。`
- 写操作结果作为新消息进入会话，前缀 `[古灵待办 <编号>] `，正文为下列之一：
  - `已同意，执行结果：<裁剪后的结果文本>`；结果为非结构化且超出可见级别时为 `已同意，执行结果：执行完成（结果超出可见级别，未展示）`；
  - `已同意，执行未成功：<原因>`，包括 `已同意，执行未成功：执行前校验未通过，未执行`（批准后会话已结束、成员已离开空间、白名单或用途已变化）与 `已同意，执行未成功：详情超出可见级别，未展示`（连接器返回错误且工具级别超出可见级别）；
  - `已同意，执行结果未知，请到业务系统核实`（连接器调用中断或执行中崩溃，写入可能已发生；同一待办在执行超时后又被清扫时可能出现两次）；
  - `已同意，但未能执行（数据平面暂不可用），请稍后让 agent 重新发起` / `已同意，但未能执行，请稍后让 agent 重新发起`（确定未开始执行）；
  - `已拒绝` / `已超时（按拒绝处理）`。

- 执行者会话（规格 024）：只读；工具 = 成员当前角色白名单 ∩ preset 工具 ∩ 委派的 `tools` ∩ 读工具；写工具、`ask_user`、`delegate_executor`
  一律拒绝（`执行者会话只能读取`、`执行者会话不能使用该工具`、`不在本次委派的工具范围内`）；交出过 L3 之后只能调用部署声明在域内的连接器
  （`执行者已看过高敏数据，不能调用域外连接器`），参数含本次可见的高敏值而连接器在域外即拒绝（`参数含本次可见的高敏数据`）；
  每个执行者收到的工具结果合计 ≤ 48 KiB（`执行者本次取数已达上限`）；状态不可核验即拒绝（`执行者状态无法核验，已停止`）。
- 标记（所有会话）：连接器结果的字符串值、键名与错误文本中的 `⟦`（U+27E6）、`⟧`（U+27E7）在交给内核之前中和为 `[`、`]`。
  执行者的允许级别为 L3 时，非标识的 L3 字段写成 `⟦L3⟧<值>⟦/L3⟧`（标识字段仍为句柄）；出域请求中出现标记即被模型网关拒绝（`l3-marker`）。

## `delegate_executor`（REQ-KER-003，规格 024）

- 输入：`{ "task": string (1–4000 字符), "tools"?: string[] (≤ 20 个总线工具名) }`。
- 只有根会话可以调用；不出现在执行者、创作实例与试跑池会话的 `tools/list` 中，内核不支持执行者会话或空间未配置执行模型时也不出现。
- `task` 中含 L3 标记（按网关 `l3-marker` 的视图：`\uXXXX` 转义解码、规范化之后）即拒绝（`委派内容含高敏标记`，审计 `task-l3-marker`，安全审查 M2）；
  只在人工回合中受理（执行者回合 `executor-turn-restricted`；回合来源未知 `执行者暂不可用，请稍后再试`，审计 `executor-turn-unknown`）；评估实例或评估标记未知时不列出、不受理。
- 数据平面再中和 `task` 中其余的 `⟦` `⟧`（含转义形式），再经输入防护与本地监督复核：命中注入即拒绝（`委派内容含疑似指令注入`，审计 `injection`），复核不可用即拒绝（`服务暂不可用`）。
  `task` 作为执行者会话的第一条用户消息投递，从不写入执行者工作目录（AC29）。
- 立即返回：文本 `已交给执行者 #<编号>，完成后结果会作为新消息发给你；在此之前不要假设结果，可以先结束本轮。`，结构化结果 `{ "status": "delegated", "executorId": "<uuid>", "number": <编号> }`。
- 错误文本（`isError: true`）与错误码：

  | 文本 | 错误码 |
  |---|---|
  | `执行者会话不能使用该工具` | 深度 1（`executor-nested`） |
  | `执行者回合中不能再委派或发起需要审批的操作` | `executor-turn-restricted`（403） |
  | `本回合委派次数已达上限` | `executor-delegation-limit`（429，每个人工回合最多 4 次） |
  | `同时运行的执行者过多，请稍后再试` | `executor-limit`（429） |
  | `当前会话不提供执行者` | `executor-unsupported-instance`（409，创作实例、试跑池、评估实例）、`executor-unsupported`、`executor-not-configured`；`executor-route-not-in-domain`（409，预留，执行者池起不再产生） |
  | `委派内容含高敏标记` | `task-l3-marker`（只在审计中，不经 server） |
  | `执行者暂不可用，请稍后再试` | `executor-unavailable`（503） |
  | `委派的工具都不可用` | `executor-tools-invalid`（400） |

- 执行者回合（结果以 `origin: executor` 投递所开启的回合）中，`delegate_executor`、写工具与内核权限请求一律拒绝（`executor-turn-restricted`）；server 的待办创建接口另行拒绝（安全审查 M1）。
- 任何会话调用未声明在域内的连接器工具时，参数（含对象键）中带 L3 标记即拒绝：`参数含高敏标记，不能发往域外连接器`（审计 `l3-marker-args`，安全审查 M2）。
- 父会话收到方式 B 的结果后，其模型路由一旦含可能出域的模型，server 结束该会话（系统关闭 `l3-route-locked`，安全审查 M3）。
- 结果消息（新的一轮）：`[古灵执行者 #<编号>] 结果：<文本>`，文本为下列之一：自由文本（方式 A）；整体包在 `⟦L3⟧…⟦/L3⟧` 中、高敏值替换为
  `〔已隐去〕` 的文本（方式 B，父会话路由全部在域内）；数据平面重新序列化的 `{"rows":[…]}`（方式 C：父会话路由可能出域或父会话在个人实例中，
  键为执行者收到的、级别不超过父会话的字段名，值原样取自工具结果或为句柄）。未能返回时：`[古灵执行者 #<编号>] 未能返回结果：<中文原因>`；
  超时 `已超时`；模型路由变化 `执行者因模型路由变化已停止`；实例异常 `执行者 #<编号> 因内核实例异常中断`。

## 合成临床连接器 `synth`（规格 011）

只含合成数据，compose 默认注册（`apps/connectors/synthetic-clinical`，详见其 README）。空间开放时在 `toolAllowlist` 写总线名。

| 总线工具名 | 类型 / 级别 | 参数 | 结果（字段级别） |
|---|---|---|---|
| `synth_ward_census` | 读 / L1 | `ward?`（`C3` / `R2` / `E5`） | `{ wards: [{ code, name, beds, occupied }] }` |
| `synth_patient_search` | 读 / L3 | `ward?`、`query?`（患者句柄或床位，不按姓名匹配；`research` 下忽略） | `{ total, patients[≤10]: { mrn, name, sex, age, ward, bed, admittedOn, diagnosis } }`；`mrn` 为患者句柄（L2），`name` L3，`bed` / `sex` / `age` / `admittedOn` / `diagnosis` L2，`ward` / `total` L1 |
| `synth_lab_results` | 读 / L2 | `patient`（患者句柄或床位）、`item?` | `{ bed, results: [{ item, value, unit, range, flag, takenAt }] }` |
| `synth_medication_orders` | 读 / L2 | `patient` | `{ bed, orders: [{ orderId, drug, dose, route, frequency, status, startedOn }] }`（含最近 5 条草稿） |
| `synth_vital_signs` | 读 / L2 | `patient` | `{ bed, vitals: [{ takenAt, temperature, heartRate, bloodPressure, spo2 }] }` |
| `synth_order_draft` | 写 / L2 | `patient`、`drug`（≤ 40）、`dose`（≤ 20）、`frequency`（≤ 20）、`note?`（≤ 200） | `{ draftId, bed, status: "draft" }` |

参数不允许控制 / 格式字符、双引号与反斜杠；`order_draft` 的 `drug` / `dose` / `frequency` 只允许汉字、字母、数字、空格与 `. % / -`。连接器错误文本：`未找到患者`（范围外与不存在相同）、`写操作必须经审批执行`、`该患者草稿过多`、`草稿存储已满`。

## 实体句柄（规格 012，ADR-0019）

- 连接器声明的结果标识（如病历号）以句柄 `h_` + 20 位 base32 返回；同一租户、同一连接器与实体类型下同一实体恒为同一句柄，可跨会话引用。句柄按 L2 处理：`research` 下显示为 `[已裁剪：L2]`。
- 把句柄传回时，只有连接器声明为"接受句柄"的参数会被解析（如 `synth_lab_results` 的 `patient`）；其他位置的句柄原样传给连接器。
- 文本：`句柄无效`（句柄不存在、属于他连接器或他实体类型、或无法解密）；`结果中的标识过多`（单个结果超过 200 个）；`工具返回错误（详情已隐藏）`（声明了标识或本次解析过句柄的工具返回错误）；声明了标识的工具返回非结构化结果，或任何结果中出现本次解析出的原值（值或键名）时，为 `结果无法按字段裁剪`；声明了接受句柄参数的工具，错误文本同样隐藏。
- 写操作：待办中显示句柄形式的参数，执行时再解析；解析失败投递 `已同意，执行未成功：执行前校验未通过，未执行`。

## 输入防护（规格 014）

- 工具结果中命中提示注入规则的字符串（值或键）整体替换为 `[已移除：疑似指令注入]`，其余内容不变；指令拆在同一字段的多行时该列替换，拆在多个字段或键值之间时整个结果替换为该占位文本；结果超过 64 KiB、或字符串与键超过 4000 个时返回 `结果过大`。连接器应避免把可由他人写入的自由文本原样返回（规则版只是绊线，R22）。
- 规格 022（步骤 4.4）起，规则之后另由本地监督模型复核：被标记的字符串或键同样整体替换为 `[已移除：疑似指令注入]`；复核暂不可用时读调用返回 `服务暂不可用`（全域内部署同样如此）。
- 连接器工具的标题、描述或参数结构中含指令性文本，或描述超过 1000 字、参数结构超过 8 KiB 时，该工具不被收录。

## preset 与工具列表（规格 036 AC4）

- 使用 preset 的会话，`tools/list` 只列出 PDP 不会直接拒绝、**且**在该会话 preset 工具集合（建会话时的快照 `preset_tools`）中的工具；`ask_user` 等不受空间白名单管辖的平台工具不受 preset 影响。
- 调用时 PDP 的输入与函数都不变（空间原白名单）。PDP 判定为允许、裁剪或转审批之后，工具总线再检查 preset 工具集合：不在其中即拒绝，返回"本 agent 未启用此工具"（原因 `preset`，由工具总线产生，不是 PDP 的输出；时间线与审计记录最终结论并带 PDP 原判定 `pdpDecision`）。
- preset 只能收紧：会话中可用的工具 = 空间当前白名单（按成员角色）∩ preset 工具集合；空间之后收紧白名单时自动更窄。

## 试跑会话中的工具行为（规格 036 AC6，ADR-0043）

试跑会话（绑定草稿 preset 的会话）只在试跑池实例上运行；实例与会话种类不一致的调用一律"身份校验失败"（审计 `tool.identity-mismatch`）。每次调用复核作者仍是本空间 `developer` / `space_owner`，否则"身份校验失败"。工具审计带 `trial: true`。

| 调用 | 试跑会话中的行为 |
|---|---|
| 连接器读（`allow` / `redact`） | 照常（按作者本人的权限、用途与范围取数） |
| 连接器写：工具类别为 `write`，**或** PDP 判定为 `needs_approval` | 不建待办、不解析句柄参数、不调用连接器；返回"试跑会话不执行写操作，未创建待办"；审计 `tool.write-skipped-trial` |
| `deny` | 照常 |
| `ask_user` | 照常（作者本人作答） |
| 其他内置工具 | 未登记即拒绝："试跑会话中不可用"（`kb_search`、`memory_lookup`、`delegate_executor`、`code_run`、`artifact_submit` 等在其所属步骤恢复时登记） |

## 连接器插件的工具（规格 038，ADR-0043）

插件是空间内由开发者编写、经审核发布的只读连接器（名称 `p-<slug>`），代码在插件运行容器中为每次调用新建的 gVisor 沙箱内运行。插件工具只经工具总线出现，不进入 DSH 实例（REQ-KER-005）。

- **命名**：与连接器工具相同，`<插件名>_<工具名>`（如 `p-bmi_calc`）；运维部署的连接器不能以 `p-` 开头。插件工具一律为读工具、级别 ≤ L2，不声明标识与接受句柄的参数。
- **已发布插件**：只出现在所属空间的目录中，且须由空间负责人写入角色白名单，成员会话才看得到；PDP 照常判定。插件被暂停、停用或尚未上线时，调用与"工具不存在"相同。
- **试跑可见性**：草稿插件的工具只在绑定它的试跑会话（建会话时的 `pluginDraftIds`，快照中的杂凑与运行容器都须一致）中可见；该会话的白名单输入 = 角色白名单 ∪ 绑定的草稿工具，PDP 函数不变。其他会话调用草稿工具与"工具不存在"相同。
- **试跑中写工具不执行**：试跑会话中，角色白名单内的写工具照常可见，但一律不执行、不建待办，返回"试跑会话不执行写操作，未创建待办"（同上一节"试跑会话中的工具行为"，审计 `tool.write-skipped-trial`）。
- **每次调用复核**：会话仍为试跑会话、作者仍持有作者角色、运行容器仍在目录中且杂凑一致；否则返回"插件暂不可用"。
- **上限与检查**（data-plane）：参数序列化后 ≤ 16 KiB；每个运行容器并发 1；响应 ≤ 256 KiB、15 秒超时、禁止重定向；每次调用后由外部监督进程核对运行容器。结果先经标识规则与令牌检查，再照常经级别裁剪与输入防护（规格 014）。工具审计带 `plugin: { id, draftId?, versionId?, bundleHash }`，试跑另带 `trial: true`。

错误一律以 MCP 工具结果 `isError: true` 返回固定文本，不回显插件输出：

| 情形 | 文本 | 审计 |
|---|---|---|
| 运行容器不在目录中、正在移出、不可达、超时、沙箱异常、监督核对未通过，或每次调用的复核未通过 | `插件暂不可用` | `tool.plugin-unavailable` |
| 该运行容器正有一个调用在进行（并发上限 1） | `插件繁忙，请稍后再试` | `tool.plugin-unavailable` |
| 响应超过字节上限 | `插件返回内容过大` | `tool.plugin-unavailable` |
| 参数中任何位置出现句柄形态的值（规格 012 的句柄格式）；不调用插件 | `插件参数不能包含句柄` | `tool.plugin-args-blocked` |
| 参数序列化后超过 16 KiB；不调用插件 | `插件参数过大` | `tool.plugin-args-blocked` |
| 结果命中标识规则（`sensitiveFindings`：证件号、手机号、病历号等形态）或含本次令牌原文；整个结果被拦截 | `插件返回了不允许的内容，已拦截` | `tool.plugin-result-blocked`（只记规则名） |
| 试跑会话绑定的运行容器已重启（外部监督进程观察到实例标识改变） | `插件暂不可用，请重新开始试跑` | `tool.plugin-unavailable` |

插件自身以 `ToolFailure` 返回的错误按连接器错误处理（上文"连接器工具"一节）：工具级别 ≤ 会话允许级别时文本为插件的固定提示，否则为 `工具返回错误（详情超出可见级别，未展示）`。

## 个人实例（规格 039，ADR-0044）

- 个人实例经中继到数据平面的个人监听（mTLS + `X-Guling-Stamp`），MCP 路径只有 `POST|GET|DELETE /mcp/i/<本实例 id>`。
- **回合门控**：凭据属于个人实例时，按凭据所属会话判定。回合外只接受 `initialize`、`notifications/initialized`、`tools/list`、`ping`；回合内另加 `tools/call`。
  JSON-RPC 批量请求一律 400 `batch-refused`，不是 JSON-RPC 请求 400，其他方法 409 `method-refused`。HTTP `GET`（SSE）与 `DELETE` 回合内外都放行，带请求体即 400。
  回合外的 `tools/call` 被拒，固定文本"当前不在对话回合中，工具调用被拒绝"（`outside-turn`）。
- **级别上限**：个人实例会话按 ≤ L2 判定（代码常量，不随访问策略变化），L3 工具与字段一律拒绝或裁剪（`personal-max-level`）。
- **`egress-flag-stale`**：每次 `tools/call` 按当前空间配置与插件集重新计算"只限域内"；应为真而实例不是时，级别 ≥ L2、声明 `identifiers` 或 `handleParams` 的工具被拒，
  固定文本"插件或空间数据源已变化，请重启实例后再使用该工具"。
- **回合有效性**（规格 040 AC14）：回合标记另要求 `turn_seen_at` 在 120 s 内（server 在回合中每 60 s 刷新），server 失联时回合窗口自然关闭。
- **审批**（规格 040 AC11）：个人实例中经工具总线调用 MCP 写工具，审批仍为异步——立即返回 `pending_approval`，处理结果作为新消息推回，回合不阻塞。
  只有 DSH 原生权限请求（`session/request_permission`，如工作区外写入）才阻塞回合，以权限卡片转交会话本人（ADR-0045）。
- **可执行内容**（规格 040 AC13）：`egress-flag-stale` 的插件集来自有效插件集与准备记录（粘滞的"自上次重建起可执行"）；来源出错按应为真。
- **执行者**：4.10 之前个人实例会话没有 `delegate_executor`，`tools/list` 不列出，`tools/call` 调用它返回未知工具；执行者凭据不能绑定个人实例（`executor-in-personal-instance`）。
- **按会话限速**（规格 044 协调者决定 3）：个人与创作实例的全部 `tools/call`（`guling` 挂载、创作监听与数据挂载）每会话每分钟 ≤ `DATA_GATEWAY_RPM`（缺省 60）、每回合 ≤ `DATA_GATEWAY_PER_TURN`（缺省 200），
  超出固定文本"调用过于频繁，请稍后再试"（`rate-limited`）；计数存储不可用时"服务暂不可用"（`rate-unavailable`）。同一会话同一原因（`rate-limited`、`outside-turn`）的拒绝每分钟只审计第一条，其余以汇总行（`suppressed`）写出。

## 数据挂载（规格 044，ADR-0046）

数据插件的每个数据 MCP 服务器在个人实例会话中以**同名**的会话级 MCP 挂载出现（模型看到的工具名与单机 DSH 相同，如 `mcp__synth__count_by_ward`），
端点为数据平面个人监听上的 `/mcp/i/<实例>/d/<挂载 id>`（经中继，与 `guling` 挂载同一会话凭据）。工具清单 = 该安装已确认、签名与运行中一致的读工具；写工具不出现。
回合外的 `tools/call` 与 `guling` 挂载相同：传输层 409 `method-refused`，服务层 `outside-turn`。原因码统一为 `outside-turn`（REQ-DP-010 与 ADR-0046 原写作 `no-active-turn`）。

被拒时返回 `isError: true` 与下列固定文本之一（不回显参数、结果或服务器的错误文本）：

| 原因码 | 文本 |
|---|---|
| `outside-turn` | 当前不在对话回合中，工具调用被拒绝 |
| `rate-limited` | 调用过于频繁，请稍后再试 |
| `rate-unavailable`、`data-plugin-unavailable`、审计写入失败 | 服务暂不可用 |
| `data-version-retired` | 数据插件已更新，请新建会话后再使用该工具 |
| `egress-flag-stale` | 插件或空间数据源已变化，请重启实例后再使用该工具 |
| `role-not-allowed` | 空间未对你的角色开放此工具 |
| `purpose-not-allowed` | 该工具不允许用于本会话的用途 |
| `level-exceeds-personal-instance` | 该工具的数据级别超出个人实例的上限 |
| `level-exceeds-executor` | 该工具的数据级别超出执行者的上限 |
| `executor-unverifiable` | 执行者状态无法核验，已停止 |
| `executor-fetch-limit` | 执行者本次取数已达上限 |
| `preset` | 本 agent 未启用此工具 |
| `scope-unsupported` | 该工具只能在全空间数据范围下使用 |
| `bad-handle` | 句柄无效 |
| `data-mount-not-found`、不在目录中的工具 | 工具不存在或暂不可用 |
| 运行器错误、凭据回显 | 工具暂不可用 |
| 服务器返回的错误 | 工具返回错误（详情已隐藏） |

结果：标识字段替换为句柄（命名空间 `dp-<安装>`）；超出会话可见级别的字段与未登记的标识按 L3 裁剪；有 JSON 部分或字段声明时非 JSON 内容部分全部丢弃；
交给模型的文本 ≤ `DATA_GATEWAY_RESULT_MAX_CHARS`（缺省 8 000，可在 2 000–16 000 之间配置），处理后超过 64 KiB 即"结果过大"。创作实例的数据挂载请求一律 403 `data-not-in-authoring`。
所有会话的数据插件结果中的 U+27E6 / U+27E7（含 `\uXXXX` 转义形式）在处理之前中和为 `[` / `]`（规格 024 AC27）。

### 执行者的数据挂载（规格 024 批次 B，AC26–AC28）

- 执行者会话的数据挂载 = 父会话当时的数据挂载 ∩ 委派的 `tools`（给出时，按内部名 `dp.<挂载 id>.<工具>` 选挂载；`delegate_executor` 的 `tools` 接受这种名字，
  父会话没有的挂载即 `executor-tools-invalid`）。server 在 `session/new` 时把它们与 `guling` 一同挂载（同名、同一执行者凭据），端点为数据平面**生产监听**上的
  `/mcp/i/<执行者池实例>/d/<挂载 id>`。生产监听只为执行者凭据提供这一路径，其他凭据（共享、试跑实例）404；个人监听不接受执行者凭据；创作 403 不变。
- 每次调用逐次复判：执行者 running、未过截止时间、可核验，父会话 active，**父会话当时仍有同一挂载与同一归档**，安装、空间停用、吊销、运行状态、绑定数据源与角色
  按当前状态——任一不满足即拒绝（撤销即生效，不以启动时的清单为准）。按会话限速同样覆盖执行者会话。
- 确认级别 L3 的数据工具只在执行者会话中、执行模型在域内（每次调用按执行模型目录行当时的后端在 `MODEL_BACKENDS_FILE` 中的 `egress` 判定，缺失 / 未知即出域）、
  成员为正式成员、用途的 `domainMaxLevel` 为 L3 时可见、可调用，否则 `level-exceeds-executor`；个人实例仍为 `level-exceeds-personal-instance`。
- 结果：标识字段句柄化；其他 L3 字段写成 `⟦L3⟧<值>⟦/L3⟧` 并入台账（首次交出 L3 与结果审计同一事务写入 `l3_served_at`，失败即作废结果）；
  数据插件视为域内连接器：交出 L3 后仍可调用，以台账值作参数时 `data.called` 带 `l3Args: true`。执行者的 `data.called` 带 `origin: executor`、`executorId` 与 `parentSessionId`。
- 数据沙箱按层分开（AC28，纵深防御）：执行者会话只由执行者层沙箱服务，个人实例会话只由个人层沙箱服务。

## 统计型连接器与数据湖连接器 `lake`（规格 027，ADR-0032）

### 总线的通用增强（所有连接器）

- **令牌 `level`**：连接器服务令牌增加 `level`（本次判定的允许级别，个人实例 ≤ L2）。mcp-kit 的 `CallerContext.level` 为必需，调用令牌缺失或非法即 HTTP 401。
- **结果元数据**：连接器以 `ToolFailure(文本, 错误码)` 返回的错误码随 `_meta.guling.errorCode`（`^[a-z][a-z0-9-]{0,47}$`）返回；`withResultMeta(结果, { sourceRole })` 报告所用的数据源角色 `_meta.guling.sourceRole`（L1–L3）。
- **`_meta.guling.revision`**（`^[A-Za-z0-9._-]{1,32}$`）：目录修订号。
- **审计**：`tool.called` 对连接器读另记 `level`、`revision`、`connectorError`（只记错误码，不记文本）、`sourceRole`，聚合工具另记 `aggregate: { cells, nullCells }` 或 `{ violation: true }`。

### 统计型连接器（`CONNECTORS[].statistical`，部署事实）

- **收录**：统计型连接器只收录读工具（`statistical-not-read`）；`lake` 的 URL 主机不得以其他名称登记（data-plane 拒绝启动）。L1 工具必须声明 `_meta.guling.aggregate`（`{ cells, count, grid, metrics?, totals?, minCell, base }`，`minCell` 10–1000、`base` 5–100 且 `minCell % base === 0`，维度 1–3 个），否则不收录（`statistical-without-aggregate`）；L0 工具只收录 `l0Tools` 中列出的（`lake` 为 `["icd_lookup"]`），其他不收录（`statistical-l0-not-allowed`）。
- **实例类别允许清单**：统计型连接器的工具只对个人实例、生产空间实例（非试跑、非评测）与执行者实例的会话可用；其他实例（创作、试跑池、评测、实例类别缺失或未知）不在 `tools/list` 中，调用返回"该实例不能访问数据湖"（原因 `statistical-nonprod`，审计 `tool.denied`）。评测标记查不到即按评测处理。
- **每日上限**（调用连接器之前计数，迁移 0036 `connector_usage`）：每成员每天 300 次、每租户每天 5000 次 → "今日数据湖查询已达上限"；成员当天过窄 10 次后其聚合工具 → "今日过窄查询次数过多，统计查询已暂停"；计数失败 → "服务暂不可用"。
- **结果复核**（裁剪之前）：结果对象只能含 `cells` 与 `totals` 路径上的键（顶层与每个中间层），度量至多 1 位小数；成功结果必须带 `sourceRole` 且 ≤ max(L1, `level`)，否则"服务暂不可用"（告警 `lake.source-role-invalid`）；聚合工具的格表必须恰为本次参数的完整格表（格数、维度取值、组合不重复、键名恰为维度 + 计数 + 度量、计数为 `null` 或 ≥ `minCell` 且为 `base` 倍数、计数为 `null` 时度量为 `null`、`totals` 同样），否则"聚合结果未满足最小格要求"（告警 `pep.aggregate-violation`）。

### `lake` 的工具（合成目录 `syn-1`）

| 总线工具名 | 类型 / 级别 | 参数 | 结果（字段级别） |
|---|---|---|---|
| `lake_icd_lookup` | 读 / L0 | `prefix`（编码前缀，必填） | `{ rows[≤20]: { code, title }, truncated }` |
| `lake_admission_stats` | 读 / L1，聚合 | `from`、`to`（`YYYY-MM`，必填，≤ 12 个月）、`ward?`（`C3` / `R2` / `E5`）、`dx_group?` | `{ cells: [{ ward, month, n }], total }`：完整格表，`n` 不足 10（含 0）为 `null`，其余按 5 取整；任一格被抑制时 `total` 为 `null` |
| `lake_los_stats` | 读 / L1，聚合 | `from`、`to`、`sex?` | `{ cells: [{ dxGroup, ageBand, n, avgLos }], total }`；`avgLos` 对截顶为 30 天的住院日计算，1 位小数 |
| `lake_encounter_list` | 读 / L3 | `ward`、`from`、`to`（必填）、`dx_group?` | `{ rows[≤8]: { patient, encounter, name, sex, ageBand, ward, admittedOn, losDays, dxCode }, truncated }`；`patient` / `encounter` 为 `lake:` 句柄（L2），`name` L3，其余 L2 |
| `lake_discharge_notes` | 读 / L3 | `patient`（患者句柄，必填） | `{ rows[≤3]: { encounter, dischargedOn, note }, truncated }`；`note` L3（≤ 300 字），`dischargedOn` L2 |

参数只有枚举、月份、编码前缀与句柄（无自由文本）；未声明的参数由总线拒绝（`lake-invalid`）。research 只能用字典与两个统计模板（行级模板按级别拒绝，带 `patient` 先按"该用途不能按个体标识查询"拒绝）。

| 错误码 | 文本 |
|---|---|
| `lake-unbound` | 本租户未接入数据湖 |
| `lake-source-disabled` | 数据湖数据源已停用 |
| `lake-unavailable` | 数据湖暂不可用 |
| `lake-scope` | 数据湖未配置本人负责范围 |
| `lake-narrow` | 查询范围过窄，结果不予返回 |
| `lake-too-large` | 结果过大，请缩小时间范围 |
| `lake-budget` | 数据湖查询过于频繁，请稍后再试 |
| `lake-paused` | 过窄查询次数过多，统计查询已暂停一小时 |
| `lake-not-found` | 未找到患者 |
| `lake-invalid` | 参数不正确 |

`lake-invalid` 用于起始月份晚于截止月份、月份格式不合法与未声明的参数。统计型连接器的错误文本由总线按错误码给出（上表），连接器自己的文本从不进入模型；未知或缺失的错误码为“工具暂不可用”。声明了标识或句柄参数的行级模板，错误文本照常隐藏为"工具返回错误（详情已隐藏）"，审计只记错误码。
