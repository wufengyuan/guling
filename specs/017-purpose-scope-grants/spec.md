---
status: approved (autonomous, 2026-11-14)
spec: 017-purpose-scope-grants
requirements: [REQ-TEN-004, REQ-TEN-005, REQ-TEN-006, REQ-TEN-007, REQ-DP-002, REQ-APR-001, REQ-AUD-001, NFR-SEC-001, NFR-SEC-003, NFR-PERF-002]
roadmap-step: 4.2
---

# 用途、数据级别、数据范围、跨空间临时授权与紧急访问

## 目标

- **REQ-TEN-005**：用途 × 数据级别 × 工具类别成为一张完整、版本化、逐格测试的策略表；research 只访问去标识的行级视图（L0–L1），不能按个体标识查询，不能写。
- **REQ-TEN-006**：
  - 数据范围（own / space）由 PDP 作为义务给出（3.1 已交付按空间配置传给连接器）；
  - 新增跨空间临时授权：申请 → 目标空间负责人审批 → 限时生效 → 到期自动失效 → 全程审计。
- **REQ-TEN-007**：紧急访问——声明理由后，在限定时间内把本会话**读操作**的数据范围由 own 提升为 space（时长上限可配），界面高亮，全程审计，自动生成由审计员处理的事后审查待办，未审查的在报表中标红。
- **REQ-APR-001**：授权申请与待审查的紧急访问进入工作台待办中心，经 SSE 通知（各自留在自己的表中，`approvals` 不变）。
- **REQ-DP-002**：PDP 按 ADR-0022 改为"进程内 PDP + 版本化的声明式策略数据"，暂不引入 OPA。
- **REQ-TEN-004**：空间配置中的默认用途在建会话时生效。

## 现状盘点（3.1–3.6 已交付 / 本步缺口）

| 验收要求 | 已交付（文件） | 缺口 |
|---|---|---|
| REQ-TEN-005 建会话必须选择用途 | `createSession` 的 `purpose` 必填且为枚举（`docs/04-api/openapi/internal.yaml`）；`SessionService.create` 校验（`packages/core/src/sessions.ts`）；`sessions.purpose` 列（迁移 0003） | 工作台新建会话固定默认 `clinical`（`apps/workbench/src/components/NewSessionDialog.tsx`），未用空间配置 `defaultPurpose`；普通成员读不到空间配置；会话列表与会话头部不显示用途 |
| REQ-TEN-005 用途写入令牌 | 会话凭据不透明（ADR-0010），每次调用由 `auth_tool_context`（迁移 0010）取出会话用途；连接器服务令牌声明 `purpose`（`ToolBusService.claimsOf`；`packages/mcp-kit/src/connector.ts` 校验） | 无（本规格补测试：用途不可修改、令牌中的用途与会话一致） |
| REQ-TEN-005 research 只访问去标识视图 | `allowedLevelFor`：research ≤ L1（`packages/core/src/tool-policy.ts`）；标识换句柄按 L2，research 下被裁剪；合成连接器在 research 下忽略按个体的查询（`apps/connectors/synthetic-clinical/src/tools.ts`） | 对应关系写在代码分支里，测试只覆盖部分组合；research 仍可在声明参数中传入句柄或原始标识（只靠连接器自觉忽略）；research 的写工具仍转审批 |
| REQ-TEN-006 own / space | 空间配置 `defaultScope`（`packages/core/src/console.ts`）随服务令牌交给连接器，连接器按责任关系过滤（规格 010、011） | 范围不经 PDP、不进审计；配置值未校验 |
| REQ-TEN-006 跨空间临时授权 | — | 全部缺失。空间成员关系只有永久的 `space_members`（迁移 0001）；`auth_tool_context` 与 `spaceRolesOf`（`packages/db/src/repos.ts`）只认它 |
| REQ-TEN-007 紧急访问 | — | 全部缺失 |
| REQ-APR-001 待办中心 | 会话内的提问与写操作待办（规格 004、010）；工作台每 30 秒拉取待办，随会话事件流更新（`apps/workbench/src/pages/Workbench.tsx`） | 没有独立于会话的待办与推送通道；规格 004 把临时授权与紧急访问审查列为 4.2 |
| REQ-DP-002 逐次判定 | PEP 流水线、四种判定、故障注入（规格 010，`packages/core/src/tool-bus.ts`） | 没有 PDP 端口与策略版本；"切换 OPA"（ADR-0022：暂不引入） |

