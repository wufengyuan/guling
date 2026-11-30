---
status: approved (autonomous, 2026-11-25；原型期，用户已选定"DSH 原生兼容"方案)
spec: 051-dsh-plugin-apps
requirements: [REQ-CH-008, REQ-PLG-001, REQ-PLG-007, REQ-KER-010, NFR-SEC-008]
roadmap-step: 原型期（插件应用）
---

# DSH 插件应用：插件界面（右侧"开始"磁贴与面板）与 Host 后端原样运行

## 目标与现状

为 DSH 写的插件（含成员从 DSH 带来的、以及在古灵创作中写的）要像在 DSH 中一样运行：右侧"开始"页出现插件的磁贴，点开在右侧面板渲染插件自己的界面，界面经插件 Host 部分注册的 HTTP 路由调用插件后端（例如 Host 拉起的 Python 进程，"后端就绪 · Python 3.x"）。

现状（2026-11-25 盘点）：**不能运行**。工作台的插件标签只有占位（`zh.shell.pluginAppHint`），市场把 `dsh.client` 标为"界面部分暂不支持"；个人 / 创作实例以 ACP 运行 DSH，组合中没有 `@deepseek-ai/dsh-host-webserver`，插件 `ctx.inject(['webServer'], …)` 永不激活；沙箱根没有 Python。

实测 DSH 插件的三种客户端 ↔ Host 形态（`.tmp/dsh-plugins-ext/` 下三个公开插件，只读查看）：

| 形态 | 例 | 本规格 |
|---|---|---|
| Host `ctx.webServer.register({kind, path, handler})` + 浏览器 `fetch(path)` | `dsh-breeze-tts` | 支持（主路径） |
| 只有客户端（`require('react')`，槽位 `main` / `sidebar.panellist` / `sidebar.right.pane.tab`） | `chronic-care-workbench` | 支持 |
| Typert `@Remote` 服务 + `ctx.remote.$mount` | `dsh-flp-studio` | 不支持（需 `/api` 网关与 typert 全套，P1 待办） |

## 机制

```
浏览器：工作台（古灵源） ──postMessage（窄接口）── 沙箱 iframe /plugin-frame/（不透明源，只 allow-scripts）
   │                                                 └ 垫片：__ModuleLoader__、React 18.3.1、slots、sidebarRightTabs、
   │                                                   sidebarRight、locale、effect；fetch 改走 postMessage
   ▼ JSON（同源 Cookie，不进 iframe）
server：POST /api/sessions/{s}/plugin-apps/{app}/fetch  ── 会话本人 + 实例 + 插件绑定、限速、包络（JSON，不回原样 HTML）
   ▼ 宿主密钥
runtime-host：POST /instances/{id}/app-http  ── 取一条空闲隧道连接写入 HTTP/1.1 请求、读响应（上限、超时）
   ▲ up/app.sock（宿主创建；沙箱主动拨出）
沙箱：forwarder 维持 ≤4 条空闲连接，首字节到达即接到 127.0.0.1:18090（DSH 的 dsh-host-webserver）
```

- **客户端模块来源**：不读 `DSH_HOME`。个人实例取当前代（最近一次成功准备）中的审核归档：server 经 `pkgsrc_archive_index/chunk`（按实例、宿主、代授权）取回归档，交入库宿主的 `read-file` 沙箱读出 `package.json` 与 `exports["./client"]` 指向的文件（≤ 1 MiB；server 不解包，规格 041 规则），按归档杂凑缓存。打开时写审计 `plugin-app.opened`（会话、实例、包名@版本、归档杂凑），审计失败即拒绝；请求体不审计。
- **磁贴**：工作台为每个带界面模块的插件加载一个不可见的探测 iframe，垫片执行 `apply(ctx)` 后上报 `sidebarRightTabs` 的 `guide` 条目与 `sidebar.panellist` 条目；"开始"页按条目画磁贴，点开即在右侧标签中以同一文档渲染对应槽位（`sidebar.right.pane.tab` 按定义 `id`，`main` 按条目 `id`）。
- **Host 后端**：方言在个人与创作层**插入**一行 `guling-plugin-webserver`（`@deepseek-ai/dsh-host-webserver`，`127.0.0.1:18090`）。基础 ACP 组合中只有 `remote-access`（索引注入，不注册路由）与 `typert-gateway`（同时需要 `connection`，组合中没有）响应 `webServer`，因此该行只承载插件自己的路由。共享实例（baseline）不加。该行是古灵层的**基础行**（`pnpm kernel:base-rows` 重新生成 rc.1 / rc.2），规格 050 的插件行允许清单**不变**：插件行仍不能加载 `dsh-host-webserver`。
- **Python**：个人宿主镜像的沙箱根加 Debian bookworm 的 `python3`（3.11，apt 固定版本、Debian 签名源；选它而非独立 CPython 发行包：同一发行版、无新的下载渠道、随 Debian 安全更新）。只有标准库与插件自带的纯 Python 代码；沙箱无网络，运行时无 pip。

