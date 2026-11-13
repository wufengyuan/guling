---
status: approved (autonomous, 2026-11-13)
spec: 006-workbench
adrs: [ADR-0005, ADR-0006, ADR-0008, ADR-0015]
---

# Web 工作台 v0 设计

## 方案

```
apps/workbench（React 19 + Vite，静态资源）
  api/        类型安全的 fetch 封装（类型来自 packages/contracts 生成的 internal.ts）
  events/     会话事件流：EventSource + 按 seq 去重 + 连接状态 + 断开原因判定；已知事件类型清单
  timeline/   事件 → 轮次模型（纯函数，可单测）
  pages/      登录、工作台（空间 · 会话列表 · 对话 · 时间线 · 证据 · 待办）
edge（nginx）：多阶段镜像，构建 workbench 后拷贝到 /usr/share/nginx/html
```

### 技术选型与依赖（方案 §5、ADR-0005）

全部精确锁定，受 `pnpm-workspace.yaml` 的 `minimumReleaseAge`（发布满 3 天）约束；许可证均为 MIT（方案 §5 第 4 条）。

| 包 | 版本 | 用途 |
|---|---|---|
| react、react-dom | 19.3.1 | 框架 |
| vite | 8.3.7 | 构建（与 vitest 5.1.0 依赖的同一版本，不装两份） |
| @vitejs/plugin-react | 6.3.0 | 构建 |
| antd | 6.7.0 | 中后台组件（antd 6 原生支持 React 19，无需兼容补丁包） |
| @ant-design/x | 2.10.0 | 对话气泡、思考过程、发送框（peer：antd ≥ 6.1） |
| @tanstack/react-query | 5.107.1 | 接口缓存与失效 |
| @types/react、@types/react-dom | 19.3.0 | 类型 |
| jsdom | 31.0.0 | 组件测试环境 |
| yaml | 2.8.1 | 事件清单测试读取 AsyncAPI（复用工作区已锁定版本，不在运行时引用 `@guling/contracts/openapi`） |
| @testing-library/react、@testing-library/dom、@testing-library/user-event | 16.3.3、10.4.2、14.6.8 | 组件测试 |

不新增 `allowBuilds` 条目（esbuild 已放行）；安装时若出现新的构建脚本，在提交说明写理由。

传递依赖面：`@ant-design/x` 带入 mermaid、react-syntax-highlighter、dompurify、d3、cytoscape 等（生产依赖树约 210 个包）；工作台只用 `Sender` 与 `Think`，构建产物经 tree-shaking 不含 mermaid，新增包均无安装脚本；非 MIT 许可：dompurify（MPL-2.0 或 Apache-2.0）、highlightjs-vue（CC0）、robust-predicates（Unlicense）、khroma（未声明，上游 MIT），均可商用。保留 Ant Design X 而非只用 antd 的 Collapse + Input：方案 §5 已选定，后续步骤（引用、文件卡片、思维链）还会使用；若 2.11 后仍只用这两个组件，再评估移除。

被否决：
- Zustand（方案 §5 列出）：本步状态只有"当前空间 + 当前会话"，URL 与 React 状态足够（宪章 5）；确有跨页面共享状态时再引入（进展日志记录此偏离）。
- openapi-fetch：一个约 60 行的类型化 `fetch` 封装足够，不新增依赖。

### 模块