## 用户故事

- 作为医生，我建会话时默认选中本空间常用的用途。在科研会话里，我拿到的是去标识的行级数据（L0–L1，如病区、统计值）：看不到标识与 L2 及以上的字段，不能按个体标识查询，也不能写回业务系统。剩余的准标识关联风险见 R19 (b)。
- 作为会诊医生，我申请临时进入另一个科室的空间；对方空间负责人批准后，我在限定时间内按他给的角色使用该空间，到期自动失效。
- 作为急诊医生，抢救时我声明理由，临时查看本空间全部患者（而不只是我负责的），但不能借此写入；界面一直提醒我处在紧急访问中，到点自动恢复，结束时界面建议我另开一个干净的会话。
- 作为空间负责人，我在待办中心收到授权申请并审批，随时可以收回授权；我能看到本空间的紧急访问记录（不含理由原文），但不审查它们。
- 作为审计员，我在待办中心收到待审查的紧急访问，审查整个会话；报表中未审查的标红、按成员分组，并提示"紧急访问上限是否由发起人本人刚刚调高"。每次授权、紧急访问、审查与工具调用都在审计链中，能看出调用依据的范围、策略版本与授权 / 紧急访问。

## 验收标准

### 用途与策略

- **AC1 默认用途与用途展示**（REQ-TEN-004/005）：
  - `GET /api/me` 的每个可进入空间带 `defaultPurpose`（取自空间配置）；
  - 工作台新建会话对话框默认选中当前空间的 `defaultPurpose`，用户可改选，`purpose` 仍必填；
  - 会话列表与会话头部显示用途；
  - 会话用途创建后不可修改（不存在修改接口，测试断言）；连接器服务令牌中的 `purpose` 与会话一致。
- **AC2 策略矩阵**（REQ-TEN-005、REQ-DP-002）：PDP 按版本化的策略数据 `ACCESS_POLICY`（`version: 1`）判定。

  **固定的工具声明形态**（测试夹具，字段级别不高于工具级别，因此并非每个级别都有全部形态）：

  | 形态 | 声明 | 适用的工具级别 |
  |---|---|---|
  | F0 无字段声明 | 无 `fieldLevels`、无 `identifiers` | L0–L3 |
  | F1 一个 L1 字段 | `fieldLevels: { total: L1 }` | L1–L3 |
  | F2 只有 L2 字段 | `fieldLevels: { detail: L2 }` | L2–L3 |
  | F3 只有标识 | `identifiers: { id: patient }`，无 `fieldLevels` | L2–L3 |

  **判定顺序**（逐条有测试）：
  1. 前置规则（AC4）；
  2. 级别：工具级别 ≤ 允许级别 → 可见；否则存在级别 ≤ 允许级别的声明字段，或声明了标识且句柄级别 L2 ≤ 允许级别 → 部分可见（裁剪）；否则 → 拒绝，原因 R-LEVEL；
  3. 写：用途写规则为 `deny` → 拒绝，原因 R-WRITE；否则 needs_approval，原因 R-APPROVAL；
  4. 读：可见 → allow，原因 R-ALLOW；部分可见 → redact，原因 R-REDACT。

  原因文本：R-ALLOW"允许"、R-REDACT"超出可见级别的字段已裁剪"、R-APPROVAL"写操作需要用户确认"、R-LEVEL"用途不允许访问该级别的数据"、R-WRITE"该用途不允许写操作"。

  **期望表**（已在白名单中的连接器工具；clinical 与 qc_audit 规则相同、各自逐格测试；共 3 用途 × 11 声明 × 读写 = 66 格）：

  | 用途（允许级别） | 工具级别 · 形态 | 读 | 写 |
  |---|---|---|---|
  | clinical / qc_audit（L2） | L0 · F0 | allow · R-ALLOW | needs_approval · R-APPROVAL |
  | clinical / qc_audit（L2） | L1 · F0、F1 | allow · R-ALLOW | needs_approval · R-APPROVAL |
  | clinical / qc_audit（L2） | L2 · F0、F1、F2、F3 | allow · R-ALLOW | needs_approval · R-APPROVAL |
  | clinical / qc_audit（L2） | L3 · F0 | deny · R-LEVEL | deny · R-LEVEL |
  | clinical / qc_audit（L2） | L3 · F1、F2、F3 | redact · R-REDACT | needs_approval · R-APPROVAL |
  | research（L1） | L0 · F0 | allow · R-ALLOW | deny · R-WRITE |
  | research（L1） | L1 · F0、F1 | allow · R-ALLOW | deny · R-WRITE |
  | research（L1） | L2 · F0、F2、F3 | deny · R-LEVEL | deny · R-LEVEL |
  | research（L1） | L2 · F1 | redact · R-REDACT | deny · R-WRITE |
  | research（L1） | L3 · F0、F2、F3 | deny · R-LEVEL | deny · R-LEVEL |
  | research（L1） | L3 · F1 | redact · R-REDACT | deny · R-WRITE |

  - 写操作的结果在执行时按会话允许级别裁剪（规格 010 AC4 不变）。
  - L3 不对内核开放：策略自检保证任何用途的允许级别都不高于 `kernelMaxLevel: L2`（L3 只对域内执行者开放，4.10）。