## 隔离模型

- 插件 JS **从不在古灵源中执行**：只在 `sandbox="allow-scripts"` 的 iframe 中（不透明源，读不到古灵 Cookie / localStorage，同源请求不带凭据）。`/plugin-frame/` 的 CSP：`sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; frame-ancestors 'self'`，`X-Frame-Options SAMEORIGIN`（只放宽这一路径，规格 042 AC2 的其余页面不变）。localStorage 由垫片换成内存实现（不落盘）。
- 工作台只认来自该 iframe `contentWindow` 的消息，应用身份取自 iframe 绑定而非消息内容；`fetch` 只允许相对路径（解析到占位源），方法 GET/HEAD/POST/PUT/PATCH/DELETE，请求体 ≤ 16 MiB；响应以 JSON 包络回给 iframe（状态码、白名单响应头、base64 体），工作台不渲染。
- server：会话本人且仍能进入空间；会话实例须为个人或创作实例；应用须在该实例当前插件集中且带界面模块；每成员每分钟 600 次；请求头只转发 `content-type`、`accept`；响应 ≤ 32 MiB、超时 60 s。
- runtime-host：每实例空闲连接 ≤ 4，超出即关闭；请求只写 `Host: 127.0.0.1`、`Connection: close`；响应头 ≤ 64 KiB、体 ≤ 32 MiB。
- 沙箱内任意插件可替代 forwarder 应答隧道（同一实例、同一成员的信任域），这不扩大其能力：它本可直接注册路由。

## 各部件改动

| 部件 | 改动 |
|---|---|
| `packages/kernel-dsh` | `PatchEntry` 增加插入形态；个人 / 创作层插入 webserver 行；重新生成两版基础行；测试 |
| `apps/runtime-host` | `sandbox/forwarder.ts` 隧道代理；`src/relay/app-tunnel.ts`；`/instances/{id}/app-http`；`runtime-host.yaml` |
| `runtime/dsh-*/Dockerfile` | 沙箱根加 `python3` |
| `packages/core` | `plugin-apps.ts`（列出、取界面模块、转发、审计、限速） |
| `apps/server` | `plugin-apps.yaml` 新文档与处理器；组合根接线 |
| `apps/workbench` | `/plugin-frame/` 垫片（React 18.3.1 别名依赖，只打进 iframe 包）；桥；"开始"磁贴与插件标签 |
| `deploy/compose/edge` | `/plugin-frame/` 头；`fetch` 路由请求体上限 |
| `e2e/fixtures/dsh-plugins/dsh-pipeline-demo` | 按 dsh-doc 模板写的合成测试插件（界面 + Python 后端 + webServer 路由 + 磁贴） |

## 验证

单元：方言插入行与 shared 不插入；隧道（空闲池上限、请求 / 响应上限、无连接 503）；core 授权与包络；垫片注册与 `fetch` 桥。隔离：浏览器中插件 iframe 读不到 `document.cookie`、`fetch('/api/…')` 不带凭据被拒（`e2e/browser/plugin-apps.spec.ts`）。手工：本地栈 demo-hospital，doctor 安装测试插件 →"开始"磁贴 → 面板 →"示例数据演示"→ Python 后端结果。

## 剩余风险

