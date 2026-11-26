---
status: approved (autonomous, 2026-11-26；原型期，用户要求"设置里的内置插件与 Agent 预设像 DSH 一样")
spec: 055-settings-builtins-presets
requirements: [REQ-SES-010, REQ-PLG-003, REQ-FAC-001, REQ-PLG-005]
roadmap-step: 原型期（设置 › 内置插件 / Agent 预设）
---

# 设置 › 内置插件与 Agent 预设：照 DSH 的样子，按古灵的组合生效

## 目标

DSH 设置中的"内置插件"（查看内置部署的插件列表：搜索、"会话插件 · 由 Agent 预设按会话组成"分组与右侧预设选择、卡片网格、展开详情）
与"Agent 预设"（内置：标准 / PTC / 极简 / 创造；自定义：虚线"+ 让 Agent 帮我创建预设模式"）。设置对话框左栏顺序：账号 / 通用设置 /
模型 / 内置插件 / Agent 预设（与规格 054 共用同一外壳）。

## 数据从哪里来

- **行**：成员在该空间的个人实例策略（`personal` / `personal-no-local-tools`）下方言的基础行（`pnpm kernel:base-rows` 生成）。
- **标题与描述**：DSH 各包自己发布的 `locale/zh.json`（包导出 `./locale/*.json`；DSH 设置页用的同一份），没有时用包的 `description`。
  由新生成器 `pnpm kernel:builtin-meta <版本> [--bin <dsh>]` 从已安装的 DSH 包树读取（从不读 `DSH_HOME`），写入
  `packages/kernel-dsh/src/dialects/builtin-meta-<方言>.ts`。同一生成器读出 `dsh-web-app/presets/*.patch.yml` 中各预设组成的行 id，
  用于"会话插件"分组（在任一内置预设名录中的行）。
- **预设**：DSH 的预设是 Web 应用的组合；古灵运行的 ACP 应用没有预设注册表，ACP `session/new` 只提供 `model` 选项（规格 047 实测），
  不能按会话选预设。因此由方言登记映射（`builtins.modes`），古灵在自己控制的组合中生效：

| DSH 预设 | 古灵 | 说明 |
|---|---|---|
| 标准模式 `standard` | 个人组合原样（默认） | |
| PTC 模式 `ptc` | 不支持，灰显并写明原因 | 需要 `tool-executor-ptc`，未在个人实例验证 |
| 极简模式 `minimal` | 个人组合 + 停用名录外的工具行 | 近似：DSH 用持久 shell 且文件工具只留 `read_image`；古灵保留 `bash` 与整个文件工具行 |
| 创造模式 `cordis` | 创作实例（规格 043） | 点卡片进入创作会话；不能设为"新任务默认" |
| 自定义 | 本空间已发布的古灵 preset（规格 036）与本人草稿 | 选为默认后，新会话不指定 preset 时用它 |

## 行为

1. **行状态**（对本成员）：`已启用`、`条件启用`（DSH 的 `!!js` 条件）、`平台已停用`（该策略的基础行就是停用的；空间关闭本地工具时
   写明"本空间关闭了本地工具"）、`已由你停用`、`当前预设未包含`（极简模式停用的行）。
2. **开关**：只对方言登记的"成员可停用"行（`memberToggleableRows`：本地命令与文件工具、skill、子 agent、目标与待办工具；
   从不包括说明、模型、权限、审批、沙箱、存储、ACP 行）。平台已停用的行不能开启（409 `row-platform-disabled`，界面写明原因），
   不在名单中的行不能停用（409 `row-not-toggleable`）。停用记录按（租户、成员、空间）保存。
3. **生效**：成员停用的内置行与所选预设停用的行并入 `composition.memberDisabledRows`（方言个人层只接受名单内的基础行，其他基础行仍抛错；
   创作层仍拒绝一切基础行）。组合哈希变化 → 实例空闲时以新组合重启（规格 039 AC5），设置页提示"重启后生效"并给出"立即重启"。
   读取设置失败 → 实例不启动（503，失败即拒绝）。
4. **默认预设**：`standard` / `minimal` / `preset:<名称>`，按（租户、成员、空间）保存。`preset:<名称>` 必须是本空间已发布且可用的 preset；
   新会话请求没有 `preset` 也没有草稿时，server 用成员默认（已停用或不可用时回到默认）；新建会话对话框预选它。
5. **"让 Agent 帮我创建预设模式"**：打开 Agent 工厂的 preset 草稿（规格 036 的草稿 → 检查 → 提交 → 非作者审核 → 发布，含 pr1 复核）。
6. **审计**：`agent-settings.row-disabled` / `row-enabled` / `default-preset`（审计写入失败即拒绝该次修改）。

## 接口与表

- `docs/04-api/openapi/agent-settings.yaml`：`GET /api/me/agent-settings?spaceId=`、`PUT /api/me/agent-settings/rows/{rowId}`、
  `PUT /api/me/agent-settings/default-preset`。
- 迁移 `0052_member_agent_settings.sql`：`member_agent_settings`（tenant_id + RLS，L1 不加密）。

## 与 DSH 的差别（限制）

- 预设按**实例**生效（ACP 不能按会话选），不是按会话；改动在实例空闲重启后生效。
- PTC 不可用；极简为近似；创造模式不能设为默认；没有 DSH 的"查看配置 / 编辑预设子插件"。
- "让 Agent 帮我创建"进入表单式草稿编辑（Agent 工厂），不是对话驱动（P1）。
- 自定义 preset 只来自本空间（古灵 preset 按空间发布）。
- 不显示 DSH 运行时的启动失败 / 存活状态（古灵不读实例内部状态）。

## 验证

- kernel-dsh：`test/builtins.test.ts`（名单、个人层接受 / 拒绝、目录标题、预设映射）。
- core：`test/agent-settings.test.ts`（平台已停用不能开启、名单外不能停用、按租户与空间隔离、默认 preset 校验、组合合并、审计失败即拒绝）。
- server：`test/agent-settings.test.ts`（路由、权限、错误码）。
- web：`test/settings-builtins.test.tsx`（卡片、状态、开关、预设卡片与创造模式入口）。
- 未跑：`pnpm db:docs` 与 `pnpm test:isolation`（需本机 Docker，按用户要求不启动）；栈上验证待部署。
