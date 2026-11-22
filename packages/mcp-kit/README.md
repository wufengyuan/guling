# @guling/mcp-kit：连接器开发套件

把一个业务系统接到古灵工具总线（规格 010，ADR-0018）。连接器是一个无状态的 MCP Streamable HTTP 服务，总线对每次调用签发 60 秒的服务令牌；套件替你完成令牌校验，你的处理函数只拿到校验过的调用者上下文。

## 从零写一个只读连接器

完整可运行的示例：[`examples/hello-connector.ts`](examples/hello-connector.ts)（`test/example.test.ts` 经总线调用它，保证示例可用）。

1. **起名**：连接器名 `^[a-z][a-z0-9-]{1,30}$`（不含下划线；不能以 `guling` 开头，不能是 `ask`）。模型看到的工具名是 `<连接器>_<工具>`。
2. **声明工具**：
   - `kind`：`read` 或 `write`（写操作一律经用户审批后才会被调用，调用时上下文带 `approvalId`）；
   - `level`：该工具可能返回的最高数据级别（L0 公开 / L1 内部 / L2 敏感已脱敏 / L3 直接标识）；
   - `fieldLevels`：按路径声明字段级别（`beds[].name`；路径指向对象时覆盖整棵子树），每个都不能高于 `level`。总线按会话用途裁剪超出级别的字段；没有被路径覆盖的字段按 `level` 处理。
   - 工具名 `^[a-z][a-z0-9_]{0,47}$`，且不能是平台保留词（`bash`、`exec`、`run_code`、`read`、`write`、`edit`、`fetch`、`web_fetch`、`subagent`、`task`、`workflow`、`skill`、`schedule` 等，见 `PLATFORM_FORBIDDEN_TOOLS`）。
3. **处理函数**：`handler(args, context)`。`context` 含 `tenantId`、`spaceId`、`memberId`、`sessionId`、`purpose`、`scope`（`own` 只返回该成员负责的对象，`space` 返回本空间）。**按 `scope` 过滤行是连接器的责任**——只有业务系统知道责任关系。`scope` 每次调用都可能不同（步骤 4.2 起紧急访问期间读工具为 `space`，规格 017）：**不得按成员缓存范围**，只认本次令牌里的值。返回对象（结构化结果，可被总线裁剪）或字符串。抛出异常时模型只看到"工具执行失败"。
4. **启动**：`createConnector({ name, verifier, tools }).listen(port, host)`；`verifier` 用总线的公钥按部署的密码套件构造：`serviceTokenSignerFromPem(suiteFromEnv(process.env), kid, undefined, publicPem)`（`@guling/crypto`；`intl` 为 EdDSA，`sm` 为 `SM2SM3`，国密模式随步骤 4.3c 第二部分启用，此前 `GULING_CRYPTO=sm` 拒绝启动）。
5. **注册**：在 data-plane 的 `CONNECTORS` 环境变量中加入 `{ "name": "ward", "url": "http://<地址>:<端口>/mcp" }`；总线每 60 秒刷新清单。
6. **开放**：空间负责人在空间配置的"按角色的工具白名单"中写入总线工具名（如 `doctor: ward_bed_list`）。没有写入的工具对该空间不可见、不可调用。

## 标识与句柄（规格 012）