- Typert `ctx.remote`、`ctx.connection`、`/plugins/<包>/assets/` 资源、XHR / EventSource 未实现；插件写自身目录会失败（profile 只读，应写系统临时目录或工作区）。
- 同一实例内插件可互访路由（同一信任域）。
- 界面模块 > 1 MiB 不能打开；创作草稿（经 `plugin_manager` 直接装进创作实例、未入库）没有磁贴：其 Host 路由与 Python 照常可用，界面要等草稿进入市场或试用集（P1）。
- `script-src 'unsafe-eval'` 只在不透明源 iframe 中放开。
- **浏览器侧外带**（安全审查 M2）：框架整页导航到外站由工作台 CSP 的 `frame-src 'self'` 阻止（显式写出），同源导航带出的查询串不进 `/plugin-frame/` 访问日志；WebRTC 构造器在执行插件代码前移除，但插件可在子 `about:blank` 中取回——部署侧须以浏览器策略（`WebRtcIPHandling`）或阻断客户端 UDP 出网兜底（运维待办）。
- Python 只固定了直接包，传递依赖随 Debian 源（安全审查 L5）。

## 安全审查（2026-11-25，一次）

无高危。中危 4 项全部修复：M1 撤回 / 关闭 / 暂停的版本不再列出，打开与转发前经定义者谓词 `plugin_app_visible` 复核（每 15 s），模块缓存按租户与实例分键；M2 见上；M3 每成员同时 ≤ 4 个请求（server），每实例同时 ≤ 4 个（宿主隧道，超出 503 `app-busy`）；M4 补测试：`e2e/browser/plugin-apps.spec.ts`（框架内读不到 Cookie / 父页面 / 存储，XHR `/api` 被拒，无 WebRTC，响应头）、`tools/stack/test/plugin-frame-edge.test.ts`（边缘头）。低危已修：L2 只限进行中的会话、L3 宿主路径不得以 `//` 开头、L4 访问日志、L6 磁贴标"插件"；L1（转发只记方法、状态、大小与耗时，不审计）、L5、L7（隧道从不转发 `upgrade` / `connection`）记为待办。定义者函数的数据库测试列为里程碑项。

## 修订记录

### 2026-11-26 修订（原型期；"DSH 支持的，古灵都支持"）

1. **插件写自身目录**（如 `<插件>/output/`）：profile 的 `node_modules` 条目在个人 / 创作沙箱中改为**读写**挂载，来源是启动器在每次启动前新建的内核 overlayfs：下层是该代原样的 `node_modules`（从不写入；核对与 `--dump-config` 仍对原样的代目录运行），上层与工作目录在实例数据 tmpfs 的 `pkg-rw/`（计入实例配额），**每次启动前清空**——插件写入只在本次运行内可见，重启、重建、新的一代都丢弃。OCI 规格只允许 `<实例>/pw/e<n>` 读写，其他 profile 条目照旧只读。被否决：gVisor `--overlay2=all:memory`（实测会把工作区等读写挂载也变成内存层、数据不再落盘，且对只读绑定不生效）、挂载提示 `type=tmpfs`（实测得到空 tmpfs 而非叠加）、OCI `overlay` 类型（gVisor 忽略）、沙箱内复制插件目录（须读取 DSH_HOME 内容，违反 CLAUDE.md）。同一实例内插件仍是同一信任域（本可在进程内互相修改）。
2. **DSH 客户端 / Host 接口**：
   - `ctx.connection`（`@deepseek-ai/dsh-client-connection` 的协议）：个人与创作层另插入基础行 `guling-plugin-connection`（`file:///opt/guling/dsh/guling-connection.mjs`，源码 `packages/kernel-dsh/host-plugins/`，镜像复制到沙箱根）。它在同一 web 服务上提供 Host `connection` 服务：`/api/` 下的精确 Fetch 路由、`rpc.handle` 通道，按 DSH 的 `client-request` / `server-response` 信封应答；不做 DSH 的启动令牌 / Cookie 鉴权（古灵不用实例令牌；回环只经应用隧道可达）。DSH Typert 网关的 `/api` 拦截器（内核远程服务：会话、终端、工作区文件）**只接受不服务**，WebSocket 升级与 DSH 浏览器鉴权一律拒绝。框架侧 `ctx.connection.rpc.call` 照 DSH 客户端实现（JSON 与带字节附件的 multipart），流式 `rpc.open` / `openWebSocket` 明确报不支持。
   - XHR：框架内以桥接 fetch 实现（只到插件自己的 Host 路由）。EventSource：经桥接取完整响应后派发事件并按 `retry` 重连（隧道不流式；长连接流只在隧道超时时出错）。WebSocket：明确报不支持。
   - 下载与打开文档：沙箱无 `allow-downloads` / `allow-popups`；`blob:` / `data:` 链接的 `download` 与 `window.open(blob:)` 把字节交给工作台：保存为文件（始终 `application/octet-stream`），HTML / 文本在 `sandbox=""` 的无脚本框架中显示。
   - 槽位：另支持 DSH Creator 装饰模板的 `conversation.composer.dock`（输入框上方，独立沙箱框架，按框架上报的尺寸显示，≤ 480×160）；其他未托管的槽位在面板中提示。
   - Typert `ctx.remote`、`/plugins/<包>/assets/` 静态资源：仍不支持，面板显示"此插件使用了古灵暂不支持的 DSH 接口：X"（不再静默失败）。
   - 有会话时探测框架即运行插件的界面模块（DSH 的 `immediately`），磁贴与输入框装饰无须先打开"开始"页。