- **AC3 字段裁剪表**（经 `redact()` 测试）：夹具为 L3 工具，`fieldLevels: { a: L0, b: L1, c: L2, d: L3 }`、`identifiers: { e: patient }`。

  | 用途 | a（L0） | b（L1） | c（L2） | d（L3） | e（标识） |
  |---|---|---|---|---|---|
  | clinical / qc_audit | 原值 | 原值 | 原值 | `[已裁剪：L3]` | 句柄 `h_…` |
  | research | 原值 | 原值 | `[已裁剪：L2]` | `[已裁剪：L3]` | `[已裁剪：L2]` |

- **AC4 矩阵之前的规则**（按顺序，逐条有测试）：
  1. 平台内置工具（`ask_user`）对所有用途 allow；
  2. 执行者会话调用连接器工具 deny；
  3. 平台禁止清单 deny；
  4. 不在**有效角色**（空间成员角色 ∪ 有效临时授权角色）的白名单中 deny；
  5. 会话用途不在策略中，或空间 `defaultScope` 不是 `own` / `space` → deny，原因"服务暂不可用"；
  6. **个体标识参数**：用途的 `handleArgs` 为 `deny`（research）时，调用在工具声明的任一 `handleParams` 键上带有**任何非空值**（句柄、原始病历号、证件号、手机号、床位……一律）→ deny，原因"该用途不能按个体标识查询"，连接器不被调用。
  - 连接器必须在 `handleParams` 中声明每一个能定位到个人的参数（规格 012 的声明义务扩大，mcp-kit README 写明）。mcp-kit 启动校验（启发式，不能替代声明义务）：参数名规范化（小写，去掉分隔符）后包含标识参数词表 `IDENTIFYING_PARAM_WORDS` 中任一词（子串匹配），却未声明在 `handleParams` 中，即拒绝启动。词表为 `patient`、`mrn`、`name`、`姓名`、`bed`、`床`、`visit`、`encounter`、`admission`、`就诊`、`card`、`idcard`、`identity`、`phone`、`mobile`、`身份证`、`手机`、`病历`、`住院号`；设计与 mcp-kit 使用同一份词表。
  - `tools/list` 仍只列出该会话 PDP 不会直接拒绝的工具（不带参数判定，第 6 条不适用；因此 research 会话看不到写工具），每次调用照常判定。