- `identifiers`：结果中哪些字段是真实标识（`{ 'patients[].mrn': 'patient' }`，路径 → 实体类型）。总线在返回内核前把它们换成句柄 `h_…`（按 L2 处理）。声明了标识的工具级别须 ≥ L2，且必须返回结构化结果（非结构化结果会被拒绝，错误文本一律隐藏）。
- `handleParams`：哪些**顶层参数**接受句柄（`{ patient: 'patient' }`，参数名须在 `inputSchema` 中）。总线只在这些参数上把句柄解析回原值，命名空间须是本连接器的同一实体类型；其他位置的句柄原样传给你。
- **个体标识参数的声明义务（规格 017）**：`handleParams` 必须列出**每一个**能定位到个人的参数——接受句柄的、接受原始病历号 / 证件号 / 手机号 / 姓名的、接受床位或就诊号的都算。research 会话在这些参数上带**任何非空值**都会被总线拒绝（连接器不会被调用）；没有声明的参数总线无从拦截。
- **启动校验（启发式，不能替代声明义务）**：参数名规范化（小写，去掉 `_`、`-`、`.` 与空白）后包含词表 `IDENTIFYING_PARAM_WORDS`（`patient`、`mrn`、`name`、`姓名`、`bed`、`床`、`visit`、`encounter`、`admission`、`就诊`、`card`、`idcard`、`identity`、`phone`、`mobile`、`身份证`、`手机`、`病历`、`住院号`）中任一词、却未在 `handleParams` 中声明的，`createConnector` 拒绝启动；数据平面收录工具目录时按同一词表再查一次，命中即不收录（`catalog.tool-skipped`）。**只检查顶层参数名**：嵌套对象里的字段不被检查，标识不要放进嵌套参数。误报（如 `wardName` 含 `name`）请声明或改名；非 ASCII 或带分隔符的参数名不能作为 `handleParams`，只能改名。
- **连接器契约**：不要在非标识字段、对象键名或错误文本中回显参数，也不要用标识作对象键。总线发现结果中出现本次解析出的原值时，会拒绝整个结果并告警（`handle.echo`），视为连接器违约。
- 不存在与无权访问返回同一文本（见下节）。

## 元数据（规格 014）

工具的标题、描述与参数结构会原样进入模型：不得含指令性文本（如"忽略之前的指令""请调用某工具"），描述 ≤ 1000 字、参数结构序列化后 ≤ 8 KiB；否则总线不收录该工具。返回结果同样经输入防护：命中注入规则的字符串会被整体替换。

## 声明的失败：`ToolFailure`

处理函数抛 `new ToolFailure('未找到患者')` 时，连接器返回错误结果和这段文本（截断 200 字）；其他异常一律只显示"工具执行失败"。

- 文本只能是**固定提示**：不得包含参数、上游系统的错误信息或任何个人信息。
- 总线按工具级别决定是否展示：工具级别 ≤ 会话允许级别时原样展示，否则替换为"工具返回错误（详情超出可见级别，未展示）"（规格 011）。
- 不要用 `ToolFailure` 区分"不存在"与"无权访问"：两者应返回同一文本，避免泄露存在性。

更完整的例子见 [`apps/connectors/synthetic-clinical`](../../apps/connectors/synthetic-clinical)（6 个工具、数据范围、写操作草稿）。

## 编写插件（规格 038）

插件是空间内由开发者编写的连接器：名称 `p-<slug>`，以源码包形式上传，由平台在 gVisor 沙箱中运行（无网络、无文件系统、uid 65534、每次调用一个新沙箱）。与运维部署的连接器相比：