3. **Python 依赖**：沙箱根加 Debian 的 `python3-venv` / ensurepip 轮子与离线轮子仓 `/opt/guling/pywheels`（`runtime/sandbox-python/requirements.lock`：fastapi、uvicorn、openpyxl 及闭包，逐包版本与 SHA-256，pydantic-core 含 aarch64 / x86_64 两个杂凑），`/etc/pip.conf` 只允许从轮子仓安装。插件照 DSH 的做法 `python3 -m venv` 后 `pip install -r requirements.txt`；不在轮子仓中的包安装失败（插件自己报错）。
4. **加载状态**：古灵 connection 提供者另注册回环路由 `/__guling/plugin-status`（DSH 插件管理的 `listPlugins()`：`fiberPhase` 与启动诊断）；server 经应用隧道读取（`GET /api/sessions/{id}/plugin-status`，只列插件行，只用于显示），插件框架不能请求 `/__guling/`。插件页"已安装"卡片（取本空间最近的进行中个人会话的实例）与试用卡（创作实例）显示"已加载 / 加载失败：诊断"。插件可影响该结果（同一信任域），古灵从不据此授权。
5. **入库**：npm 上部分打包器把 ustar 的 uid / gid 写成全 NUL，严格读取器改为接受全 NUL（按 0 读，仍无未计字节）。**NFR-SEC-010 修订（待用户确认）**：与公共注册表记录一致的根包，其**文件内容**中的敏感数据命中可由平台管理员以包决定豁免（与依赖包同一机制，按命中清单杂凑绑定）；名称、版本、路径中的命中与登记格式仍不可豁免。`sensitive-root` 随之成为可重新入库的原因码（迁移 0047）。用于用户自己的 `dsh-medical-pipeline` / `dsh-chronic-care-pipeline` 随包的程序生成示例 CSV。
6. 会话标题栏显示会话所在的工作区（空间）名。

验证：单元（启动器 overlay、OCI 只允许 overlay 读写、connection 提供者、框架协议、入库 uid/gid 与根包豁免、加载状态）；本地栈 demo-hospital 浏览器验证两个 npm 插件。剩余：Typert `ctx.remote`、静态资源路由、流式 RPC / WebSocket、真正的 SSE 流式（P1）；离线轮子仓之外的 Python 依赖（P1）。

### 2026-11-27 修订（原型期；第三方 npm 插件 `dsh-medical-anonymizer@0.11.9` 原样运行）

1. **`connection.admit(req)` / `requestRejection(req)`**：插件自己注册 `webServer` 路由并逐个请求调用 `ctx.connection.admit` 时（该插件的 `/medical-anonymizer` 通道），插件行得到浏览器 peer（与 `rpc.handle` 通道同等对待：浏览器只能经应用隧道到达回环，隧道由 server 为会话本人打开）；DSH 包（`@deepseek-ai/*`）与以文件 URL 加载的古灵垫片、归属不明的上下文仍为 403；`admitConnection` 与带 `upgrade` 的 `requestRejection`（WebSocket）仍一律 403。**安全审查 2026-11-27 M1（记为 P1）**：提供者分不清隧道请求与沙箱内本地请求——沙箱内任何进程（含智能体的本地 bash、MCP 服务器、插件后端）都能以"浏览器用户"身份调用这些路由，插件以 `admit` 做的"仅用户可调用"检查在古灵中不成立（例：该插件的 `start` 接受请求中的模型端点）。影响受沙箱网络约束（只有回环与固定中继，出域只经网关）且同属成员自己的信任域；在插件配置持久化（见 3）落地前须以隧道标记头或独立 uid / 网络命名空间区分。
2. **设置页槽位 `settings.section`**（`@deepseek-ai/dsh-client-ui-settings` 声明的槽位契约）：框架上报设置页条目，"开始"页另加"<名称> · 设置"磁贴，打开即在右侧标签中渲染该组件（属性 `close` 为空操作）；`settings.section.icon` 接受不显示。
3. 未做（P1）：插件配置持久化——DSH 的 `configEditor` 写 profile 补丁层，古灵的 profile 只读且每次启动重建，插件页"保存"会报错；插件经古灵模型网关调用模型（沙箱内的模型回环端点要实例凭据，插件只从自己的配置取 API Key）；`uiWorkspace.pickDirectory` 目录选择器（插件退回到手填路径）；Host 侧以本机程序打开文件（`xdg-open`，Word 报告只能经工作区导出取得）；以真实 cordis 上下文测试 admit 的归属判断（安全审查 L2）；标题清洗补齐 U+061C、U+2028/2029、U+2060–2064、U+FEFF 与按码点截断（L4，原有问题）。

