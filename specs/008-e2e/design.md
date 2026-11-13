---
status: approved (autonomous, 2026-11-14)
spec: 008-e2e
adrs: [ADR-0008, ADR-0009]
---

# 平台骨架端到端 设计

## 方案

### 位置与依赖

- 用例放在 `e2e/browser/`，归属现有工作区包 `@guling/e2e`。`e2e/package.json` 增加 `@playwright/test@1.65.0`（精确锁定，Apache-2.0；2026-11-05 发布，满足 `minimumReleaseAge` 3 天；传递依赖 `playwright`、`playwright-core`，无安装脚本）。`e2e/browser` 不 import 任何 `@guling/*` 包，只经浏览器与 HTTP 接触系统，因此不需要新的依赖规则；唯一例外是以相对路径复用 `tools/stack/src/env.ts` 的 `parseEnv`（该文件只依赖 node 内置模块）。
- 配置 `e2e/browser/playwright.config.ts`：`testDir` 为本目录，`baseURL` 取 compose 的 `EDGE_PORT`（缺省 18080），`workers: 1`，`retries: 0`，`timeout: 180_000`，`expect.timeout: 60_000`（新空间首次建会话会冷启动 DSH 实例，冒烟在此处也用 60 秒），失败保留截图与 trace 到 `.data/e2e/results/`（已被 gitignore），`bypassCSP` 保持默认 false。
- 路径基准：`pnpm --filter @guling/e2e exec` 的工作目录是 `e2e/`，Playwright 按配置文件目录解析相对路径——配置与 global-setup 一律用 `resolve(import.meta.dirname, '../..')` 得到仓库根，再拼出输出目录、夹具文件与 bootstrap 脚本的绝对路径。Playwright 每次运行清空输出目录，所以夹具文件放在其外：`.data/e2e-fixture.json`。
- 类型检查：注入页面的脚本与 `page.evaluate` 回调需要 DOM 类型，而根配置只有 `ES2024` 与 node 类型——新增 `e2e/browser/tsconfig.json`（`lib` 加 `DOM`），根 `tsconfig.json` 排除 `e2e/browser`，`typecheck` 脚本追加 `tsc -p e2e/browser/tsconfig.json`（与 workbench 做法相同）。
- 读取 compose `.env`：复用 `tools/stack/src/env.ts` 的 `parseEnv`（不写第三份解析）。

### 浏览器安装位置

根 `package.json`：

- `e2e:install`：`PLAYWRIGHT_BROWSERS_PATH=$PWD/.tools/ms-playwright pnpm --filter @guling/e2e exec playwright install chromium`
- `e2e`：`PLAYWRIGHT_BROWSERS_PATH=$PWD/.tools/ms-playwright pnpm --filter @guling/e2e exec playwright test -c browser/playwright.config.ts`

两个脚本设置同一变量，浏览器只装在仓库内（`.tools/` 已被 gitignore），不写用户主目录。Chromium 由 Playwright 从其 CDN 下载（不受 lockfile 约束；需要时可用 `PLAYWRIGHT_DOWNLOAD_HOST` 指向内网镜像）。

### 合成数据（global-setup）

`e2e/browser/global-setup.ts`：

1. 探测 `http://127.0.0.1:<EDGE_PORT>/healthz`，失败即终止并提示先运行 `pnpm stack:up`。
2. 以子进程调用现成 CLI（工作目录为仓库根）：`node apps/server/src/bootstrap.ts --tenant-code e2e-<随机小写字母数字> --tenant-name 端到端 --admin root --password-env E2E_ROOT_PASSWORD`（口令由 setup 随机生成，经环境变量传入；CLI 用 `localDbConfig()` 的所有者连接，只用于建租户）。这样不新增服务端导出，也不在 Playwright 转译器里加载服务端源码。
3. 经 edge 的 `/api`（Node `fetch`，不带 Origin，服务端的同源校验允许）以平台管理员登录，创建：纯租户管理员 `e2e-admin`（`tenant_admin`）、医生 `e2e-doctor`（无租户角色）、审计员 `e2e-auditor`（`auditor`，与 `tenant_admin` 互斥）；空间"端到端内科"，医生以 `member` 加入。口令均为随机 16 位以上。
4. 把租户代码、账号与口令写入 `.data/e2e-fixture.json`（gitignore），用例读取。

### 用例（测试名以 REQ 编号开头）

公共夹具 `fixtures.ts`：`login(page, account)`；CSP 计数——`context.addInitScript` 在每个文档注册 `securitypolicyviolation` 监听，经 `context.exposeBinding('__cspViolation')` 回传 Node 侧计数，`page.on('console')` 累加含 "Content Security Policy" 或 "Refused to" 的消息；每个用例结束断言计数为 0。