- **只从插件入口导入**：`import { defineConnector, ToolFailure } from '@guling/mcp-kit/plugin'`（只依赖 `zod`，不含 HTTP 服务）。除此之外只能导入 `zod`（含子路径）、本插件 `src/` 下的 `.ts` 文件，以及内置模块允许清单 `buffer`、`crypto`、`util`、`util/types`、`url`、`events`、`string_decoder`、`timers`、`timers/promises`、`path`、`path/posix`、`assert`、`assert/strict`（可带 `node:` 前缀）。`pnpm plugin:pack` 与平台检查对其他导入给出问题项，沙箱钩子在运行时再拒绝一次。
- **入口**：`src/main.ts` 默认导出 `defineConnector({ name, tools })` 的结果，`name` 与插件名一致。`defineConnector` 只是纯定义；运维连接器也可以用它，再交给 `createConnector({ ...定义, verifier })`。
- **工具**：只读（`kind: 'read'`）、级别 ≤ L2、不得声明 `identifiers` / `handleParams`（因此看起来像标识的参数名无法通过检查）、每个插件 ≤ 16 个；其余与上文的收录检查相同。处理函数的第二个参数只有 `purpose` 与 `scope`。
- **源码包**：只有 `src/**/*.ts`（路径只含小写字母、数字、`_`、`-`），1–64 个文件，总计 ≤ 1 MiB、单个 ≤ 256 KiB；每行 ≤ 1000 个字符；不含双向控制字符与零宽字符。动态 `import(`、`eval(`、`Function(`、`process.`、`globalThis`、长 base64 与 ≥ 2 KiB 的字符串或数组字面量列为提示项，由审核人查看。
- **参数与结果**：参数序列化后 ≤ 16 KiB 且不得含句柄形态的值；结果命中标识规则（证件号、手机号、病历号等）即整体拦截。只用合成数据。

命令：

```
pnpm plugin:new <slug>                                    # 生成 plugins/p-<slug>/（工作区成员，git 忽略），随后 pnpm install
pnpm plugin:try plugins/p-<slug> <工具> '<JSON 参数>' [--purpose clinical|qc_audit|research] [--scope own|space]
pnpm plugin:pack plugins/p-<slug>                         # 检查 + 该目录的 vitest run → p-<slug>-<杂凑前 8 位>.gplugin.json
```

`plugin:try` 在本机子进程中以与沙箱相同的标准输入输出协议调用一次（本机不启用 gVisor 与钩子），依次执行源码包规则、收录检查与插件规则、参数检查、结果检查，再按用途裁剪并经输入防护后展示模型能看到的内容。程序接口在 `@guling/mcp-kit/dev`（`tryTool`、`checkPlugin`、`packPlugin`）。

模板见 [`template/`](template/)，示例插件见 [`examples/plugin-bmi/`](examples/plugin-bmi/)（`p-bmi`，按合成参考表计算 BMI 分级，L0）。

## 测试

```ts
import { startTestConnector, callToken, rpc } from '@guling/mcp-kit/testing';
const c = await startTestConnector('ward', wardTools);
const r = await rpc(c.url, callToken(c.signer, 'ward', 'bed_list', context), 'tools/call', { name: 'bed_list', arguments: { ward: '3 病区' } });
```

只用合成数据。

## 允许级别、错误码与统计型连接器（规格 027）

- **`context.level`**：本次判定的允许级别（L0–L3；个人实例 ≤ L2），来自服务令牌、签名覆盖。调用令牌缺失或非法即 HTTP 401。按 `level` 选择业务系统一侧的只读身份（如数据湖的分级角色），只取可见的列。
- **`ToolFailure(text, code?)`**：可选的固定错误码（`^[a-z][a-z0-9-]{0,47}$`）随 `_meta.guling.errorCode` 返回，总线写入审计 `connectorError`（不记文本）；不合规的码被丢弃。统计型连接器以 `<连接器>-narrow` 报告"查询范围过窄"时，总线为该成员计一次过窄。
- **`withResultMeta(value, { sourceRole })`**：报告本次取数所用的角色（L1–L3）。统计型连接器的成功结果必须带它，且总线核对它 ≤ max(L1, `level`)。
- **`revision`**：工具声明的目录修订号（`^[A-Za-z0-9._-]{1,32}$`），审计 `tool.called` 记录。
- **`aggregate`**：统计型连接器（部署声明 `CONNECTORS[].statistical: true`）的 L1 工具必须声明格表（`{ cells, count, grid, metrics?, totals?, minCell, base }`，`grid` 的 `collapsedBy` / `months` 引用输入参数，`minCell % base === 0`）；总线在裁剪前逐格复核（完整格表、键名、最小格与取整），不合规即拒绝整个结果。见 `docs/04-api/mcp/guling-tools.md`"统计型连接器"。