### 2026-11-29 修订（原型期；第三方插件的设置页与模型调用，不修改插件，P1）

以 `dsh-medical-anonymizer@0.11.9` 为准（只读查看其包，`.tmp/anon-full/`，从未执行）：设置页经 RPC `saveDefaults` 调用 Host `ctx.get('configEditor')`，以 `entries()` 找到自己的行（`fiber` 相同或 id `medical-anonymizer`），`edit(entry, (current) => ({ ...current, ...patch }))` 保存；插件在 `apply(ctx, config)` 时读行配置（`baseURL`、`model`、`apiKey`、`verifyBaseURL`、`verifyModel`、`verifyApiKey`、规则与批次项、`vaultPassphrase`），`config` RPC 只回 `hasApiKey`；模型调用是 OpenAI 兼容的 `POST {baseURL}/chat/completions` 与 `GET {baseURL}/models`（`Authorization: Bearer <apiKey>`），模型选择器经 `ping` 列出 `/models`。

1. **设置保存（per 成员 × 插件，保留 DSH 的设置机制）**：个人 / 创作层停用 DSH 的 `config-editor` 行（它写 profile 的补丁文件：只读、古灵所有、每次启动重建），插入古灵基础行 `guling-plugin-config`（`file:///opt/guling/dsh/guling-config-editor.mjs`，源码 `packages/kernel-dsh/host-plugins/`，镜像复制到沙箱根），提供同一 `configEditor` 接口。`edit` 只接受插件自己的行（内核包、文件 URL 行、`guling-*` 行一律拒绝——与 DSH 编辑器写只读文件失败的结果相同）；校验后以装载器的 `Entry.update({ config })` 在运行中的行上生效（与 DSH 编辑器最后一步相同的重新应用；契约测试核对 profile、补丁与启动目录在保存前后不变），并记入进程内记录。server 在成员的非 GET 插件请求之后经应用隧道读取记录（路径与解析来自适配器的 `pluginSettings` 接口；插件框架不能请求 `/__guling/`），再次检查，**先写审计 `plugin-settings.saved`（包、版本、行、改动的键名，不含值；审计失败即不保存）**，再写入 `member_plugin_settings`（迁移 0066，RLS；按租户、成员、插件根包、行 id，记保存时的版本）。下次启动（会话打开时的组合比较）取该成员、该插件集的行作为 `InstanceComposition.pluginConfigs` 写入古灵最后一层（`{ id: <行>, config }`，整体替换行配置），**失败即不写入**：只取参考准备中归属该插件包的行（没有参考行即不取）、不是基础行 / MCP 行 / 数据行、内核判定可接受（规格 050 第 4 步，否则校验会把插件行判为受限而使实例不能启动）、总量 ≤ 32 KiB；计入组合哈希，变化后按既有规则在空闲时以新组合重启。功能按能力 `pluginSettings` 分支（适配器另拒绝在不支持的版本或共享实例上生成带保存设置的计划）。不读写 DSH_HOME 中的任何文件、不用 DSH 自带编辑器，**无须 ADR-0045 例外**；新的接触面登记为 kernel-surface #25（含升级复核要求）。
2. **模型经网关**：行配置顶层任何 `…baseURL` / `…baseUrl` / `…base_url` 键一律设为模型网关的沙箱回环地址（`http://127.0.0.1:18080/v1`，经中继、凭据头与 EgressGuard），配对的 `…apiKey` / `…api_key` 设为 `{ __jsExpr: 'process.env.GULING_MODEL_KEY' }`（DSH 在行启动时求值；实例凭据的值不进任何文件、表、记录或组合哈希）。古灵层对保存的行这样写；提供者在保存时与启动后扫描（`internal/status` 触发，只重新应用需要的行一次）对未保存过的行也这样改。页面填写的 API Key（任意层级、任意大小写拼写，或形如 `sk-…` / `Bearer …` 的值）被拒绝：「古灵内由模型网关提供模型，无需填写密钥」；其他口令类非空值（如映射库口令、`password`、`token`、`authorization`）被拒绝：「古灵不保存口令类设置（如映射库口令），请留空」。表达式与原型键（`__proto__` 等）在任意层级被拒绝。存储前去掉空的密钥键、端点键只存空值、≤ 16 KiB、过 `sensitiveFindings`（命中不保存，只记日志、不含值）。模型选择：插件自己的模型选择器经 `GET /v1/models` 列出空间允许的模型（网关按实例授权）。个人实例仍没有直接出网，插件即使在页面临时填写别的端点也到不了（沙箱网络只有回环与固定中继）。2026-11-27 安全审查 M1 中"沙箱内进程经插件路由改模型端点"的后果因此不再成立：无论谁保存，端点都被改回网关；但沙箱内进程仍能改其他设置并被持久化（见剩余 1）。
3. **插件界面发起的模型请求的回合窗口**：规格 040 AC14（R103）只在会话回合内放行模型请求；插件从自己的页面启动的批次不在回合内。迁移 0066 增加 `kernel_instances.app_active_at`（server 转发该实例的**非 GET** 插件请求时更新，每实例最多 15 秒一次），`auth_model_instance` 的回合窗口另计"插件界面操作后 5 分钟"（只限个人 / 创作实例）。仍只在成员操作时放行，仍经网关的授权、限流、EgressGuard 与审计。这是 R103 的放宽，记为 P1 复核项。
4. **验证**：单元（垫片规则与提供者、方言层、适配器能力与接口、可接受判定与规格 050 第 4 步逐例一致、core 检查与读取保存、审计、组合哈希）；真实 DSH 契约 `packages/kernel-dsh/test/plugin-settings.contract.test.ts`（rc.1 与 rc.2 本机通过）：合成插件按匿名化插件的形态保存设置——填写的密钥被拒、保存后运行中的行读到新值、profile / 补丁 / 启动目录不变、记录不含端点地址与密钥、模型请求到网关地址并带实例凭据；以记录重启后插件读回保存的值。
5. **剩余（安全审查与内核审查 2026-11-29 记录）**：
   1. P1（安全 M1）：记录分不清隧道请求与沙箱内本地请求，沙箱内进程（含被提示注入的智能体 bash）可经插件路由改规则类设置（如把标识符策略改为保留），成员下一次插件操作后被持久化；现以审计（改动的键名）兜底，须以运行时宿主设置、沙箱内不能伪造的隧道标记（或独立 uid / 网络命名空间）区分后才只持久化页面保存。
   2. P1（安全 M3）：插件界面操作后 5 分钟的模型窗口覆盖整个实例（窗口内沙箱内任何进程都可调用模型）；网关审计尚不区分"回合内"与"插件界面窗口"放行的请求（网关在他人改动中，待合并后补）。
   3. P2：保存在实例内即时生效，server 拒绝存储（敏感、密钥、不可接受）时页面不知道，重启后回到上次保存的值（安全 L4）；没有"清除已保存设置"的入口（不可接受的设置不会写入组合，实例总能启动）；创作实例的组合暂不带保存的设置；映射库口令不能保存（加密映射库在古灵中不可用）；只改写顶层的端点键，名为 `…baseURL` 的非模型端点也会被改为网关（内核 L2 / 安全 L3）；插件行若加载允许的内核包（如 `dsh-skill-filesystem`）且由插件自己的包插入，其配置仍可被保存（数据与 MCP 行除外）；插件自带的 `!!js` 配置值使保存被拒；页面上的"端点""API Key"输入框仍显示（插件界面不改）；DeepSeek 等提供商若拒绝插件附带的 `chat_template_kwargs`，需在插件设置中关闭"关闭思考"；成员擦除只靠删除成员时的级联（安全 L5）；`db:docs`（数据字典）未重新生成（本机不启动 Docker）。