- `api/client.ts`：`request(method, path, { params, query, body })`，路径与类型取自 `@guling/contracts` 的 `internal.ts`（`import type`）；同源、`credentials: 'same-origin'`；错误统一为 `ApiError { status, code, message }`（中文 message 原样展示）；401 调用注册的登出回调。
- `events/types.ts`：手写的已知事件类型清单与载荷类型（AsyncAPI 没有生成物）；单测读取 `docs/04-api/asyncapi/session-events.yaml`，断言每个 message `name` 都在清单中、都注册了监听、都被 `reduceEvents` 处理（防止漂移）。
- `events/stream.ts`：`openSessionStream(sessionId, { onEvent, onStatus, onEnded })`：
  - `EventSource`（同源 Cookie），为清单中每个类型注册监听（服务端每条消息都带 `event:` 字段，未注册的类型会被浏览器丢弃，因此清单必须与 AsyncAPI 一致，由 `event-types.test.ts` 保证）；按 `id`（seq）去重并保证递增。
  - 状态：`open` → 已连接；`onerror` 且 readyState 为 CONNECTING → 重连中（浏览器自动带 `Last-Event-ID`）。
  - 收到 `session.closed` / `session.interrupted` → 客户端 `close()`，状态"已断开（会话已结束）"，`onEnded('session-ended')`。
  - readyState 为 CLOSED 且未收到终止事件 → 调 `GET /api/me`：401 → `onEnded('unauthenticated')`（回到登录页）；否则 `GET /api/sessions/{id}`：403 → `onEnded('forbidden')`；其他 → "已断开"，提供"重新连接"。
- `timeline/model.ts`：纯函数 `reduceEvents(events) → { turns, notices, hidden }`，**队列模型**（服务端在入队时写 `user.message`，同一会话串行执行）：
  - `user.message` 新建一个"待执行"轮（`origin: approval` 的标记为"待办处理结果"）。
  - `message.delta`、`thought.delta`、`tool.call`、`tool.update`、`usage`、`permission.requested`、`approval.requested` 归入**最早一个未结束**的轮（若无未结束轮，归入最后一轮）。
  - `turn.end`（记录 `stopReason`）/ `turn.failed` 结束最早一个未结束的轮。
  - `tool.call` / `tool.update` 按 `toolCallId` 合并：状态取最新；`output` **替换**（方言每次给出完整内容）；工具名取 `toolName ?? title`；记录首次与最后一次的 `at`。
  - `approval.resolved` 按 `approvalId` 关联到提出它的那一轮（服务端保证它排在投递消息之后）。
  - `session.interrupted` / `session.closed` 进入 `notices`、标记会话结束，并把所有未结束的轮（含排队未执行的）标为结束；`session.started` 与 `kernel.unknown` 进入 `hidden`。switch 以 `never` 做穷尽检查：清单新增类型而未处理时类型检查失败。
- `pages/Login.tsx`、`pages/Workbench.tsx`（左栏空间 + 会话列表；中间对话与时间线；右栏"证据 / 待办"两个标签页）。
- `components/`：`SessionList`、`NewSessionDialog`、`Conversation`（Ant Design X `Sender`、`Think`；轮次以"病历条目"自绘，不用 `Bubble`）、`Timeline`、`EvidencePanel`、`ApprovalList`、`ConnectionBadge`。
- 文案：中文，集中在 `i18n/zh.ts`。
- 待办刷新：TanStack Query `refetchInterval: 30_000`、`refetchOnWindowFocus: true`，并在事件流出现 `approval.*` 与终止事件时失效。

### 接口改动（AC9）

- `Approval` schema 增加 `sensitiveHint: { type: boolean, readOnly: true, description: 启发式提示，不拦截 }`（必填）。
- 计算：core `approvals.ts` 导出 `sensitiveHintOf(question)`：`sensitiveFindings(question).length > 0 || REQUEST_WORDS.test(normalizeForRules(question))`，`REQUEST_WORDS = /身份证|证件号|手机号|电话号码|病历号|住院号|住址|密码|验证码|银行卡/`。server `approvalDto` 调用它。
- 测试：core 单测（命中与不命中）；server 隔离测试 `REQ-APR-001 approvals carry sensitiveHint` 断言 `GET /api/approvals` 与 `POST …/decision` 的响应都带该字段，覆盖 true 与 false。

### 依赖边界与 lint