- **AC5 数据范围义务**（REQ-TEN-006、REQ-TEN-007）：PDP 输出 `scope`，连接器服务令牌中的 `scope` 一律取自它。

  | 条件 | scope |
  |---|---|
  | 写工具（needs_approval，含执行时复核） | 空间 `defaultScope`，紧急访问期间同样如此 |
  | 读工具，默认 | 空间 `defaultScope` |
  | 读工具，且以下全部成立：本会话有有效紧急访问；用途允许紧急访问（策略中只有 clinical）；成员是该空间正式成员且在该空间没有有效授权；非执行者会话；紧急访问已持续时间（数据库时间）小于 `min(申请时长, 当前 breakGlassMaxMinutes)` | `space` |

  - 内置工具不涉及范围。
  - `tool.called` 与 `tool.write-started` / `tool.write-executed` / `tool.write-failed` 审计载荷一律带 `scope`、`policy`（策略版本号），成员关系来自授权时带 `grantId`。
  - `breakGlassId`（审计）与 `pep.decision.breakGlass: true`（时间线）**只在范围确实被提升时**记录，因此写操作从不带它们。
- **AC6 策略与配置失败即拒绝**（NFR-SEC-003、ADR-0022）：
  - `ACCESS_POLICY` 在模块加载时自检：缺用途、多余用途、未知级别、允许级别高于 `kernelMaxLevel`、`kernelMaxLevel` 高于 L2、未知写规则或参数规则即抛错，data-plane 拒绝启动。自检通过的策略被深冻结并登记；PDP 拒绝对未登记的策略求值。原始 `decide` 不导出，只导出 `rulePdp` 与 `createPdp(policy)`（后者要求已登记）。
  - PEP 校验 PDP 输出：`decision` 不在四种之内、`scope` 不是 `own` / `space`、`allowedLevel` 不在 L0–L3 或高于 `kernelMaxLevel` → 拒绝并审计（"服务暂不可用"），记 alert 日志。
  - PDP 抛错 → 拒绝并审计（故障注入）。
  - 空间配置 `defaultScope` 未知 → 拒绝（AC4 第 5 条）。`breakGlassMaxMinutes` 不是 0–240 的整数 → 按 0 处理（不提升范围、不允许发起）。
  - data-plane 组合根不注入 `pdp`（测试断言），生产只用 `rulePdp`。
  - 不新增 OPA 相关依赖与容器。
  - `access-policy.ts` 与其期望表的修改须经安全审查（设计与 arc42 8.3 写明；仓库无 CODEOWNERS，不新增）。

### 跨空间临时授权（REQ-TEN-006 验收标准 2）

- **AC7 申请**：`POST /api/space-grants`（`{ spaceId, reason, durationMinutes }`）。
  - 目标空间须为本租户的活动空间，且空间配置 `grantRequestsAllowed` 为 `true`（缺省 `false`）；否则 404（不泄露空间是否存在）。
  - 申请人是本租户状态正常的成员，且不是该空间成员（409 `already-member`）。
  - 该空间至少有一名状态正常、不是申请人的负责人（409 `grant-no-owner`）。
  - 同一成员对同一空间至多一条 `pending` 或 `approved` 的授权（409 `grant-exists`）。
  - `durationMinutes` 为 15–4320（72 小时）；理由规则见 AC19。
  - 申请与审计 `space-grant.requested` 同一事务，审计失败 503 且不留申请。
  - 申请自提交起 24 小时（数据库时间）未处理即过期（`space-grant.request-expired`）。
  - 可申请的空间：`GET /api/space-grants/spaces`，只返回 `grantRequestsAllowed` 为真、有负责人、申请人不是成员的活动空间（id、名称）。
