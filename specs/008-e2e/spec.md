---
status: approved (autonomous, 2026-11-14)
spec: 008-e2e
requirements: [REQ-CH-001, REQ-CH-002, REQ-APR-001, REQ-APR-002, REQ-AUD-001, REQ-AUD-002]
roadmap-step: 2.11
---

# 平台骨架端到端（Playwright）

## 目标

在本地 compose 栈（真实 DSH、脚本化模型）上用真实浏览器走通路线图 2.11 的完整链路：登录 → 建会话 → 对话 → 审批（agent 提问、医生回答）→ 时间线与证据 → 审计（审计员按会话查询并校验链）；同时收口规格 006 留给本步的两项（多标签一致、CSP 无违规）。

**里程碑前提**：tag `v0.2.0-skeleton` 表示阶段 2 完成，因此只在 2.10（已完成）与 2.12（实例崩溃后原地恢复，路线图中排在 2.11 之前）都完成、且本规格全部验收标准通过后打。本步先交付 e2e；2.12 完成后重跑全部套件再打 tag。

## 用户故事

- 作为平台维护者，我要一条命令在本地栈上用浏览器验证"医生对话 → agent 提问 → 医生回答 → 审计员查证"整条链，以便每次改动后知道骨架仍然可用。
- 作为审计员，我要能在控制台按会话找到这条链上的每一步，并确认审计链完整。
- 作为租户管理员，我要在控制台完成建空间、加成员、改配置、登记本地模型。

## 验收标准

- **AC1 一条命令**：首次运行先执行 `pnpm e2e:install`（把 Chromium 装到仓库内 `.tools/ms-playwright`）；之后在已启动的栈（`pnpm stack:up`）上执行 `pnpm e2e`。用例自建合成租户 `e2e-<随机>`（不复用演示租户），不依赖手工数据；失败时在 `.data/e2e/results/` 保留截图与 trace。
- **AC2 主链路（REQ-CH-001、REQ-APR-001/002）**：医生（无租户角色、空间角色 `member`）在浏览器登录 → 新建会话 → 发送消息 `E2E-<随机> [[call:mcp__guling__ask_user {"question":"…","options":["甲","乙"]}]]` → 时间线出现该工具调用，待办栏出现标明"由 agent 提出"的待办 → 点击候选答案"甲" → 时间线出现带"待办处理结果"标签的一轮，回复含"收到：[古灵待办" → 点击工具调用，证据面板的"返回"含"问题已发送给用户" → 点"关闭会话"并确认 → 输入框被"会话已结束，请新建会话"（`data-testid=readonly`）取代。
- **AC3 审计链路（REQ-AUD-001/002、REQ-CH-002）**：审计员（租户角色 `auditor`）登录 → 进入"管理 · 审计" → 以 AC2 会话的 id（测试从 `POST /api/sessions` 的响应中取得）筛选，列表包含 `session.created`、`approval.requested`、`approval.decided`、`session.closed` → 点"校验审计链"，`data-testid=verify-result` 含"审计链完整"。
- **AC4 管理链路（REQ-CH-002）**：纯租户管理员（租户角色 `tenant_admin`，非平台管理员）在控制台创建空间 → 把医生加入该空间 → 修改并保存空间配置，界面显示的配置版本号加一 → 在模型目录添加一个本地模型（ollama，不出域），列表中出现。
- **AC5 规格 006 遗留项（REQ-CH-001）**：
  - 多标签：同一浏览器上下文两个页面打开同一会话（页面 A 先发以唯一前缀开头的第一条消息确定标题，页面 B 在会话列表中按该前缀选中）；之后从页面 A 发第二条消息，页面 B 不刷新即收到；两边都结束回复后，按顺序取 `[data-testid=turn]` 的文本列表完全相同。
  - CSP：首页响应头 `content-security-policy` 含 `default-src 'self'`（证明受 CSP 约束，而不是误连到开发服务器）；AC2、AC3、AC4、多标签用例全过程中 CSP 违规数为 0。违规数 = 注入页面的 `securitypolicyviolation` 事件数 + 控制台中含 "Content Security Policy" 或 "Refused to" 的消息数。
- **AC6 发布**：`pnpm check`、`pnpm test:isolation`、`pnpm test:contract`、`pnpm stack:smoke`、`pnpm e2e` 全绿，且 2.12 已完成，然后提交并打本地附注 tag `v0.2.0-skeleton`（不推送）；路线图 2.11 标为 done。

## 边界情况

- 栈未启动或 edge 不可达：global-setup 先探测 edge `/healthz`，失败即终止并提示先运行 `pnpm stack:up`。
- 浏览器未安装：Playwright 报"可执行文件不存在"，提示运行 `pnpm e2e:install`。
- 新空间首次建会话会冷启动 DSH 实例：用例超时按 180 秒设定，单个断言等待 60 秒。
- 重复运行：每次新建独立租户，彼此不干扰；数据随运行累积（与隔离测试相同，`pnpm stack:reset` 清空）。
- 会话标题取首条消息前 40 字：消息以唯一前缀 `E2E-<随机>` 开头，便于在列表中区分。

## 不做

- 在 CI 中启动完整 compose 栈运行 e2e（需要真实 DSH 镜像与较长时间）：CI 任务只写出、只能手动触发，以本地验证为准。
- 移动端视口（7.5）、多浏览器（只用 Chromium）。