- `apps/workbench` 只依赖 `@guling/contracts`（`import type`）与前端库；dependency-cruiser 新增规则 `workbench-only-contracts`（禁止依赖 core、db、kernel-*、crypto、server）。
- `.oxlintrc.json` 对 `apps/workbench/**` 启用 react 插件与 `react/no-danger`（禁止 `dangerouslySetInnerHTML`）。

### 构建、测试与部署

- `apps/workbench/vite.config.ts`：`base: '/'`；开发时 `/api` 代理到 `http://127.0.0.1:18080`（edge）。
- 测试接入（三处改动）：
  1. `vitest.config.ts`：`unit` 项目排除 `apps/workbench/**`；新增 `web` 项目（`environment: 'jsdom'`，include `apps/workbench/test/**/*.test.{ts,tsx}`）。
  2. 根 `package.json`：`test` 与 `test:watch` 加 `--project web`。
  3. `typecheck` 增加 `tsc -p apps/workbench/tsconfig.json`（`jsx: react-jsx`、`lib: DOM`；根 tsconfig 继续排除 workbench）。
- edge 镜像：`deploy/docker/edge.Dockerfile` 多阶段（node 构建 `pnpm --filter @guling/workbench build` → `nginx:1.29-alpine`，拷贝 `dist` 与 `nginx.conf`）；compose `edge` 改为构建该镜像，删除 `deploy/compose/edge/html/`；`.dockerignore` 加 `apps/workbench/dist`。nginx 对 `index.html` 加 `Cache-Control: no-cache`，对 `/assets/`（带哈希）设长缓存。
- CSP 不变：Vite 产物不使用 eval；antd 样式注入需要 `style-src 'unsafe-inline'`（已允许）；EventSource 同源，`default-src 'self'` 覆盖。
- 冒烟新增：edge 首页为工作台 HTML（含应用根节点与同源脚本），脚本可取得，CSP 头存在；待办检查顺带断言响应含 `sensitiveHint`。

## AC → 测试

测试文件在 `apps/workbench/test/`，用例名以 `REQ-CH-001 ACn` 开头。

| AC | 测试 |
|---|---|
| AC1 | `Login.test.tsx`：成功进入工作台；失败显示接口错误；登出回到登录页；`api.test.ts`：任一请求 401 触发登出回调 |
| AC2 | `Workbench.test.tsx`：空间列表与切换调用 `PUT /api/me/space`；无空间提示 |
| AC3 | `SessionList.test.tsx`：按空间过滤、四种状态与"新会话"标题、关闭会话 |
| AC4 | `NewSessionDialog.test.tsx`：默认用途、请求体不含 preset、503 显示接口信息 |
| AC5 | `Conversation.test.tsx`：发送、流式拼接、思考折叠、"正在回复"与取消、429 提示、`turn.end` 原因、`turn.failed` 不禁用输入、终止事件后只读 |
| AC6 | `timeline.test.ts`：队列模型（连续两条消息、待办投递排在执行中轮次之后）、工具合并与输出替换、待办关联、隐藏 `kernel.unknown`、终止事件结束所有未结束轮次；`Timeline.test.tsx`：展开显示与"显示全部事件" |
| AC7 | `EvidencePanel.test.tsx`：输入输出、超长折叠；XSS：`<script>` 文本原样显示 |
| AC8 | `ApprovalList.test.tsx`："由 agent 提出"、候选答案提交、自由答复、拒绝、409 与 503 提示并刷新、`write` 只读显示；`Workbench.test.tsx`：`approval.requested` / `approval.resolved` 与终止事件触发待办刷新 |
| AC9 | `ApprovalList.test.tsx`：`sensitiveHint` 为真时显示提示；core 单测与 server 隔离测试（见上） |
| AC10 | `stream.test.ts`（模拟 EventSource）：去重、状态切换、终止事件后关闭不再重连、401 / 403 / 其他三种断开原因；`ConnectionBadge.test.tsx` |
| AC11 | 冒烟（首页、脚本、CSP 头）；浏览器实际执行 CSP 无违规：`e2e/browser`（规格 008，每个用例计数为 0） |
| 事件清单 | `event-types.test.ts`：AsyncAPI 的每个事件名都在清单中并被处理 |
| 多标签一致 | `e2e/browser/tabs.spec.ts`（规格 008） |