- `skeleton.spec.ts`
  - `REQ-CH-001 REQ-APR-001 AC2 主链路`：先请求首页并断言 CSP 头含 `default-src 'self'`；医生登录、新建会话（`page.waitForResponse` 捕获 `POST /api/sessions` 的会话 id，供 AC3 使用，经 `test.describe.serial` 共享）；发送带唯一前缀与 `options` 的 ask_user 指令；断言时间线工具调用、待办"由 agent 提出"；点击"甲"；断言"待办处理结果"一轮与"收到：[古灵待办"；点击工具调用断言证据"返回"含"问题已发送给用户"；关闭会话并在确认框确认，断言 `data-testid=readonly`。
  - `REQ-AUD-002 AC3 审计链路`：审计员在独立的浏览器上下文中登录（不与医生的 Cookie 互相覆盖，CSP 计数按上下文分开） → 顶栏"管理" → "审计" → 会话框填会话 id → 查询 → 断言四种类型出现 → 校验审计链，断言"审计链完整"。
- `console.spec.ts` — `REQ-CH-002 AC4 管理链路`：租户管理员登录 → "管理" → "空间"创建"端到端外科" → 成员抽屉加入医生 → 配置抽屉记下版本号、修改默认用途并保存，断言版本号加一 → "模型目录"添加 `e2e-qwen`（ollama、`qwen2.5:7b`、不出域），断言出现在列表。
- `tabs.spec.ts` — `REQ-CH-001 AC5 多标签一致`：医生在页面 A 新建会话并发送以唯一前缀开头的第一条消息（确定会话标题）；同一上下文打开页面 B，在会话列表按该前缀点选同一会话；A 发送第二条消息；B 不刷新出现第二轮回复；两边回复结束后比较 `[data-testid=turn]` 文本列表。

### CI

新增 `.github/workflows/e2e.yml`，只用 `workflow_dispatch` 手动触发（需要具备 Docker 的 runner：`stack:up` → `e2e:install` → `e2e`），不在 push 上运行；不上传 trace 与截图制品（其中有会话 Cookie 与测试口令）。

## 接口改动

无。

## 数据改动

无（只经现有接口与 bootstrap CLI 写入合成数据）。

## 安全与隐私影响

| 项 | 说明 |
|---|---|
| 租户隔离 | 每次运行新建独立租户；审计链校验只针对该租户；不读写演示租户 |
| 所有者连接 | 只在 bootstrap CLI 子进程中使用，用于建租户；用例本身只用应用接口 |
| 口令与 Cookie | 口令运行时随机生成，存于 `.data/e2e-fixture.json`；trace / 截图含会话 Cookie 与口令，只留在 `.data/e2e/`（gitignore），CI 不上传 |
| CSP | 不开启 `bypassCSP`；先断言 CSP 头存在再计违规数，覆盖工作台与懒加载的控制台包 |
| 敏感数据 | 只用合成数据；消息中不出现身份证号、手机号等格式 |
| 出域与密钥 | 栈使用脚本化模型，无域外请求；用例进程只从 compose `.env` 读取 `EDGE_PORT`，不读密钥；数据库口令只由 bootstrap 子进程经 `localDbConfig()` 读取 |
| 供应链 | `@playwright/test` 精确锁定并满足 3 天发布期；Chromium 从 Playwright CDN 下载，可用 `PLAYWRIGHT_DOWNLOAD_HOST` 指向镜像 |

## 被否决的更简单方案

- 只用 HTTP 层的隔离测试：覆盖不了浏览器中的事件流、CSP 与界面联动（路线图 2.11 要求 Playwright）。
- 浏览器装到默认位置：写入用户主目录，违反"只在仓库内操作"。
- 使用系统已装的 Chrome（`channel: 'chrome'`）：不需要下载，但版本随机器漂移、CI 与他人机器上不一定存在，结果不可复现。
- global-setup 直接 import `@guling/server` 的 bootstrap：需要新增包导出与依赖，并在 Playwright 转译器中加载服务端源码；调用现成 CLI 更简单。

## 需要同步的文档

- `CLAUDE.md` 常用命令：`pnpm e2e:install`、`pnpm e2e`。
- `docs/02-architecture/arc42/05-building-blocks.md`：`e2e/browser`。
- `specs/006-workbench`：多标签与 CSP 遗留项收口；`PRD-channel.md` REQ-CH-001 注记。
- 路线图 2.11 行 REQ 列补 `REQ-CH-001`；进展日志。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `e2e/browser/global-setup.ts`（探测、建租户与账号）；`pnpm e2e:install && pnpm e2e` |
| AC2 | `skeleton.spec.ts` › `REQ-CH-001 REQ-APR-001 AC2 主链路` |
| AC3 | `skeleton.spec.ts` › `REQ-AUD-002 AC3 审计链路` |
| AC4 | `console.spec.ts` › `REQ-CH-002 AC4 管理链路` |
| AC5 | `tabs.spec.ts` › `REQ-CH-001 AC5 多标签一致`；各用例的 CSP 计数断言与 AC2 的 CSP 头断言 |
| AC6 | 命令序列见下 |

## 验证方式

`pnpm stack:up && pnpm e2e:install && pnpm e2e` 全绿；`pnpm check`、`pnpm test:isolation`、`pnpm test:contract`、`pnpm stack:smoke` 通过。