- **AC8 审批**：`POST /api/space-grants/{grantId}/decision`（`{ action: approve | reject, roles? }`）。
  - 只有目标空间的负责人可以处理；处理人不能是申请人（应用层、条件更新语句与数据库约束三重保证）。其他任何人（含租户管理员）一律 404。
  - 只有 `pending` 且未过期的可处理，并发处理只成功一次（409）。
  - **可授予的角色** = 目标空间当前 `toolAllowlist` 的角色键，减去内置特权角色（`space_owner`、`developer`），即允许规则而非排除规则。批准须给出 1–8 个，否则 400。数据库约束同样以允许规则限定：角色格式 `^[a-z][a-z0-9_-]{1,31}$`、1–8 个、不是内置特权角色。
  - 批准时申请人已成为该空间成员 → 409。
  - 生效时间为批准时刻的数据库时间，到期时间 = 生效时间 + `durationMinutes`（数据库约束保证等式）；审批人不能延长或缩短。
  - 处理与审计 `space-grant.approved` / `space-grant.rejected` 同一事务，审计失败 503 且不生效。
  - 列表：
    - `GET /api/space-grants?view=mine`：本人的申请与授权；
    - `view=managed`：本人负责的空间收到的申请与授权；
    - 租户管理员用 `managed` 看到全部空间的授权元数据（不含理由），可收回。
- **AC9 授权的效果**（NFR-SEC-001）：有效授权（`approved`，数据库时间满足 `starts_at <= now() < expires_at`）期间，被授权人：
  - 在 `GET /api/me` 中看到该空间（带授权到期时间），可切换到该空间、建会话、查看本人在该空间的会话、待办与事件流；
  - 工具调用以"空间成员角色 ∪ 授权角色"查该空间白名单，数据范围为该空间 `defaultScope`；
  - 不能发起紧急访问，不获得任何空间管理权限。
  - 授权与成员关系在 `auth_tool_context` 同一次查询中合并，PEP 仍为一次数据库往返。
  - 同租户隔离：空间 B 的授权不影响该成员在空间 A 的凭据；成员 X 的授权不影响成员 Y。
- **AC10 失效、收回与取代**：
  - **到期即失效**：到期后的下一次请求（工具调用、建会话、事件流心跳、读会话）即被拒绝，不依赖清扫。
  - **清扫**（每 60 秒）：
    - 到期授权：置 `ended`（`expired`），吊销被授权人在该空间、尚未吊销的会话内核凭据，写 `space-grant.expired`，再只关闭本事务中被吊销凭据的那些会话（原因 `grant-ended`）；
    - 超时未处理的申请：置 `ended`（`request-expired`），写 `space-grant.request-expired`。
  - **申请人撤回 / 放弃**：`POST /api/space-grants/{grantId}/revoke`。`pending` → `ended`（`withdrawn`）；`approved` → `ended`（`relinquished`），同时吊销凭据并关闭对应会话。
  - **负责人或租户管理员收回**：同一接口，`approved` → `ended`（`revoked`），同时吊销凭据并关闭对应会话。目标空间负责人与租户管理员之外的人 404。
  - **取代**：被授权人经 `putSpaceMember` 成为正式成员时，同一事务把有效授权或待处理申请置 `ended`（`superseded`），写 `space-grant.superseded`；不吊销凭据（访问改由成员关系承载）。
  - **审计规则**（ADR-0022 对 ADR-0016 的修订）：
    - 到期、清扫、申请人撤回 / 放弃一定生效，审计写在保存点内，失败只告警 `audit.write-failed`，接口仍返回 204；
    - 负责人或管理员收回与取代按一般规则，审计失败整体回滚、503，由请求方重试（暴露以 ≤ 72 小时的数据库时间到期为上限）。
  - 授权期间创建的写操作待办，执行时授权已失效 → 执行前校验不通过，不执行（规格 010 AC4 已有路径）。

### 紧急访问（REQ-TEN-007）

- **AC11 配置**：空间配置新增 `breakGlassMaxMinutes`（整数 0–240，缺省 0 = 本空间不允许紧急访问），随空间配置版本化（REQ-TEN-004）。
  - 设为大于 0 时，租户内须至少有一名状态正常的审计员，否则 409 `no-auditor`（无人能审查就不能开启）。
  - 该值最近一次由谁、何时修改，从空间配置版本的审计记录推导（客户端不能写入或伪造）。
  - 调低即时生效：进行中的紧急访问在范围判定中按新上限截断；调为 0 时下一次调用即不再提升，清扫将其结束（`disabled`）。