## 接口改动
internal.yaml：`Approval.sensitiveHint`（见上）并 `pnpm gen:contracts`；AsyncAPI 不变。

## 数据改动
无。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 会话 Cookie | HttpOnly，前端不读写；同源请求 | 组件测试（不访问 `document.cookie`）+ 冒烟 |
| CSRF | Cookie 为 SameSite=Strict（规格 002），所有请求同源 | 记录 |
| XSS | 只用 React 文本渲染，禁用 `dangerouslySetInnerHTML`（lint）；模型与工具输出按纯文本显示 | lint + 组件测试 |
| CSP | 不放宽；无外部资源 | 冒烟（响应头） |
| 敏感答复 | 服务端敏感提示（AC9） | 单测 + 隔离测试 + 组件测试 |
| 代理型钓鱼 | 待办明确标注"由 agent 提出" | 组件测试 |
| 权限结束 | 事件流断开后判定 401 / 403 并离开 | 组件测试 |

## 被否决的更简单方案
- 服务端渲染：增加部署单元，没有 SEO 需求。
- 前端复制敏感规则：两份规则会漂移（AC9 改为服务端字段）。
- 从 AsyncAPI 生成事件类型：本步 15 种事件，手写清单加对照测试足够，`gen:contracts` 的扩展留到事件增多时。
- 基于 `fetch` 自行解析 SSE（可接收任意事件类型）：需自写重连与 `Last-Event-ID`，代码与测试量增加；以"先登记 AsyncAPI"的规则替代（宪章 5）。

## 需要同步的文档
- `docs/01-requirements/PRD-channel.md` REQ-CH-001：加注 2.9 交付范围与延后项（PEP 判定、子 agent → 3.1；preset → 6.2；`write` 待办 → 3.1）。
- `docs/06-roadmap/roadmap.md`：3.1 登记"工作台时间线展示 PEP 判定与子 agent、处理 write 待办"；6.2 登记"新建会话列出空间 preset"；2.9 状态。
- `docs/02-architecture/arc42/05-building-blocks.md`（workbench 构件与依赖规则）、`07-deployment.md`（edge 镜像构建工作台）、`08-crosscutting.md`（前端安全约定：纯文本渲染、禁用 `dangerouslySetInnerHTML`、CSP 不放宽、同源与 SameSite=Strict）。
- `docs/04-api/openapi/internal.yaml` + `pnpm gen:contracts`。
- `docs/07-operations/README.md`：本地前端开发（`pnpm --filter @guling/workbench dev`）。
- 删除 `deploy/compose/edge/html/`。
- 进展日志：偏离方案 §5（不引入 Zustand）。

## 验证方式
见"AC → 测试"；`pnpm check`（含 `web` 项目与 workbench 类型检查）；`pnpm test:isolation`（sensitiveHint）；`pnpm stack:up && pnpm stack:smoke`。

## 修订记录

- 2026-11-13（实现审查后，autonomous）：登出与任何 401（含事件流断开后判定的 401）都清空接口缓存并回到登录页；登出接口失败时不假装已退出；失去空间权限时刷新列表；每轮执行过程可折叠，工具调用显示起止时间；`session.started` 进入隐藏事件；事件清单增加"每个类型都注册监听"的断言与 `never` 穷尽检查；`sensitiveHint` 同时检查候选答案；server 对 `/api` 响应加 `Cache-Control: no-store`，对非 GET 请求校验 `Origin` / `Sec-Fetch-Site`（同站子域不放行）；nginx 安全头抽为 `security-headers.conf`，资源长缓存不再带 `always`；依赖规则改为白名单。

