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