- **AC12 发起**：`POST /api/sessions/{sessionId}/break-glass`（`{ reason, minutes }`）。前置条件（不满足即 403 / 404 / 409 / 429）：
  - 本人会话（他人 404），会话为 `active`，且不是执行者会话；
  - 用途为策略允许紧急访问的用途（clinical）；
  - 成员是该空间正式成员，且在该空间没有有效授权；
  - 发起人不持有租户 `auditor` 角色（409 `break-glass-auditor`；职责分离：审计员只审查、不发起，数据库触发器兜底）；
  - 空间 `breakGlassMaxMinutes > 0`，且 `1 ≤ minutes ≤ breakGlassMaxMinutes`；租户内仍有状态正常的审计员（409 `no-auditor`）；
  - 空间 `defaultScope` 为 `own`（已是 `space` 时 409 `break-glass-not-needed`）；
  - 本会话没有进行中的紧急访问：已到期但尚未清扫的记录在同一事务中先结束（`expired`），不会因清扫延迟而 409；
  - **频率**：同一成员在同一空间 24 小时（数据库时间）内至多发起 3 次。超过即 429 `break-glass-rate-limited`，并写告警审计 `break-glass.limit-hit`（独立事务；该审计失败时仍拒绝并记 alert 日志），报表中可见。
  - 理由规则见 AC19。
  - 发起、会话事件 `break-glass.started` 与审计 `break-glass.started`（`target` 为会话 id）同一事务，审计失败 503 且不生效。
  - 只能由用户经工作台发起：工具总线不提供任何能发起紧急访问或授权的工具，模型无法触发。
- **AC13 提升什么、不提升什么**：
  - **只提升**本会话**读工具**的数据范围：own → space（AC5），即连接器按"本空间全部对象"过滤行。
  - **永不提升**：
    - 写操作的范围（转审批与执行时都按 `defaultScope`），写仍一律 needs_approval；
    - 数据级别（允许级别与矩阵不变，L3 仍不对内核开放）；
    - 出域（模型路由、租户出域开关与 EgressGuard 不变）；
    - 工具白名单与平台禁止清单；
    - 其他空间、同成员的其他会话、执行者会话（紧急访问只对 `parent_session_id is null` 的本会话生效）；
    - 空间管理权限。
- **AC14 结束**：
  - 到期即失效（数据库时间），不依赖清扫；
  - 用户可随时结束：`DELETE /api/sessions/{sessionId}/break-glass`，幂等 204；
  - 会话关闭时同一事务结束；
  - 清扫把到期或空间已关闭紧急访问的记录置为结束，写 `break-glass.ended`（`reason`：`user` / `expired` / `session-closed` / `disabled` / `cap-lowered`），并发会话事件 `break-glass.ended`；
  - 以上全部一定生效（ADR-0016 例外），审计失败只告警。
- **AC15 界面高亮与会话标记**：
  - 会话头部在紧急访问期间显示红色横幅"紧急访问中 · 剩余 mm:ss · 结束紧急访问"；
  - 会话列表中该会话带红色标记；
  - 时间线显示"开始 / 结束紧急访问"，范围被提升的工具调用判定带红色"紧急访问"标签；
  - `Session` 增加 `breakGlass: { id, expiresAt } | null` 与 `breakGlassUsed: boolean`。曾经使用过紧急访问的会话持续显示"本会话曾使用紧急访问"——紧急访问期间取得的数据仍留在模型上下文中（剩余风险 R23）。
  - 结束紧急访问时（含到期），界面提示并提供"新建会话"（不带入当前会话内容）。
- **AC16 事后审查与报表**：
  - 每次紧急访问结束后自动成为一条待审查记录（`review_status = pending`），只由**审计员**处理，发起人本人不能审查（403；条件更新与数据库约束兜底）；审查 SQL 复核审查人是本租户状态正常的审计员。
  - 审查的对象是**整个会话**：审查界面列出该会话从首次紧急访问开始直至会话结束的全部工具调用审计。
  - 只有已结束的紧急访问可审查（进行中 409），只能审查一次（409）。
  - 审查：`POST /api/break-glass/{id}/review`（`{ outcome: appropriate | inappropriate, note? }`），与审计 `break-glass.reviewed` 同一事务，审计失败 503。
  - 报表：`GET /api/break-glass?review=pending|all&spaceId=`。
    - 审计员看全租户（含理由与审查说明）；
    - 空间负责人只看本人负责的空间，且只见元数据（不含理由与说明），不能审查；
    - 其他人 403。
  - 控制台"紧急访问"页：
    - 按成员分组，显示 24 小时内次数与 `break-glass.limit-hit`；
    - **已结束且未审查的行标红**，进行中的标橙；
    - 发起前 24 小时内由发起人本人修改过 `breakGlassMaxMinutes` 的行加"上限由本人调整"标记。

### 待办中心（REQ-APR-001）

- **AC17 待办与推送**：
  - 工作台待办中心除会话待办外，列出：
    - 本人负责的空间收到的待处理授权申请（空间负责人）；
    - 待审查的紧急访问（审计员）。
  - 数据仍在 `space_grants` 与 `break_glass` 中，`approvals` 表与接口不变。
  - 新增成员级事件流 `GET /api/me/todo-events`（SSE），只推送信号 `todo.changed`（`{ kind: space-grant | break-glass-review }`，不含名称、理由与标识），工作台据此重新拉取。
  - 推送对象：
    - 申请提交、处理、结束时，推给目标空间的负责人与申请人；
    - 紧急访问结束（进入待审查）与审查完成时，推给本租户全部审计员。
  - 每 15 秒心跳并复核登录状态，失效即断开；推送失败不影响业务（列表接口才是事实来源，30 秒拉取保留为兜底）。

### 审计、隐私与性能

- **AC18 审计事件**（REQ-AUD-001）：

  | 事件 | actor / target | 审计失败时 |
  |---|---|---|
  | `space-grant.requested` | 申请人 / 授权 id | 拒绝（503） |
  | `space-grant.approved`、`space-grant.rejected` | 负责人 / 授权 id | 拒绝（503） |
  | `space-grant.revoked` | 负责人或管理员 / 授权 id | 拒绝（503） |
  | `space-grant.superseded` | 管理员或负责人 / 授权 id | 随 `putSpaceMember` 回滚（503） |
  | `space-grant.withdrawn`（载荷含 `endReason`：`withdrawn` / `relinquished`） | 申请人 / 授权 id | 生效，告警 |
  | `space-grant.expired`、`space-grant.request-expired` | `system` / 授权 id | 生效，告警 |
  | `break-glass.started` | 发起人 / **会话 id** | 拒绝（503） |
  | `break-glass.limit-hit` | 发起人 / 会话 id | 仍拒绝发起，alert 日志 |
  | `break-glass.ended` | 本人或 `system` / 会话 id | 生效，告警 |
  | `break-glass.reviewed` | 审计员 / 紧急访问 id | 拒绝（503） |

  载荷只含标识、时长、角色、原因码与结果，**不含理由与审查说明原文**。
- **AC19 自由文本**（理由与审查说明，L3）：
  - 长度：理由 10–500 字，说明 ≤ 500 字；
  - 命中身份证号、手机号、病历号规则（`sensitiveFindings`）即 400 `reason-has-identifier`，响应与日志**不回显**命中的文本或原文；
  - 授权理由只返回给申请人与目标空间负责人（租户管理员只见元数据）；紧急访问理由与审查说明只返回给发起人与审计员；
  - 不进入审计链、日志、内核与模型；
  - 泄漏测试覆盖成功响应、错误响应与校验失败日志。
- **AC20 性能**（NFR-PERF-002）：
  - `pnpm bench:pep` 默认、句柄与新增 `BENCH_SCENARIO=break-glass`（会话处于紧急访问、成员在另一空间有有效授权）三个场景，P95 ≥ 20 ms 时以非零退出（判据不变）；
  - 与主机负载无关的判据：同一次运行中 `break-glass` 场景与默认场景的 P95 相差 ≤ 3 ms，否则非零退出；
  - 结果记入进展日志，4.6 在无干扰环境复测。

## 边界情况

- 授权到期与正在进行的工具调用同时发生：以该次 `auth_tool_context` 查询时的数据库时间为准。
- 空间负责人在授权期间被移除：已批准的授权不受影响（批准时有权）；其他负责人或租户管理员可收回。
- 目标空间被停用：成员关系与授权一并不可用（现有空间状态闸门）；授权照常到期。
- 被授权人被停用：现有吊销路径生效；授权照常到期。
- 收回或到期后被授权人立即再申请：允许（旧授权已 `ended`）。
- 紧急访问期间空间 `defaultScope` 被改为 `space`：范围本就是 `space`，紧急访问照常计时与审查。
- 紧急访问期间转审批的写操作：转审批与执行都按 `defaultScope`。
- 同一成员在多个会话中各自发起紧急访问：各自计时、各自审查，合计计入频率限制。
- 审计员不能发起紧急访问（AC12），因此每条紧急访问都至少有一名可审查的审计员（开启时要求有审计员，AC11）；审计员在发起后被停用或调走时记录保持标红，直到有新的审计员。
- 紧急访问理由或审查说明中含句柄（`h_…`）：允许（句柄是假名，便于审查定位）。
- 清扫失败：访问已按数据库时间失效，只影响状态显示与会话关闭，告警后下一轮重试。
- 部署本版本时仍待处理的 research 写操作待办：同意后执行前复核改判 deny，按"执行前校验未通过"投递，不执行。

## 不做

- OPA（ADR-0022：暂不引入，列出了重新评估的触发条件）；策略的在线编辑与按租户自定义。
- 用途白名单（某空间只允许部分用途）；会话中途变更用途。
- 跨空间的紧急访问（无审批进入其他空间）；临时授权下发起紧急访问；紧急访问提升写操作的范围。
- 授权携带独立的数据范围或用途限制；审批人修改申请时长；授权续期（到期后重新申请）。
- 发起紧急访问时二次认证；IM / 移动端推送（7.4、7.5）。
- 紧急访问时查看句柄对应的真实值（随 4.11 句柄解析显示另定）。
- 连接器协议变化：服务令牌仍只声明 `scope: own | space`，不声明授权或紧急访问。
- 理由与审查说明的列级加密（随 4.3，R12 扩展）。
- server 多副本之间的待办推送扇出（单副本进程内推送；多副本随 4.6 另定，30 秒拉取兜底）。

- 注记（2026-11-16，[规格 036](../036-agent-factory-presets/spec.md) 实施，步骤 6.2）：会话事件与审计的原因增加工具总线产生的 `preset`（PDP 输出校验不变）；成员失去 developer / space_owner 时关闭其试跑会话；试跑会话不能发起紧急访问（409 `break-glass-not-allowed`）。

- 注记（2026-11-22，[规格 048](../048-platform-admin-authz/spec.md)，步骤 9.7b）：`space-grant.revoke-any` 与访问授权管理视图（`view=managed` 的"全部"）只给租户管理员角色与空间负责人（所负责的空间）；平台管理员身份不授予（管理视图对只有平台身份的成员为空列表，撤销 404（规格 017 AC10：无权撤销者一律 404，不暴露存在性））。

## 注记（2026-11-22，规格 023，步骤 4.11）

- 访问策略升为版本 2：每个用途规则增加 `reveal`（clinical `identifiers`，qc_audit 与 research `none`），66 格判定不变（规格 023 AC1）。
- `getBreakGlassAudit` 包含该会话的 `handle.revealed` 事件（规格 023 AC5）。
- "不做"中"紧急访问时查看真实值"改由规格 023 AC5 交付：紧急访问期间以 `space` 范围披露的句柄只在紧急访问仍有效时可显示，显示审计带 `breakGlassId`。
