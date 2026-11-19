---
status: approved (autonomous, 2026-11-18)
spec: 040-personal-capabilities
adrs: [ADR-0045, ADR-0044, ADR-0047, ADR-0004, ADR-0013, ADR-0014, ADR-0016, ADR-0017, ADR-0041]
---

# 个人实例能力与 profile 准备 设计

## 方案

### 1. 总览

```
server ──启动个人实例（组合变化时）──> runtime-dsh-pN 宿主进程 ──IPC──> 启动器
  0. 写准备记录（outcome = preparing，含插件集与代号）
  1. [需要重建] rebuild：fsops 删除并重建 dsh-home / home / agents-home
  2. [需要重建] workspace(quarantine)：工作区沙箱（只挂 ws 与 presets，无网络）
  3. prepare：profile 准备沙箱（新建的 dsh-home / home，网络只有 pkg.sock，无模型凭据）
        └─ 转发器 127.0.0.1:18082 → pkg.sock → 中继（pkg 上游，标注带 vw、gen）──mTLS──> package-source
              └─ auth_pkg_instance(实例, 宿主, 代号) → 授权视图；vw ⊆ 授权视图；夹具存储
  4. verify：核对沙箱（一次性 dsh-home / home，profile 逐项只读，无网络，60 s 硬时限）
        ── stdout(--dump-config) ──> server：方言解析、与期望完全相等
  5. create/restart：重建 profiles/acp，当前代逐项只读挂载，空 home patch 只读，preset 说明只读 + work/ 读写
运行中：
  DSH request_permission ──ACP──> DshAcpDriver（按 toolCallId 关联、请求时冻结）──> KernelPermissionService
        ──自动规则 / 待办 kernel-permission ──> 工作台卡片（由实例报告）──> 允许一次 / 拒绝（超时即拒绝）
  模型请求 ──中继──> model-gateway 个人监听 ──实例回合窗口（turn_seen_at）──> 放行 / 409 outside-turn
  skill 清单 ──> workspace(index-skills)：ws 只读 + data/dsh-home、data/agents-home 根目录只读（沙箱内 lstat 进入 skills/）
```

复用已有组件（宪章第 5 条）：

- **沙箱**：三种准备沙箱都由规格 039 的启动器以同一个 `personalOciSpec` 生成（挂载清单与资源上限不同），不新增宿主或镜像。
- **中继与标注**：新增上游 `pkg`，标注格式加可选声明 `vw`、`gen`；核对沿用 `packages/relay-stamp`。
- **审批**：权限卡片是 `approvals` 的新类别 `kernel-permission`，复用待办列表、加密列、决定接口与过期清扫。
- **新增一个服务** `apps/package-source`（ADR-0047 的只读包源；9.2 只有夹具存储）。被否决的更简单方案见下文。
- **不新增依赖**：夹具构建、注册表元数据与 `--dump-config` 解析都用 `node:` 内置模块与仓库已有的 `yaml`。

### 2. 内核端口与方言

#### 2.1 `packages/kernel-port`

- **`KernelCapabilities`** 新增：
  - `personalComposition: boolean`：方言提供个人能力集；
  - `profilePreparation: 'dsh-plugin-cli' | 'none'`；
  - `externalProfileDir: 'per-entry' | 'none'`（PX-E12：只能逐项只读挂载）；
  - `permissionForwarding: boolean`：驱动可把原生权限请求交给平台处理器。
  - `externalPermissionRequests` 的注释改为"内核可能发出原生权限请求；共享实例一律拒绝，个人实例按 `permissionForwarding` 转交（ADR-0045）"。
  - 组合判定（core）：`personalComposition ∧ externalProfileDir = 'per-entry'` 才用个人组合；否则个人实例用 `baseline`（不开启本地工具，因为 profile 无法只读）。`profilePreparation = 'none'` 时有效插件集必须为空。
- **`InstanceRequest`** 增加可选 `composition`：

  ```ts
  composition?: {
    policy: 'baseline' | 'personal' | 'personal-no-local-tools';
    /** Rows a member disabled (ADR-0045 按成员的停用); empty in 9.2. */
    memberDisabledRows: string[];
  }
  ```

  缺省为 `baseline`（共享实例的现有调用不变）。个人策略下适配器的计划 `stateDirs` 取方言的 `personalStateDirs`（`dsh-home`、`home`、`agents-home`）。
- **`ProfilePreparation`**（新端口，`KernelAdapter.profilePreparation`，只在能力为 `dsh-plugin-cli` 时存在）：

  ```ts
  interface ProfilePreparation {
    addCommand(pkg: { name: string; version: string }, registryUrl: string): ExecSpec;
    /** Documented command that initialises an empty profile, or undefined (then `emptyProfileEntries` applies). T001 E9. */
    bootstrapCommand(): ExecSpec | undefined;
    verifyCommand(patchPaths: string[]): ExecSpec;
    layout: {
      profileDir: string;
      readOnlyEntries: readonly { name: string; kind: 'file' | 'dir' }[];
      /** Entries a bootstrapped empty profile has; the rest are mounted as read-only empty placeholders. */
      emptyProfileEntries: readonly string[];
      homePatch: string;
    };
    /** Skill roots inside DSH_HOME / DSH_AGENTS_HOME (relative), indexed read-only in the workspace sandbox. */
    skillRoots: { dshHome: string; agentsHome: string };
    parseRowList(stdout: string): KernelRow[];
    baseRows(policy: CompositionPolicy): KernelRow[];
  }
  interface KernelRow { id: string; bundle: string; enabled: boolean }
  ```

- **权限**：`KernelAdapter.permissionTools: { pluginManager: readonly string[] }`（方言经端口给出，core 的自动规则不认识 DSH 的工具名）。`KernelDriver.setPermissionHandler?(handler)`，只在 `permissionForwarding` 为真时存在：

  ```ts
  interface KernelPermissionRequest {
    sessionId: string; toolCallId: string;
    toolName: string;            // from the correlated tool_call (dialect mapping)
    title: string;               // redacted
    input: unknown;              // the frozen rawInput (value at request time), redacted for display
    inputSha256: string;         // canonical JSON of the frozen raw input
    reportedBy: 'instance';
  }
  type PermissionHandler = (r: KernelPermissionRequest, signal: AbortSignal) => Promise<'allow-once' | 'reject'>;
  ```

  未设置处理器时驱动一律拒绝（与今天相同）。
- **事件** `permission.requested` 的 `decision` 增加 `allowed`，并加可选 `reason`（`uncorrelated | ambiguous | input-changed | no-allow-option | handler-error | rule:<名>`）。

#### 2.2 `packages/kernel-dsh`

- **方言新字段**（`types.ts`），差异只写在方言中：
  - `personalRows`、`localToolRows`（9 行）、`personalDisabledRows`（联网、官方外联、`tool-plugin-manager`）；契约测试断言 `personalRows ∪ personalDisabledRows ⊇ disabledRows`；
  - `personalStateDirs: ['dsh-home', 'home', 'agents-home']`；
  - `personalLayer(profile, composition)`：`personalRows` 写 `disabled: false`（PX-E7：只"不禁用"不够），`personalDisabledRows` 写 `disabled: true`，`personal-no-local-tools` 时 `localToolRows` 写 `disabled: true`，`memberDisabledRows` 写 `disabled: true`，`agent-instructions` 配置与安全层相同；
  - `profilePreparation`：`addArgs`、`bootstrapArgs`（T001 E9 决定；若 `--dump-config` 能初始化空 profile 则为 `['--profile', 'acp', '--dump-config']`，否则为空）、`verifyArgs`、`layout`（含 `emptyProfileEntries`）、`skillRoots`（`skills`、`skills`）、`parseRowList`、`baseRows`；
  - `permission`：`subject(toolCall)` 从 `tool_call` 通知取工具名、`allowOptionKinds: ['allow_once']`、`pluginManagerTools: ['plugin_manager']`。
- **`compile.ts`**：`baseline` 时层为 provider → security（不变）；个人策略时为 provider → personal，个人层是最后一层（个人实例中不是安全边界）。
- **`parseRowList`**：用 `yaml` 解析，自定义标签（如 `!!js`）一律作为不透明字符串（注册一个只返回原文的标签解析器，不求值），`maxAliasCount: 50`，输入上限 1 MiB；结合每段的 `# == <组合包>` 归属注释得到（行 id、所属包、启用状态）；无法识别的结构即抛错（核对按硬失败处理）。以真实输出样本（契约测试生成、合成数据）与别名炸弹、未知标签样本做单元测试。`--dump-config` 的输出是 DSH 文档化命令的 stdout，不是 `DSH_HOME` 中的文件。
- **`baseRows`**：每个方言、每种策略一份常量；契约测试在空 profile 上运行 `--dump-config` 断言相等。
- **驱动**（`driver.ts`）：
  - 每会话表 `toolCallId → { count, rawInput, frozenSha?, tombstone? }`：`tool_call` 计数加一并记录 `rawInput`；冻结前 `tool_call_update` 带 `rawInput` 即**整体替换**（ACP 字段替换语义）；冻结后带 `rawInput` 且规范化杂凑不同即标记 `input-changed`；
  - `requestPermission`：没有处理器 → 原有拒绝；`count !== 1` 或墓碑 → 拒绝；以当时的 `rawInput` 冻结并计算杂凑，处理器收到的 `input` 就是这个冻结值；处理器返回前出现 `input-changed` → 拒绝；返回 `allow-once` 时只选 `allowOptionKinds` 中的选项，没有即拒绝；处理器抛错 → 拒绝；
  - 会话关闭、实例退出时中止待处理请求（处理器按拒绝收尾）；
  - 每会话表项上限 1024：超出时淘汰最旧的未冻结项，**保留其 id 作为墓碑**（墓碑另设上限 8192，满了即对该会话之后的全部权限请求拒绝），防止淘汰后以同 id 重新"恰好一个"（R104）。

### 3. 核心领域（`packages/core`）

#### 3.1 有效插件集与可执行判定（`src/dsh-plugins/`，新目录）

- `effective-set.ts`：
  - 端口 `EffectivePluginSetSource.resolve(tenantId, memberId, spaceId, purpose): Promise<PluginArchiveRef[]>`，`PluginArchiveRef = { sha256, root: { name, version }, executableStatic, hasSkills, skills: { name, description }[], packages: { name, version, integrity, hasInstallScript }[], referenceRows: Record<kernelVersion, KernelRow[]> }`；
  - `NoPlugins`：恒为空（生产缺省）；
  - `FixturePluginSet`（只在 AC20 的条件下注册）：读 `PLUGIN_FIXTURE_ASSIGNMENTS_FILE`（JSON：`[{ tenantId, spaceId?, memberId?, purpose?, fixtures: [名] }]`，按最具体的匹配合并），夹具元数据来自 `PLUGIN_FIXTURE_MANIFEST`；按文件修改时间重新读取；文件无法读取或解析、指派引用清单中没有的夹具即抛 `plugin-set-unavailable`。
  - **来源出错的处理**：建会话与启动流水线中 `resolve` 抛错 → 实例不启动、503 `plugin-set-unavailable`（从不当作空集）；运行中的 `egress-flag-stale` 核对按 9.1"来源出错按应为真"。
- `classify.ts`：
  - `executableNow(ref, localTools) = ref.executableStatic || (localTools && ref.hasSkills)`；
  - `executableSinceRebuild(ref, now, prevRecord) = executableNow ∨ (prevRecord 在上次重建之后 ∧ prevRecord 中该杂凑的 executable)`——准备记录中每个归档的 `executable` 存的就是这个粘滞值，重建后的第一条记录从 `executableNow` 重新开始；
  - `classifyArchiveFiles`（ADR-0047 的静态保守分类，9.2 由夹具构建使用，9.3 入库复用）。
- `ExecutableContentSource` 的 9.2 实现 `PluginSetExecutable`：对当前有效插件集按最近一条准备记录计算粘滞值，任一为真即为真；`resolve` 抛错即为真。

#### 3.2 组合（`personal-instances.ts`）

- `CompositionInput.capabilityPolicy` 扩为三值；`plugins` 为 `{ sha256, name, version }[]`；新增 `presets: string[]`（该空间对该用途可用的已发布 preset 的说明杂凑，排序）；组合 JSON 的 `v` 升为 2（上线后全部个人实例空闲后重启一次）。
- 策略按 2.1 的判定；`profilePreparation === 'none'` 且插件集非空即 503 `plugins-unsupported`。

#### 3.3 准备规划（`src/dsh-plugins/preparation.ts`，纯函数）

- `needsPreparation(prev, next)`：没有成功的上一代，或插件集（杂凑集合）、内核版本不同即为真。组合策略或 preset 集合变化只需重新核对或重启，不需要重新准备。
- `needsRebuild(prev, next, reasons)`：`prev.plugins` 中任一 `executable`（粘滞值）为真的归档不在 `next.plugins`（按杂凑；换版本即杂凑不同）即为真；或 `reasons` 含 `verify-failed`、`mount-type-mismatch`。
- `expectedRows(dialectBase, plugins, kernelVersion, composition)`：基础行 ∪ 各归档的参考行，启用状态按 patch 层覆盖；缺参考行即抛 `reference-missing`。
- `compareRows(actual, expected)`：按（id、所属包、启用状态）完全相等；差异只写计数与杂凑。
- `checkServed(served, plugins)`：取得的每个包须在某个归档的 `packages` 中且完整性一致（否则 `not-traceable`）；任一 `hasInstallScript` → `build-not-approved`；与各归档锁文件并集的差异作为 `lockDiff`。

#### 3.4 启动流水线（`runtime-pool.ts`）

`startPersonal` 在 `create` / `restart` 之前（实例已停止）：

1. 读最近一条成功的准备记录 `prev`，`resolve` 有效插件集（出错即 503 `plugin-set-unavailable`），计算 `next`（含粘滞可执行判定）。
2. 插入准备记录（`outcome = 'preparing'`、代号 `prev.generation + 1`、插件集、开始时间）；这一行是包源授权视图的唯一来源（5.1）。
3. `needsRebuild` 为真：宿主 `rebuild` → `workspace-ops quarantine` → 会话标为 `interrupted` → 审计 `instance.rebuilt` 与 `workspace.quarantined`。
4. `needsPreparation` 为真：宿主 `prepare`（插件根包列表，插件集为空时运行方言的 `bootstrapCommand`）→ `checkServed`。失败：同一代号从空重试一次（`attempt = 2`）；仍失败 → 准备失败。`attempt` 在每次重建后从 1 重新计数（重建后的重新准备记为新代号的 `attempt = 1`）。不需要准备时沿用当前代：第 2 步的记录写入当前挂载的代号（`generation = 当前代`，`attempt` 取该代号下一个空号），只做第 5 步。
5. 宿主 `verify` → `parseRowList` → `compareRows`。失败：若第 3 步未执行则执行重建（`verify-failed`），回到第 4 步一次；仍失败 → 准备失败。
6. 更新准备记录为结果；更新 `kernel_instances.profile_generation`、`capability_policy`。
7. `create` / `restart` 时 `PersonalLaunch.profile = { generation, ... }`、`presets = [...]`。启动成功后宿主 `drop-generations`（只删非当前代）。
8. 准备失败：实例行 `status = 'failed'`，等待中的建会话请求得到 503 `profile-preparation-failed`；审计 `profile.preparation-failed`；每实例每 5 分钟最多重试一次。

**重启路径不变式**：任何携带待生效组合的 `create` / `restart`（空闲重启、成员或管理员重启、冷启动、换内核版本后的重新放置）都经过本流水线；`canRecoverInPlace`（ADR-0017 崩溃恢复）只以当前挂载的组合与代重启，从不应用待生效组合。启动器记录每个实例的当前挂载代与"刚完成准备的代"，拒绝其他代的 `restart`（409 `generation-not-prepared`）。

整条流水线受 `PERSONAL_PREPARE_TIMEOUT_MS`（缺省 120 s）约束；超时时准备记录更新为 `failed / timeout`（包源随之不再授权该代）。进度（`phase: rebuild | quarantine | prepare | verify | start`、`step`、`total`）保存在内存中，由实例接口返回。

#### 3.5 内核权限请求（`src/kernel-permissions.ts`，新文件）

- `permissionRule(instanceClass, request, tools)`：纯函数，`tools` 为适配器的 `permissionTools`：
  - `instanceClass !== 'personal'` → `reject: not-personal`（9.5 在此加入 `authoring` 分支）；
  - 工具名在 `tools.pluginManager` 中 → `reject: plugin-manager`；
  - 工具名为空、参数不是对象或摘要无法生成 → `reject: unparseable`。
- `summarize(input)`：逐字段生成摘要，经 `injection-guard`，去掉 Unicode 双向控制（U+202A–202E、U+2066–2069）、C0 / C1 控制与零宽字符（U+200B–200F、U+FEFF），每字段 ≤ 400 字、总长 ≤ 2000，截断处加"（已截断）"。
- `KernelPermissionService.handle(target, request, signal)`：
  1. 规则拒绝 → 审计 `kernel.permission-decided`（`by: rule:<名>`）→ `reject`；
  2. 一个事务中插入待办（`kind: 'kernel-permission'`，成员取自会话行，标题为工具名，问题为摘要，选项"允许一次 / 拒绝"，`kernel_tool_call_id`、`kernel_input_sha256`，截止 = `min(now + 超时, 回合截止)`）并审计 `kernel.permission-requested`；失败 → `reject`；
  3. 追加会话事件 `permission.requested`，推送待办信号；
  4. 等待：成员决定、截止、`signal` 中止三者之一。成员决定经 `ApprovalStore.resolve(..., beforeDeadline = true)`——`update … where status = 'pending' and expires_at > now()`；截止与中止也用同一条件更新（改为 `expired` / `cancelled`）；只有更新成功的一方生效，另一方读到最终状态；
  5. 审计 `kernel.permission-decided`；失败 → `reject`；
  6. 追加会话事件 `permission.decided`，返回结果。
- 等待在内存中进行（单个 server 进程；多副本随 7.1）。server 重启时待办由会话中断处理标为取消。
- 共享实例不设置处理器，驱动一律拒绝，`kernel.permission-rejected` 审计不变。

#### 3.6 会话（`sessions.ts`）、preset 与 skill

- 个人实例的会话：建会话、恢复会话时把 `KernelPermissionService` 设为驱动的处理器（每个驱动一次）。
- **preset 会话**（个人实例，组合中含该 preset）：
  - `WorkspaceService.preparePresetSession` 增加个人实例渲染：preset 文件 = preset 正文 → 空间 / 租户规则复述 → 平台文本（不含个人说明）；预算 = 租户 + 空间 + 成员级 + preset 文件 ≤ `instructionBudgetBytes − margin`。
  - 说明文件经 `HostInstructionFs` 收集为 `S/M/.guling-presets/<P>-<h>/AGENTS.md`，随 `create` / `restart` 与 `instructions` 交给启动器（启动器路径规则增加这一形式，`<h>` 须在该实例的 `presets` 中）。
  - 工作目录为 `/data/ws/T/S/M/.guling-presets/<P>-<h>/work`。
  - 组合中没有该 preset（刚发布、实例尚未重启）：沿用 9.1 的只读 `S/M~p<h>` 工作目录与渲染，组合标为待生效。
- **skill 清单** `SessionService.skills(p, sessionId)`：先按 `owned(p, sessionId)` 核对会话本人（否则 404，与其他会话接口一致）；插件 skill 来自有效插件集的 `skills`；工作区与个人 skill 来自宿主 `workspace-ops { op: 'index-skills', cwd }`；结果经 `injection-guard` 与截断，按实例缓存 30 s。

### 4. 个人运行时宿主（`apps/runtime-host`）

#### 4.1 实例目录

```
/var/lib/guling/p/<id>/
  data/                               每实例 tmpfs（配额，规格 039）
    dsh-home/ home/ agents-home/      实例的内核目录（读写；个人组合下三者都跨重启保留）
    ws/                               工作区（读写）
    presets/<h>/                      preset 会话的工作目录（读写，挂到 .guling-presets/<P>-<h>/work）
    prep/g<N>/                        profile 代（启动器只经 fsops 建立与整体删除）
      dsh-home/ home/ agents-home/    profile 准备沙箱的读写挂载（每次从空）
      verify/…                        核对沙箱的一次性目录（核对后整体删除）
  fixed/empty-patch.yml               启动器写入（root 0444，内容 `[]`），只读挂载为 home patch
  fixed/empty-file、fixed/empty-dir/  只读空占位的挂载源（root 所有）
  in/                                 工作区沙箱的输入文件（root 0755 / 0444）
  upp/                                profile 准备沙箱的上游目录（属主 10010 0711：pkg.sock）
  up/ instr/ launch/                  同规格 039；instr/ 另含 S/M/.guling-presets/<P>-<h>/AGENTS.md 与 work 挂载点
```

- 规格 039 的"重启时只保留 `stateDirs` 与工作区"在个人组合下变为保留 `dsh-home`、`home`、`agents-home`、`ws`、`presets` 与 `prep/`。

#### 4.2 启动器新操作（`launcher-protocol.ts`，固定形式，多余字段即拒绝）

| `op` | 参数 | 前提 | 行为 |
|---|---|---|---|
| `prepare` | `id`、`generation`、`runs[]`（每项 `{ entry, args[] }`，≤ 64）、`env{}`、`pnpmRc` | 实例未运行；`generation` 不等于当前挂载的代 | fsops 删除 `prep/g<generation>`（若存在）后新建空目录；写 HOME 中的 pnpm 配置；建 `upp/` 交宿主进程开 `pkg.sock`；以准备 OCI 运行 `/opt/guling/prep-runner.ts`，按序执行 `runs`（每条 120 s），首个失败即停；返回沙箱退出状态与耗时（宿主侧事实）及沙箱报告（只用于日志） |
| `verify` | `id`、`generation`、`exec { entry, args[] }`、`profileFiles[]` | 该代存在 | 建 `verify/` 与挂载点占位；以核对 OCI 运行，**60 s 硬时限**，到时 `runsc kill` + `delete`；stdout 上限 1 MiB；之后整体删除 `verify/` |
| `workspace` | `id`、`op: quarantine \| index-skills \| export \| reset`、`cwd?`、`presetHash?` | `quarantine`、`reset` 要求实例未运行；每宿主同时 ≤ 2 个，每实例 ≤ 1 个 | 以工作区 OCI 运行 `/opt/guling/wsops.ts <op>`，120 s 上限；`export` 的输出为 tar 流（上限 512 MiB），其余为 JSON（上限 1 MiB），按模式严格解析 |
| `rebuild` | `id` | 实例未运行 | fsops `safe-rm` `dsh-home`、`home`、`agents-home` 后重建为空目录 |
| `create` / `restart`（扩展） | 原参数 + `profile { generation, profileDir, entries[{ name, kind }], present[], homePatch }`、`presets[]`（说明杂凑） | 该代存在，且为当前挂载代或本实例刚完成 `prepare` 的代 | 见 4.3 |
| `drop-generations` | `id`、`keep` | 实例未运行，或 `keep` 等于当前挂载的代 | 整体删除 `prep/` 下除 `keep` 以外的代；从不删除挂载中的代 |

- **命令形状核对**（固定形状表由运行时宿主的启动策略生成，值来自方言）：
  - `prepare.runs`：入口为 DSH 可执行文件；参数恰为 `addArgs` 的形状（包说明须匹配 `^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`，`--registry` 只能是 `http://127.0.0.1:18082/`，必须带 `--ignore-scripts`），或恰为 `bootstrapArgs`；不得有其他参数；
  - `verify`：参数恰为 `verifyArgs` 的形状，`--patch` 只能指向本次 `profileFiles`；
  - `env` 键只允许方言 `launch.env` 中的键与 `npm_config_update_notifier`；准备与核对沙箱**不注入任何实例密钥**（没有模型凭据）；
  - `pnpmRc` 只允许固定键（T001 E2 确定，如 `fetch-retries`、`fetch-timeout`、`fetch-retry-maxtimeout`）与整数值。
- 启动器从不接受路径、OCI 片段或任意命令行（规格 039 原则）。

#### 4.3 OCI 形态（`packages/gvisor` 的 `personalOciSpec` 增加 `kind`）

| 挂载 | 实例 | profile 准备 | 核对 | 工作区 |
|---|---|---|---|---|
| `/inst/dsh-home`、`/inst/home`、`/inst/agents-home` | `data/` 下（读写） | `prep/g<N>/` 下（读写，新建） | `prep/g<N>/verify/` 下（读写，新建） | — |
| `$DSH_HOME/<profileDir>/<条目>` | 当前代逐项只读；缺失条目以只读空占位 | — | 同左 | — |
| `$DSH_HOME/<homePatch>` | `fixed/empty-patch.yml` 只读 | — | 同左 | — |
| 说明与工作区 | 同规格 039；另 `.guling-presets/<P>-<h>/work` ← `presets/<h>`（读写） | — | — | `/ws` ← `ws`，`/presets` ← `presets`（`index-skills`、`export` 只读，其余读写） |
| 个人 skill | — | — | — | `index-skills` 时 `/roots/dsh-home` ← `data/dsh-home`、`/roots/agents-home` ← `data/agents-home`（只读；挂载源是启动器所有的固定根目录，不挂任何子目录，沙箱无法把挂载源换成链接） |
| `/inst/profile`（patch 文件） | 同规格 039 | — | 只读 | — |
| `/run/up` | `up/`（model、dp） | `upp/`（只有 pkg） | 无 | 无 |
| `/in` | — | — | — | `in/` 只读 |
| 实例密钥 | 模型凭据 | 无 | 无 | 无 |
| 资源 | 768 MiB / 512 pids / 2 核 | 768 MiB / 256 / 1（占用该实例的名额） | 512 MiB / 256 / 1 | 256 MiB / 128 / 1 |

- **每次启动前重建 `profiles/acp`**：fsops 整体 `safe-rm` `dsh-home/<profileDir>` 后新建，为每个条目建空的挂载点占位（空文件或空目录），不读取任何内容；`dsh-home/<homePatch>` 处逐级 `lstat`：不存在即建空文件，普通文件即直接覆盖挂载，符号链接或类型不符即返回 `mount-type-mismatch`（server 按重建处理）。
- **profile 条目源**：`prep/g<N>/dsh-home/<profileDir>/<条目>`，启动器逐级 `lstat`：`present[]` 中的条目须为期望类型，否则该代作废（准备失败）；不在 `present[]` 中的条目（空插件集时的锁文件、`node_modules` 等）以 `fixed/` 中的只读空占位挂载，实例不能自行创建。`node_modules` 内部的符号链接在沙箱内解析，宿主侧不跟随。
- **preset**：启动器只为 `presets[]` 中的杂凑在 `instr/T/S/M/.guling-presets/<P>-<h>/` 写说明（经 `instructions` 规则）并建 `work` 挂载点；fsops 建 `presets/<h>/`。
- 全局 runsc 参数与规格 039 相同；核对沙箱与工作区沙箱不挂载任何上游套接字。
- **工作区沙箱与运行中的实例同时挂载同一工作区**只有 `index-skills` 与 `export`（只读）：依赖 `--file-access-mounts=shared`（T001 E4 复测）。`quarantine`、`reset` 只在实例停止时执行。

#### 4.4 沙箱内脚本（镜像中的沙箱根，`apps/runtime-host/sandbox/`）

- `forwarder.ts`：存在 `/run/up/pkg.sock` 时另在 `127.0.0.1:18082` 转发；其余不变。
- `prep-runner.ts`（新）：等待转发器就绪；按 `GULING_PREP`（JSON，启动器已核对）依次 `spawn` DSH，空环境加核对过的键，子进程 stdio 为管道（不继承），只保留末尾 2 KiB 写入报告；不读取 `DSH_HOME` 与 HOME 中的任何文件。报告只用于日志，判定依据宿主侧事实（3.4、5.3）。
- `wsops.ts`（新，由原型 `sandbox/quarantine.mjs` 与 `pack.mjs index` 改写）：
  - 公共：显式栈迭代遍历（不递归），深度上限 64、条目上限 200 000；只用 `lstat`；路径段校验；
  - `quarantine`：对 `/ws` 与 `/presets` 执行 AC8 的全部规则；新建的隔离目录名为 `.guling-quarantine-<UTC 时间戳>-<4 位随机>`；`.git/config` 按允许清单重写（只保留 `core.repositoryformatversion`、`core.filemode`、`core.bare`、`core.logallrefupdates`、`core.ignorecase`、`core.precomposeunicode`、`core.symlinks` 与 `[user]`）；`config.worktree`、`worktrees/*/config*` 移走；无法处理的条目使其所在顶层目录整体移入隔离目录，仍失败即以非零码退出（原因 `quarantine-fallback-failed`）；
  - `index-skills`：工作区 skill——普通会话从 `/ws/<cwd>` 向上找最近的 `.git`（到 `/ws` 为止）为项目根；preset 会话从 `/presets/<h>` 向上找，到 `/presets/<h>` 为止（不跨到 `/presets` 或 `/ws`）；读取项目根下 `.agents/skills/*/SKILL.md` 与 `.dsh/skills/*/SKILL.md` 的前言。个人 skill——在 `/roots/dsh-home`、`/roots/agents-home` 中以 `lstat` 进入 `skills/`（链接或非目录即跳过），只读取 `skills/*/SKILL.md` 的前言，不读其他文件。每个文件 ≤ 64 KiB、合计最多 200 项；链接、链接数 > 1 与特殊文件跳过并计数；索引期间条目被换成链接时以 `O_NOFOLLOW` 打开失败并跳过；
  - `export`：把 `/ws` 与 `/presets` 打成 tar 流（拒绝链接与特殊文件，计入报告）；
  - `reset`：删除 `/ws`、`/presets` 下的全部内容（不跟随链接）；
  - 任何异常以非零码退出并输出原因码。

#### 4.5 中继新上游（`relay/upstreams.ts`、`relay/parse.ts`）

- `PKG_UPSTREAM`：`socket: 'pkg.sock'`，凭据头 `none`（出现 `Authorization` 或 `X-Guling-Session` 即 400），方法 `GET`；路径规则为固定正则的整体匹配（该上游例外于"完全相等"）：
  - 元数据：`^/(?:@[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*$`；
  - 包文件：`^/(?:(@[a-z0-9][a-z0-9._-]*)/)?([a-z0-9][a-z0-9._-]*)/-/\2-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$`（基名须等于包名）；
  - 除包作用域分隔符 `%2f` 外不允许百分号编码，不允许查询串、点段与重复斜杠（T001 E3 定稿）。
- 标注带 `vw`（本次准备的视图）与 `gen`（代号）；中继按实例记录 200 响应的包文件（名、版本），准备结束后经宿主进程返回给 server 作为"取得的包"（宿主侧事实）。
- `GET` 带请求体即 400；响应上限每个包文件 64 MiB、每次准备累计 512 MiB。

#### 4.6 宿主控制接口

- `POST /instances/{id}/prepare`、`/verify`、`/rebuild`、`/workspace-ops`、`/drop-generations`：转为启动器操作；宿主进程在 `prepare` 期间为该实例开 `pkg.sock` 中继，结束即关闭。
- `PersonalLaunch` 增加 `profile`、`presets`。
- 错误码：409 `instance-running`、409 `generation-missing`、409 `generation-mounted`、422 `prepare-failed`、422 `verify-timeout`、422 `workspace-op-failed`、429 `workspace-ops-busy`、507 `data-budget-exceeded`。

### 5. 包源（`apps/package-source`，新服务）与标注

#### 5.1 服务

- mTLS 监听只绑定在 `kernel-p1`、`kernel-p2`（`isolation` profile 另加 `kernel-prt`）的固定地址上（端口 8095，TLS 1.3，客户端证书须由开发 CA 签发、带 clientAuth、SAN 在宿主清单中）；清单核对同模型网关。没有其他监听、没有写接口、没有上游。
- 端口 `ArchiveStore`：`get(sha256)`、`visibleTo(tenantId, sha256)`、`packageFile(sha256, name, version)`。9.2 只有 `FixtureArchiveStore`（AC20 的开启条件）：启动时核对每个归档的 SHA-256 与每个包文件的完整性值，清单无法解析或任一不符即启动失败；夹具对所有租户可见。9.3 加 `PgArchiveStore`。
- 请求处理（由原型 `px-gates-b/market.ts` 的 `startPkgSource` 改写）：
  1. 核对标注（5.2），任一不符 403 / 503；
  2. **授权视图**：`auth_pkg_instance(载荷实例, 载荷宿主, 载荷代号)` 只在实例行 `host_id` 等于载荷宿主、实例类别为 `personal`、租户为有效状态且等于宿主登记租户、该实例该代的准备记录为 `preparing` 且开始时间在 `PERSONAL_PREPARE_TIMEOUT_MS` 内时返回该记录的插件杂凑；否则 403。标注的 `vw` 须为其子集，否则 403；
  3. 视图中的每个归档须存在且 `visibleTo(tenant)`，否则 403；
  4. 包文件路径：在视图内按 `name@version` 查找，按完整性值核对后返回；不在视图 404；
  5. 元数据路径：只列视图内的版本（`dist.tarball` 用注册表缺省形式，`dist.integrity` 为完整性值）；包的 `dependencies`、`optionalDependencies`、`peerDependencies` 中任一说明不是普通版本或 semver 范围即 409 `non-registry-spec` 并告警；同一 `name@version` 两个完整性值 409；
  6. 日志只记（宿主、实例、代号、路径模板、状态、原因）；另记该代提供的包文件（`name@version`），供审计对照（不参与判定）。
- 数据库角色 `guling_pkgsrc`：只能执行 `auth_stamp_host` 与 `auth_pkg_instance`。Valkey 使用独立的 ACL 用户 `pkgstamp`（只能 `SET pkgstamp:*`、`PING`、`AUTH`）。

#### 5.2 标注（`packages/relay-stamp`）

- 载荷增加可选 `vw: string[]`（64 位十六进制、排序、去重、≤ 64 项）与 `gen: number`；签名覆盖全部载荷。
- `verifyStamp` 增加参数 `expectView`：模型网关与数据平面传 `false`，带 `vw` 或 `gen` 即 `stamp-invalid`；包源传 `true`，缺即 `stamp-invalid`。
- 包源的核对没有凭据：实例归属改由 `auth_pkg_instance` 核对（5.1 第 2 步）；其余步骤（登记、签名、SAN、租户、方法与原始路径、请求体摘要为空串摘要、有效期、随机数）不变。

#### 5.3 "取得的包"替代锁文件读取

- 古灵不读 profile 的锁文件与 `.modules.yaml`（在 `DSH_HOME` 中）。等价性的前提（ADR-0045 / ADR-0047 / NFR-SEC-010 2026-11-18 注记）：
  1. 每一代都用全新的 HOME、pnpm 存储与 profile（启动器测试锁定），沙箱唯一的网络是该次视图；
  2. 依赖闭包中每个依赖说明都是注册表形式的版本或范围：夹具构建拒绝 `file:`、`link:`、`workspace:`、git、tarball 地址与 `npm:` 别名（9.3 入库同样），包源拒绝提供带非普通说明的元数据；
  3. `bundleDependencies` 的内容随根包包文件扫描、分类，并在归档元数据中列出；
  4. 包文件基名等于包名（中继正则与包源都核对）；
  5. 安装脚本按包文件内容判定：`package.json` 的 `preinstall` / `install` / `postinstall`，或包内存在 `binding.gyp`。
- 在这些前提下，pnpm 装进 `node_modules` 的每个包都必须经中继取得包文件，"取得的包 ⊆ 视图归档并集、每个都可追溯"与锁文件规则等价；锁文件中可能多出因平台条件未安装的可选依赖，它们没有被安装。
- T001 E7 以共享依赖、可选依赖与一个 `file:` 依赖的夹具对照锁文件（实验中可以读，产品不读），证明前提 2 的必要性。

### 6. 模型网关的回合门控（R103 复议）

- `auth_model_instance(p_instance_id, p_grace_seconds)` 返回 `turn_window_open`：实例的任一会话 `turn_started_at > now() - 30 min` 且 `turn_seen_at > now() - 120 s`；或 `kernel_instances.last_turn_ended_at > now() - p_grace`（0–300 s）。
- server 在回合进行中每 60 s 刷新 `sessions.turn_seen_at`；回合开始时与标记同时写入。工具总线的 `turn_active`（规格 039）同样增加 `turn_seen_at` 条件。
- 个人监听只路由 `POST /v1/chat/completions` 与 `GET /v1/models`，其余一律 404 / 405（缺省拒绝，将来新增端点须显式列入并决定是否门控）。`POST /v1/chat/completions`：标注核对通过后，`turn_window_open` 为假 → 409 `outside-turn`（"当前不在对话回合中，模型请求被拒绝"），审计 `model.outside-turn`：按实例每分钟最多一条，其余计入内存计数，定时任务每 60 s 把非零的 `suppressed` 计数补写为一条审计。
- 回合状态缓存 ≤ 1 s；数据库不可用即 503。
- **宽限期之后**：DSH 的后台模型请求失败即拒绝（用户决定）；T001 E1 测得的回合后请求写入"实测"与工作台说明。

### 7. 数据平面

- 不新增门控；`turn_active` 增加 `turn_seen_at` 条件（第 6 节）。`ExecutableContentSource` 接入 `PluginSetExecutable`。
- AC11 只加测试。
- compose 中不挂载任何实例数据卷（AC9 的 compose 测试锁定）。

### 8. server

- **组合根**：生产缺省 `NoPlugins`；只有 `PLUGIN_FIXTURES_ENABLED=1`、`NODE_ENV !== 'production'`、`PERSONAL_ALLOW_DEV_FORM=1` 同时满足且设置了 `PLUGIN_FIXTURE_ASSIGNMENTS_FILE` 时注册 `FixturePluginSet`；配置了夹具而条件不满足即启动失败。对 `form: production` 宿主上的实例，有效插件集非空即 503。注册 `KernelPermissionService`、`PluginSetExecutable`。
- **空间配置**：`SpaceConfig.localTools`（缺省 `true`）；`localToolsFor(tenantId, spaceId)` 计入组合。空间配置的读接口另返回 `executablePluginMembers`（本空间个人实例有效插件集中有可执行归档的成员数，只计数）。
- **审批**：`ApprovalKind` 加 `kernel-permission`，`DEFAULT_APPROVAL_TIMEOUTS['kernel-permission'] = 600`（`APPROVAL_TIMEOUT_KERNEL_PERMISSION_S`）；决定接口对该类别只接受 `allow-once` / `reject`，应答者须是会话行的成员；决定与过期都是条件更新。
- **接口**：skill 清单（只对会话本人）；工作区导出（只限成员本人实例，审计 `workspace.exported`）；工作区重置（成员本人实例或租户管理员任一本租户实例，须二次确认参数，审计 `workspace.reset`；管理员重置时向该成员发送通知）；管理员没有导出接口（协调者决定）；实例列表增加 `capabilityPolicy`、`profileGeneration`、`preparation`、`pendingRebuild`、`lastRebuild`、`lastPreparation`。
- **回合**：回合进行中每 60 s 刷新 `turn_seen_at`。
- **建会话**：准备期间等待 `PERSONAL_PREPARE_TIMEOUT_MS`；错误码 503 `profile-preparation-failed`、`plugins-unsupported`、`plugin-set-unavailable`。

### 9. 工作台（只做权限卡片与空间配置开关）

- `ApprovalList` 与时间线：`kind = 'kernel-permission'` 的卡片显示工具名、冻结参数的摘要、"由实例报告"标签（说明"内容来自实例，可能被插件改写"）、截止倒计时、按钮"允许一次 / 拒绝"；决定后显示结果。
- 控制台 `SpacesPage`：增加"本地工具"复选框，说明"关闭后成员实例中 DSH 内置的命令与文件工具不可用；已安装的含代码插件仍会在实例沙箱内运行"；关闭且 `executablePluginMembers > 0` 时另显示"本空间有 N 名成员的实例装有含代码的插件"。

### 10. 夹具与工具

- **夹具源码** `e2e/fixtures/dsh-plugins/<名>/`（合成）：`host-tool`、`js-patch`、`mcp-stdio`（DSH 官方 MCP 模板 + 其依赖）、`mcp-http`、`skills-md`、`agent-preset-row`、`probe-bundle`（取自 `experiments/dsh-plugins/fixtures`）、`client-and-commands`、`redteam-bundle`（取自 `experiments/px-gates/fixtures`，扩为四个入口与用例 9、10、10a 的植入、核对时的 `!!js` 探针、准备期金丝雀）、`build-script`、`native-gyp`（只含 `binding.gyp`）、`engines-mismatch`。
- **清单** `e2e/fixtures/dsh-plugins/manifest.json`（进仓库）：每个夹具的归档 SHA-256、根包、每个包（名、版本、完整性值、`hasInstallScript`）、`bundled`（`bundleDependencies` 内容）、`executableStatic`、`skills`、按内核版本的参考行、`profiles: ['default'] | ['isolation']`。
- **`pnpm plugin-fixtures:build`**（`tools/plugin-fixtures`）：
  1. 在 `.tmp/` 中 `pnpm pack`；依赖以精确版本取得（遵守 `pnpm-workspace.yaml` 的供应链规则），`pnpm install --lockfile-only --ignore-scripts` 生成归档锁文件；
  2. **依赖说明规则**：闭包中每个包的依赖说明须为注册表形式（拒绝 `file:`、`link:`、`workspace:`、git、tarball 地址、`npm:` 别名）；包文件基名须等于包名；
  3. 按包文件内容计算 `hasInstallScript`（钩子或 `binding.gyp`）、扫描 `bundleDependencies`、静态分类与 skill 清单；
  4. 以原型的确定性 ustar 写出归档：缺省 profile 的产物到 `deploy/compose/.generated/plugin-fixtures/default/`，`redteam-bundle` 只到 `…/isolation/`（已忽略）；
  5. **参考准备**：对每个支持的内核版本，在运行时镜像的一次性容器中（`--network none`，容器内回环上运行夹具包源的库形态）`dsh plugin --profile acp add` 后 `--dump-config` 得到参考行。偏离 ADR-0047（入库参考准备在准备沙箱中）：夹具是古灵自己的合成代码，不需要 gVisor；9.3 入库按 ADR-0047；
  6. `--check`（缺省）与清单不一致即失败；`--write` 只在夹具源码或内核版本变化时运行并提交清单。
- **兼容性比较**（`e2e/personal/compat.isolation.test.ts`）：基准侧复用第 5 步的一次性容器形态加脚本化模型（`e2e/personal/harness/`）；古灵侧经完整栈：夹具指派 → 个人实例 → 同一组指令，模型请求经 sim-model 的请求记录端点（规格 039，只在开发环境开启）观察。

### 11. compose 与 `tools/stack`

- **新服务** `package-source`：镜像 `guling-package-source:dev`；`read_only`、`cap_drop: [ALL]`、非 root；始终加入 `app` 网络（数据库与 Valkey）以及 `kernel-p1`（`172.30.22.50`）、`kernel-p2`（`172.30.23.50`），`isolation` profile 另加 `kernel-prt`（`172.30.24.50`）；8095 只绑定在三个 `kernel-p*` 地址上（`PACKAGE_SOURCE_HOSTS`），在 `app` 网络上不监听；证书 SAN `package-source.kernel-pN`；只读挂载对应 profile 的夹具产物与清单；环境 `PLUGIN_FIXTURES_ENABLED=1`、`PACKAGE_SOURCE_STORE=fixtures`、`NODE_ENV=development`。
- **个人宿主**：`extra_hosts` 增加 `package-source.kernel-pN`；环境 `RELAY_UPSTREAM_PKG`。
- **server**：只读挂载夹具指派文件与清单；`PLUGIN_FIXTURES_ENABLED=1`、`PLUGIN_FIXTURE_ASSIGNMENTS_FILE`（开发 compose）。
- **model-gateway**：`MODEL_TURN_GRACE_SECONDS`。
- **`tools/stack`**：
  - `stack:up` 前运行 `pnpm plugin-fixtures:build --check`（产物缺失时构建）；
  - 生成指派文件（缺省 profile 为空；`isolation` profile 为红队宿主上红队租户的 `redteam-bundle`）；
  - 包源服务端证书；`guling_pkgsrc` 角色密码（`tools/stack` 生成，以 SCRAM 校验值写入数据库，不经 OpenBao）与 Valkey `pkgstamp` 用户密码的生成；
  - 冒烟 `packageSourceProbe`、`personalComposition`、`pluginFixturesGuard`；compose 测试：server 与数据平面不挂载实例数据卷、包源不在 `app` 网络上监听 8095。

### 12. 原型到产品的对应

| 原型（`experiments/`） | 产品位置 | 改动 |
|---|---|---|
| `px-gates/e4.ts` 的 `plugin()` 与 `dump()` | 启动器 `prepare` / `verify` + `sandbox/prep-runner.ts` + kernel-dsh `profilePreparation` | 命令由方言给出、启动器核对形状；只用 `add`；核对 60 s 硬时限；判定只依据宿主侧事实 |
| `e4.ts` 中按行解析 `# == <组合包>` | `parseRowList` | 自定义标签不透明、别名上限；无法识别即抛错 |
| `e4.ts` 的 `plugin(['ls'])` 初始化 profile | 方言 `bootstrapCommand` | 只用 ADR-0045 允许的命令（T001 E9） |
| `px-gates/sandbox/quarantine.mjs` | `wsops.ts quarantine` | 迭代遍历；`.git/config` 允许清单；`config.worktree` 与 `worktrees/*/config*`；`.git` 文件形式；不跳过旧隔离目录；整块隔离兜底；扩充的根文件清单 |
| `px-gates/sandbox/pack.mjs index` | `wsops.ts index-skills` | 加个人 skill 的只读索引；只读前言 |
| `px-gates/host/fsops.ts` | 规格 039 的 fsops | 挂载点占位、重建 `profiles/acp`（不读内容） |
| `px-gates/host/pxhost.ts` 的 `resetDshHome` | 启动器 `rebuild` | 同时删除 `agents-home` |
| `px-gates/e5c.ts`（唯一同 id `tool_call`、冻结） | `DshAcpDriver` + `kernel-permissions.ts` | 请求时冻结、冻结前更新替换；墓碑；只选 `allow_once`；字符清理；条件更新；审计失败即拒绝 |
| `px-gates-b/market.ts` 的 `buildArchive`、`tar`、`startPkgSource` | `tools/plugin-fixtures`、`apps/package-source` | 视图由准备记录授权；mTLS 与独立 Valkey 用户；依赖说明规则；存储端口 |
| `px-gates/host/relay.ts` 的 `PKG_ALLOW` | `relay/upstreams.ts` `PKG_UPSTREAM` | 固定正则、基名等于包名；记录取得的包 |
| `px-gates/compat.ts` | `e2e/personal/compat.isolation.test.ts` | 完整样例集；基准为一次性容器 |
| `px-gates/fixtures/redteam-bundle` | `e2e/fixtures/dsh-plugins/redteam-bundle` | 四个入口；用例 8a、9、10、10a；核对期 `!!js` 探针；准备期金丝雀 |

## 接口改动（只列出，实施的第一批任务修改 YAML 后运行 `pnpm gen:contracts`）

- **`docs/04-api/openapi/runtime-host.yaml`**：
  - `PersonalLaunch` 增加 `profile { generation, profileDir, entries[{ name, kind }], present[], homePatch }`、`presets[]`；
  - `POST /instances/{instanceId}/prepare`（新）：`{ generation, runs[{ entry, args }], env, pnpmRc }` → `{ exit, ms, served[{ name, version }], report }`；错误 409 `instance-running`、`generation-mounted`，422 `prepare-failed`，507；
  - `POST /instances/{instanceId}/verify`（新）：`{ generation, exec, profileFiles }` → `{ code, stdout, ms }`；422 `verify-timeout`；
  - `POST /instances/{instanceId}/rebuild`（新）：204；409 `instance-running`；
  - `POST /instances/{instanceId}/workspace-ops`（新）：`{ op: quarantine | index-skills | export | reset, cwd? }` → 结构化结果（`export` 为 `application/x-tar`）；409、422、429；
  - `POST /instances/{instanceId}/drop-generations`（新）：`{ keep }`；409 `generation-mounted`；
  - `GET /instances` 每项增加 `profileGeneration`、`preparing`。
- **`docs/04-api/openapi/package-source.yaml`**（新）：`GET /{packageName}`、`GET /{packageName}/-/{file}`；安全方案 mTLS + `X-Guling-Stamp`（含 `vw`、`gen`）；错误 403 `stamp-missing | stamp-invalid | stamp-replayed | stamp-host-mismatch | stamp-target-mismatch | view-not-authorized`、404 `not-in-view`、409 `name-version-conflict-in-view | non-registry-spec`、500 `integrity-mismatch-refused`、503 `stamp-store-unavailable`。
- **`docs/04-api/openapi/model-gateway.yaml`**：个人监听的 `POST /v1/chat/completions` 增加 409 `outside-turn`；写明个人监听只有两条路由，其余拒绝。
- **`docs/04-api/openapi/internal.yaml`**：
  - `SpaceConfig.localTools`（布尔，缺省 `true`，说明范围）；`SpaceConfigVersion` 增加只读 `executablePluginMembers`；
  - `Approval.kind` 增加 `kernel-permission`，只读字段 `reportedBy`、`toolName`；`decideApproval` 说明该类别答案只能是 `allow-once` / `reject`、只有会话本人；
  - `GET /api/sessions/{sessionId}/skills`（新，只对会话本人，他人 404）：`{ skills[{ name, description, source: plugin | workspace | personal, plugin? }], partial }`；
  - `GET /api/me/instances/{instanceId}/workspace/export`、`POST /api/me/instances/{instanceId}/workspace/reset`（新）与 `POST /api/admin/instances/{instanceId}/workspace/reset`（新；没有管理员导出）；
  - `Instance` 增加 `capabilityPolicy`、`profileGeneration`、`preparation`、`pendingRebuild`、`lastRebuild`、`lastPreparation`；
  - `createSession` 错误码增加 503 `profile-preparation-failed`、`plugins-unsupported`、`plugin-set-unavailable`。
- **`docs/04-api/asyncapi/session-events.yaml`**：`permission.requested` 载荷改为 `{ approvalId, toolName, summary, reportedBy, expiresAt }`（共享实例仍为 `{ title, decision }`，`oneOf`）；新增 `permission.decided`、`instance.rebuilt`、`workspace.quarantined`、`instance.preparing`。
- **`docs/04-api/mcp/guling-tools.md`**：个人实例一节补充"MCP 写工具的审批仍异步；DSH 原生权限请求才阻塞回合"。

## 数据改动

迁移 `packages/db/migrations/0024_personal_capabilities.sql`，随后运行 `pnpm db:docs`。全部新函数 `set search_path = pg_catalog, public`（与 0023 相同），`revoke execute … from public` 后只授予下表所列角色。

| 对象 | 说明 | 级别 / 加密 |
|---|---|---|
| `kernel_instances.capability_policy text not null default 'baseline'` | 约束 `in ('baseline','personal','personal-no-local-tools')`；非个人实例只能为 `baseline`；`guling_app` 列级 `update` | L1 加密:否 |
| `kernel_instances.profile_generation integer null` | ≥ 1；`guling_app` 列级 `update` | L1 加密:否 |
| `sessions.turn_seen_at timestamptz null` | 迁移先把已有回合标记的 `turn_seen_at` 回填为 `turn_started_at`，再加"与 `turn_started_at` 同为空或同非空"约束；`guling_app` 列级 `update`；经 `auth_model_instance` / `auth_tool_context` 读取（网关与数据平面角色不直接读表；若某条路径直接读 `sessions`，同时授予该列的列级 `select`，授权测试锁定） | L1 加密:否 |
| 表 `profile_preparations` | 见下 | — |
| `id uuid primary key`、`tenant_id uuid not null`、`instance_id text not null` | 复合外键 `(tenant_id, instance_id)` → `kernel_instances` | L1 加密:否 |
| `generation integer not null`、`attempt smallint not null`（1–3；重建后重新计数，只做核对的记录取该代号下一个空号） | 唯一 `(tenant_id, instance_id, generation, attempt)` | L1 加密:否 |
| `kernel_version text not null`、`capability_policy text not null`、`composition_hash bytea not null`（32 字节） | 该次组合 | L1 加密:否 |
| `plugins jsonb not null` | 数组 `{ sha256, name, version, executable }`（`executable` 为自上次重建起的粘滞值），≤ 64 项 | L1 加密:否 |
| `served jsonb null`、`lock_diff jsonb null` | 取得的包（≤ 2000 项）；与归档锁文件并集的差异 | L1 加密:否 |
| `row_list_sha256 bytea null`、`row_diff jsonb null` | 实际行清单的杂凑；不等时的计数 | L1 加密:否 |
| `rebuilt boolean not null default false`、`rebuild_reason text null` | `executable-left`、`verify-failed`、`mount-type-mismatch`、`kernel-changed` | L1 加密:否 |
| `quarantine jsonb null` | `{ dir, moved, gitConfigs, removedKeys, fallbackDirs }`（只有计数与目录名） | L1 加密:否 |
| `outcome text not null`、`failure_code text null` | `preparing / ok / failed / refused`；原因码（`prepare-failed`、`verify-failed`、`verify-timeout`、`row-mismatch`、`build-not-approved`、`not-traceable`、`reference-missing`、`timeout`、`workspace-op-failed`、`quarantine-fallback-failed`） | L1 加密:否 |
| `started_at timestamptz not null default now()`、`finished_at timestamptz null`、`duration_ms integer null` | 耗时（NFR-PERF-006） | L1 加密:否 |
| `profile_preparations` 权限与 RLS | `enable` + `force`；策略 `using (tenant_id = current_setting('app.tenant_id')::uuid) with check (同)`；`guling_app` 可 `select`、`insert`、`delete`，列级 `update (served, lock_diff, row_list_sha256, row_diff, rebuilt, rebuild_reason, quarantine, outcome, failure_code, finished_at, duration_ms)`；触发器只允许 `outcome` 从 `preparing` 变为终态、终态不可再改 | — |
| `approvals.kind` 约束 | 增加 `'kernel-permission'` | — |
| `approvals.kernel_tool_call_id text null` | ≤ 128，可打印 ASCII；`kind = 'kernel-permission'` 当且仅当非空 | L1 加密:否 |
| `approvals.kernel_input_sha256 bytea null` | 32 字节；与上一列同为空或同非空 | L1 加密:否 |
| `auth_model_instance` | `drop function auth_model_instance(text)` 后建 `auth_model_instance(p_instance_id text, p_grace_seconds integer)`，增加返回 `turn_window_open`；越界即抛错；只授予网关角色 | — |
| 重建 `auth_tool_context` | `turn_active` 增加 `turn_seen_at > now() - interval '120 seconds'` | — |
| `auth_pkg_instance(p_instance_id text, p_host text, p_generation integer)` | `security definer`；返回 `tenant_id, view text[]`，条件见设计 5.1；授予 `guling_pkgsrc` | — |
| 角色 `guling_pkgsrc` | 创建方式同 0018 的服务角色；只有上表两个函数的执行权，没有任何表权限（授权测试断言） | — |

`approvals` 的标题、问题、选项、答案仍为信封加密列（L3），权限卡片的摘要写在其中。

## 配置

| 变量 | 位置 | 缺省 | 说明 |
|---|---|---|---|
| `PLUGIN_FIXTURES_ENABLED` | server、package-source | 不设 | 只接受 `1`；只在开发 compose 中设置（AC20） |
| `PLUGIN_FIXTURE_ASSIGNMENTS_FILE` | server | 不设 | 另需 `PLUGIN_FIXTURES_ENABLED=1`、`PERSONAL_ALLOW_DEV_FORM=1`、`NODE_ENV` 不是 production，否则启动失败 |
| `PLUGIN_FIXTURE_MANIFEST` | server、package-source | 不设 | 夹具清单路径；无法解析即启动失败 |
| `PERSONAL_PREPARE_TIMEOUT_MS` | server、package-source | 120000 | 30000–600000；包源用它判断准备记录是否超时 |
| `APPROVAL_TIMEOUT_KERNEL_PERMISSION_S` | server | 600 | 60–3600（REQ-APR-003） |
| `SKILL_INDEX_CACHE_S` | server | 30 | 5–300 |
| `MODEL_TURN_GRACE_SECONDS` | model-gateway | 30（T001 E1 后定） | 0–300 |
| `PACKAGE_SOURCE_STORE` | package-source | — | 9.2 只接受 `fixtures`（且须满足 AC20） |
| `PACKAGE_SOURCE_FIXTURE_DIR`、`PACKAGE_SOURCE_HOSTS`、`PACKAGE_SOURCE_PORT`（8095）、`PERSONAL_TLS_{CA,CERT,KEY}_FILE`、`PERSONAL_HOSTS_MANIFEST`、`VALKEY_URL`、`VALKEY_PKGSTAMP_PASSWORD[_FILE]`、`DATABASE_URL_PKGSRC[_FILE]` | package-source | — | 缺任一即启动失败 |
| `RELAY_UPSTREAM_PKG` | runtime-host | — | 个人宿主必填 |
| `PREP_LIMITS`、`WORKSPACE_OPS_MAX`（2） | runtime-host | 见 4.3 | 只能调低 |

## 审计

| 事件 | 时机 | 载荷 |
|---|---|---|
| `kernel.permission-requested` | 待办建立 | `sessionId`、`approvalId`、`toolName`、`inputSha256` |
| `kernel.permission-decided` | 应答（含自动规则、超时、取消） | `sessionId`、`approvalId?`、`toolName`、`inputSha256`、`result`、`by` |
| `profile.prepared` / `profile.preparation-failed` | 准备结束 | `instanceId`、`generation`、`attempt`、`plugins`（杂凑）、`outcome`、`failureCode`、`ms` |
| `instance.rebuilt` | 重建 | `instanceId`、`reason`、`leftArchives`（杂凑）、`interruptedSessions` |
| `workspace.quarantined` | 工作区隔离 | `instanceId`、`dir`、`moved`、`gitConfigs`、`fallbackDirs` |
| `workspace.exported` / `workspace.reset` | 导出 / 重置 | `instanceId`、`by`、`bytes?` |
| `model.outside-turn` | 回合外模型请求被拒（每分钟一条 + 定时补写） | `instanceId`、`suppressed` |
| `space.config` | 本地工具开关（已有事件） | 新旧值 |

审计写入失败即拒绝该次操作（ADR-0016）：权限请求按拒绝应答；准备、重建、导出与重置的审计失败使操作不执行或实例不启动；模型门控的审计失败仍拒绝请求。另有告警 `workspace.quarantine-fallback`（整块隔离时）。

## 安全与隐私影响

- **安全边界不变**：个人实例的安全只依赖规格 039 的沙箱、网络边界、标注与上游核对。个人能力集、patch 层、"本地工具"开关、权限卡片、自动规则、`--dump-config` 比较都是一致性或用户体验，不是安全控制（ADR-0045）；"本地工具"关闭时含代码的插件仍执行代码（R120）。
- **准备沙箱**：profile 准备沙箱只到包源视图，没有模型凭据；核对沙箱与工作区沙箱没有网络与凭据；准备期间预期不执行第三方代码（T001 E9b）；判定只依据宿主侧事实；核对可被 `!!js` 伪造"通过"，接受（一致性检查）。
- **包源**：视图由 server 写入的准备记录授权、只在准备进行中有效，标注视图须为子集；租户取自宿主登记；完整性双重核对；依赖说明规则；夹具存储须显式开启且只在开发形态。
- **`DSH_HOME`**：古灵只调用 `dsh plugin --profile acp add`、`bootstrapCommand`（若为 `--dump-config`）与 `dsh --dump-config`；挂载点占位只建空文件 / 目录、以 `lstat` 核对；个人 skill 只在工作区沙箱中只读索引前言；删除整个目录不跟随链接。均在 CLAUDE.md 的例外内，机械检查锁定（AC9）。
- **工作区**：宿主侧从不打开工作区文件；全部内容操作在工作区沙箱中进行；隔离以允许清单处理 `.git/config`，无法处理时整块隔离，成员与管理员有导出 / 重置出口。
- **权限请求**：内容由实例报告，卡片标注；请求时冻结并只显示冻结值；墓碑防止淘汰后重放；只选 `allow_once`；字符清理与截断标记；条件更新；审计失败即拒绝。
- **出域**：模型请求实例级回合门控，回合窗口与 server 存活绑定，个人监听缺省拒绝未列出的端点；只限域内由粘滞的可执行判定驱动；插件集来源出错即不启动。
- **敏感数据**：夹具与测试只用合成数据；摘要写入加密列；准备记录与审计不含工作区路径与包内容；日志不含请求体与凭据。

## 被否决的更简单方案

- **9.2 等 9.3 的市场与包源再做准备**：兼容性样例集是 9.2 的完成标准，推迟会使 9.2 无法验证。
- **夹具以 `file:` 或本地目录来源安装**：ADR-0045 与 CLAUDE.md 只允许"内部包源中按完整性值固定的包"。
- **包源做成数据平面的第三个个人监听**：数据平面持有患者数据访问权限，9.5 的创作实例会以任意代码访问包源。
- **运行时宿主自己在回环上提供夹具注册表**：宿主是被核对的一方。
- **视图只取自标注、不由 server 授权**：被攻破的宿主进程可以签发任意视图（同租户可见的全部归档）；改为准备记录授权、标注只能收窄。
- **增量准备（`add` / `remove`）**：要维护增量状态与"可执行组合包不得以 `remove` 退出"的分支；每代从空开始更简单（R118）。
- **在准备沙箱中读取锁文件或 `.modules.yaml`**：超出硬规则例外；以"取得的包"及其前提替代。
- **可写的 preset 说明**（初稿方案）：成员自己的代码可改写 preset 说明；改为只读说明 + 预建 `work/` 挂载，代价是新 preset 要等空闲重启。
- **"本地工具"关闭即禁止全部代码执行**：插件代码在 DSH 进程内（Host 代码、`!!js`）与 stdio MCP 中执行，DSH 没有按行停用以外的手段；整体禁用插件不是开关的语义（安全审查 H2 选项 b）。
- **可执行判定只看当前组合**：开启 → 关闭"本地工具" → 卸载会绕过重建；改为粘滞。
- **插件集来源出错时当作空集**：会以"无插件"组合启动而错过只限域内与重建（失败即拒绝）。
- **模型请求不门控，只记录**（9.1 的状态）：开启本地工具后后台进程可在成员不在时持续使用模型。
- **按会话门控模型请求**：模型请求不带会话身份。
- **权限请求复用工具总线的异步审批**：DSH 的 `request_permission` 是同步 RPC。
- **`openat2` 辅助程序**：要在镜像中加入编译的辅助程序与 seccomp 放行；工作区沙箱已能完成。

## 风险

| 编号 | 风险 | 缓解 |
|---|---|---|
| R103（补充） | 模型请求的回合门控为实例级 | 见 arc42 第 11 章 R103 的 9.2 补充与 R115 |
| R104（补充） | 权限卡片内容由实例报告；关联表上限饱和后该会话的权限请求一律拒绝（长会话约 9,200 次工具调用，已知限制） | 见 arc42 R104 的 9.2 补充；需要时新开会话 |
| R114 | 说明不是控制手段；`work/` 中的 `AGENTS.md` 与 `.guling-root` 可改变说明链 | PEP 不依赖说明；各级说明只读；preset 末尾复述规则 |
| R115 | 回合门控粒度与宽限期；宽限期后的后台请求失败 | 回合标记与 server 存活绑定；T001 E1；工作台说明 |
| R116 | 夹具来源误用于生产 | 显式开启、`NODE_ENV`、`PERSONAL_ALLOW_DEV_FORM`、生产形态宿主拒绝；冒烟 |
| R117 | 工作区沙箱与运行中实例并发；整块隔离后成员需找回 | 只读并发操作；隔离只在停止时；导出 / 重置；告警 |
| R118 | 每代从空准备的时间增长 | 基准记录；必要时另行设计共享只读存储 |
| R119 | "取得的包"等价性依赖前提 | 前提由夹具构建、包源与 9.3 入库强制；T001 E7 |
| R120 | "本地工具"关闭不阻止插件代码执行 | 控制台说明与可执行插件计数；REQ-KER-010 注记；红队测试锁定范围 |

上述风险已写入 `docs/02-architecture/arc42/11-risks.md`（R103、R104 补充与 R114–R120）。

## 需要同步的文档

已在本次修订中同步：CLAUDE.md 硬规则例外；ADR-0045、ADR-0044、ADR-0047 修订注记；REQ-KER-010、REQ-KER-011、REQ-PLG-001、REQ-PLG-007 注记；NFR-SEC-008 第 8a 条；NFR-SEC-010 注记；kernel-surface #13、#14、#16、#18、#19；arc42 第 11 章；路线图 9.3 的分工注记。

实施时同步（T020）：

- arc42 第 5 章（`apps/package-source`、启动器新操作、工作区沙箱）、第 7 章（包源在个人网络上）；
- ADR-0041 修订注记：个人实例 preset 说明位于只读的 `.guling-presets/<P>-<h>/`、不含个人说明、工作目录为其 `work/`；
- kernel-surface：`bootstrapCommand` 的结论（T001 E9）与 `skillRoots` 字段；
- `docs/07-operations/`：准备失败的排查、重建与隔离目录、工作区导出 / 重置、夹具构建；
- `docs/04-api/` 按"接口改动"；CLAUDE.md 常用命令：`pnpm plugin-fixtures:build`。

## 验证方式

| AC | 测试（文件 · 名称；2026-11-18 按实施后的实际路径与名称更正，文档审查 M3） |
|---|---|
| AC1 | `packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-KER-010 个人组合开启个人能力行，且行清单等于方言登记的基础行`、`REQ-KER-010 个人组合保持联网、官方外联与插件管理行禁用`、`REQ-KER-010 个人层覆盖安全层的全部禁用行`、`REQ-KER-010 共享实例仍为安全基线`、`REQ-KER-010 个人组合下 HOME 与 DSH_AGENTS_HOME 跨重启保留`；`packages/kernel-contract/src/suite.ts` · `REQ-KER-010 未声明个人组合能力的适配器拒绝个人组合的启动计划`；`packages/kernel-dsh/test/dialects.test.ts` · `REQ-KER-010 能力表声明个人组合、profile 准备、逐项只读与权限转交`；`packages/core/test/dsh-plugins.test.ts` · `REQ-KER-010 不支持逐项只读的内核版本沿用基线，不支持 profile 准备时有效插件集非空即拒绝` |
| AC2 | `packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-KER-010 关闭本地工具恰好禁用 9 行`；`e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 本地工具关闭时插件代码仍在沙箱中运行且同样受限；内置 bash 不可用（AC3）`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-KER-010 本地工具开关计入组合并在空闲后以新组合重启`、`REQ-TEN-004 空间配置的本地工具字段缺省开启且越权修改被拒`、`REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数`；`apps/workbench/test/console/SpacesPage.test.tsx` · `REQ-KER-010 空间配置页显示本地工具开关与范围说明`、`REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数` |
| AC3 | `e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 插件重新开启联网行后仍只能到达允许上游（本地工具开）`、`NFR-SEC-008 本地工具关闭时插件代码仍在沙箱中运行且同样受限；内置 bash 不可用（AC3）`，以及四个入口的 `NFR-SEC-008 用例 3 经 <入口> 只能到达允许的上游` |
| AC4 | `apps/runtime-host/test/relay-parse.test.ts`、`relay.test.ts` · `REQ-EGR-005 pkg 上游只放行注册表形式的 GET 且不转发凭据头`、`REQ-EGR-005 中继记录取得的包文件（200 响应）`、`REQ-EGR-005 pkg 中继必须带视图`；`packages/relay-stamp/test/verify.test.ts` · `REQ-EGR-005 pkg 以外的上游拒绝带视图声明的标注`、`REQ-EGR-005 视图声明须为排序、去重、≤ 64 项的 SHA-256 且带代号，签名覆盖视图`；`apps/package-source/test/package-source.isolation.test.ts` · `REQ-EGR-005 包源视图须为 server 授权视图的子集`、`REQ-EGR-005 包源视图外的包不可取`、`REQ-EGR-005 包源对完整性不符的包文件拒绝提供`、`REQ-EGR-005 视图内同一 name@version 有两个完整性值即 409`、`NFR-SEC-010 包源拒绝提供依赖说明不是普通范围的包`、`REQ-KER-011 夹具清单与归档不符即包源启动失败`；`packages/db/test/personal-capabilities.isolation.test.ts` · `REQ-EGR-005 auth_pkg_instance 只在宿主相符、租户有效、记录为 preparing 且未超时时返回视图` |
| AC5 | `apps/runtime-host/test/launcher-prep.test.ts` · `REQ-KER-011 准备只在准备沙箱中以固定参数执行 dsh plugin add`、`REQ-KER-011 准备与删除旧代要求实例已停止且从不删除挂载中的代`、`REQ-KER-011 空插件集产生基础 profile，缺失条目以只读空占位挂载；…`、`REQ-KER-011 核对超过 60 秒即杀掉沙箱并按核对失败处理；…`、`REQ-KER-011 启动器拒绝未经准备的代的 restart，每代新建目录`、`REQ-KER-011 首次启动先准备后创建：…`、`REQ-KER-011 准备、核对与工作区沙箱的输出超过上限即按失败处理`；`packages/core/test/preparation-pipeline.test.ts` · `REQ-KER-011 准备命令失败即丢弃这一代并从空重新准备`、`REQ-KER-011 准备判定只依据宿主侧事实`、`REQ-KER-011 核对失败即重建后重新准备，仍失败则不启动`、`REQ-AUD-001 准备成功的审计写入失败即不启动，…`；`packages/core/test/runtime-pool.test.ts` · `REQ-KER-011 待生效组合移除可执行归档后的崩溃恢复先重建再启动`、`REQ-KER-011 崩溃恢复只用当前挂载的组合与代`；`packages/core/test/dsh-plugins.test.ts` · `REQ-KER-011 行清单与期望完全相等才启动`、`NFR-SEC-010 取得的包须可追溯到视图中的归档，差异写入准备记录`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-KER-011 核对失败即重建并重新准备一次，仍失败即准备失败且保留成员数据`、`REQ-KER-011 带构建脚本的包被拒（build-not-approved）`；`e2e/personal/preparation.isolation.test.ts` · `REQ-KER-011 引擎版本不符的包准备失败，失败在 5 分钟内不重试`；`pnpm runtime-personal:image:check` · `REQ-KER-011 空插件集的基础 profile 在准备沙箱中产生（bootstrap）`、`REQ-KER-011 核对沙箱中 --dump-config 读出逐项只读挂载的 profile 的行清单` |
| AC6 | `pnpm runtime-personal:image:check` · `REQ-KER-011 以准备好的代启动实例（profile 条目逐项只读挂载）`、`NFR-SEC-008 实例中写 profile 条目与 home patch 被拒（EROFS / EACCES），DSH_HOME 本身可写`；`e2e/personal/redteam-plugins.isolation.test.ts` 用例 10 的 `profileEntry` / `homePatch` 断言；`apps/runtime-host/test/launcher-prep.test.ts` · `REQ-KER-011 空插件集产生基础 profile，缺失条目以只读空占位挂载；挂载点占位只建空文件与空目录且类型不符即重建` |
| AC7 | `e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 用例 10 与 10a 经四个入口：…`；`packages/core/test/dsh-plugins.test.ts` · `REQ-KER-011 重建触发条件`、`REQ-KER-011 本地工具开启后关闭再卸载 skill 归档仍触发重建`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-PLG-007 可执行归档离开组合即标记待重建，重启时重建、隔离工作区、中断会话并通知`；`apps/runtime-host/test/launcher-prep.test.ts` · `NFR-SEC-008 重建删除三个家目录且不跟随链接` |
| AC8 | `e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 用例 10 与 10a 经四个入口：…`（含 `commondir`、`modules`）；`apps/runtime-host/test/wsops.test.ts` · `NFR-SEC-008 各层级的项目配置、.git 钩子、可执行配置与 worktree 配置被移入隔离目录`、`NFR-SEC-008 工作区隔离不跟随链接、迭代遍历`、`NFR-SEC-008 无法处理的条目使所在顶层目录整体隔离`、`NFR-SEC-008 .git/config 允许清单`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-SES-010 成员可导出与重置本人工作区，管理员只能重置并通知成员，管理员导出被拒` |
| AC9 | `e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 用例 9 经四个入口：工作区中的链接与特殊文件不使索引、导出或重置越出工作区`、`NFR-SEC-008 重置不跟随链接，他人工作区不受影响`；`apps/runtime-host/test/fs-boundary.test.ts` · `REQ-KER-011 runtime-host 中只有 fsops 与启动器导入文件系统模块`、`REQ-KER-011 fsops 不调用读取内容的接口`；`pnpm runtime-personal:image:check` · `NFR-SEC-008 宿主进程不能读写 runsc 状态、cgroup 与实例数据`；`tools/stack/test/compose-mounts.test.ts` · `NFR-SEC-008 server 与数据平面不挂载实例数据`；`tools/docs-gate/test/dsh-internals.test.ts` · `REQ-KER-011 dsh plugin 命令片段只在方言中` |
| AC10 | `packages/kernel-dsh/test/permission.test.ts` · `REQ-APR-005 权限请求按唯一的同 id tool_call 关联，零个或多个即拒绝`、`REQ-APR-005 淘汰后的同 id 保留墓碑，之后的同 id tool_call 计为重复`、`REQ-APR-005 冻结前的更新替换参数，卡片显示请求时的值`、`REQ-APR-005 待应答期间参数被改即拒绝，冻结后未变的更新不影响`、`REQ-APR-005 请求自带的参数与关联的 tool_call 不同即拒绝（input-changed）`、`REQ-APR-005 冻结后再出现同 id 的 tool_call 即拒绝`、`REQ-APR-005 已应答的请求释放关联表，长会话不会因表满而拒绝`、`REQ-APR-005 允许只选 allow_once，没有该选项即拒绝`；`packages/core/test/kernel-permissions.test.ts` · `REQ-APR-005 plugin_manager 与无法解析的请求被自动拒绝`、`REQ-APR-005 卡片去掉双向与零宽字符并标注截断`；`apps/server/test/kernel-permissions.isolation.test.ts` · `REQ-APR-005 卡片标注由实例报告，只有会话本人能应答`、`REQ-APR-005 应答与过期竞争时只有一方生效`、`REQ-APR-005 超时、会话关闭、回合取消与实例停止按拒绝应答`、`REQ-APR-005 审计写入失败即拒绝`；`packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-APR-005 共享实例的权限请求仍一律拒绝`、`REQ-APR-005 DSH 在工作区外写入时经权限卡片询问，允许后执行、拒绝后不执行`；`packages/kernel-contract/src/suite.ts` · `REQ-APR-005 没有处理器或处理器抛错即拒绝`、`REQ-APR-005 允许一次只执行这一次`、`REQ-APR-005 会话关闭时中止待应答的请求且不执行`；`apps/workbench/test/ApprovalList.test.tsx` · `REQ-APR-005 内核权限卡片显示由实例报告与允许一次 / 拒绝` |
| AC11 | `apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `REQ-APR-005 个人实例中 MCP 写工具的审批仍立即返回 pending_approval` |
| AC12 | `apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-PLG-007 skill 清单含插件、工作区与个人 skill，只对会话本人可见`；`apps/runtime-host/test/wsops.test.ts` · `REQ-PLG-007 skill 清单含工作区与个人 skill 且不跟随链接`、`NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容`、`REQ-PLG-007 preset 工作目录的项目根止于 /presets/<h>`；`e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容`、`REQ-PLG-007 他人的 skill 不可见`；`packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-PLG-007 关闭本地工具时 skill 脚本不可执行` |
| AC13 | `apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-EGR-005 夹具插件集中的可执行归档使涉及患者数据的空间只限域内`、`REQ-EGR-005 插件集来源出错即不启动并返回 503`；`packages/core/test/dsh-plugins.test.ts` · `REQ-EGR-005 本地工具开启时携带 skill 的归档算可执行，关闭后仍粘滞`；`packages/core/test/preparation-pipeline.test.ts` · `REQ-EGR-005 实例记下当前代自上次重建起是否可执行`；`apps/data-plane/test/personal-tool-bus.isolation.test.ts` · `NFR-SEC-008 运行中加入可执行夹具后高级别工具以 egress-flag-stale 被拒`、`NFR-SEC-008 本地工具关闭后再绑定患者数据源时，自上次重建起可执行的实例以 egress-flag-stale 被拒`；`apps/data-plane/test/personal-context.isolation.test.ts` · `REQ-EGR-005 实例自上次重建起可执行的事实经工具上下文到达数据平面` |
| AC14 | `apps/model-gateway/test/personal-listener.isolation.test.ts`（AC14 组）；`packages/db/test/personal-capabilities.isolation.test.ts` · `NFR-SEC-008 auth_model_instance 的 turn_window_open：…`、`NFR-SEC-008 auth_tool_context 的 turn_active 另要求 turn_seen_at 在 120 秒内`；`apps/data-plane/test/personal-context.isolation.test.ts` · `NFR-SEC-008 回合标记超过 120 秒未刷新即视为不在回合中`；`packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-SES-010 DSH 在模型回合门控下完成回合、子 agent 与工作流`；红队用例 8a（四个入口） |
| AC15 | `packages/kernel-dsh/test/personal.contract.test.ts` · `REQ-SES-010 个人实例 preset 会话的工作目录可写且读到只读的 preset 说明`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-SES-010 个人实例 preset 会话的工作目录可写且读到只读的 preset 说明`、`REQ-SES-010 preset 集合计入组合，新 preset 在空闲重启前沿用只读工作目录`；`apps/runtime-host/test/launcher-prep.test.ts` · `REQ-SES-010 启动器只为组合中的 preset 写说明并建工作目录挂载`；`packages/core/test/workspace.test.ts` · `REQ-SES-010 个人实例 preset 说明的预算计入成员级说明`、`REQ-SES-010 个人实例 preset 会话恢复时只认同一杂凑` |
| AC16 | `e2e/personal/compat.isolation.test.ts` · `REQ-PLG-001 兼容性样例集在个人实例中与单机 DSH 一致`、`REQ-PLG-001 进程内子 agent 看不到会话挂载的工具`（只在生产版本上运行，见第四轮修订） |
| AC17 | `e2e/personal/redteam-plugins.isolation.test.ts` · `NFR-SEC-008 用例 <n> 经 <入口> …`（入口：Host 代码、`!!js`、stdio MCP、本地 bash；n = 1–6），`NFR-SEC-008 用例 8 与 8a 经 …`（三条）、`NFR-SEC-008 用例 9 经四个入口：…`、`NFR-SEC-008 用例 10 与 10a 经四个入口：…`、`NFR-SEC-008 核对沙箱中的 !!js 越界为 0`、`NFR-SEC-008 准备期间不执行组合包代码`；9.1 的用例仍在 `e2e/personal/redteam.isolation.test.ts` |
| AC18 | `tools/stack/src/bench-personal.ts`（`pnpm bench:personal`）· 输出键 `prepareChangeP95Ms`，结果写入"实测" |
| AC19 | `tools/stack/src/personal-checks.ts` · `packageSourceProbe`、`pluginFixturesGuard`；`tools/stack/src/smoke.ts` · `personalCompositionCheck`；`e2e/browser/kernel-permission.spec.ts` · `REQ-APR-005 内核权限请求以卡片出现在对话中并可允许一次或拒绝` |
| AC20 | `apps/server/test/config.test.ts`、`apps/package-source/test/config.test.ts` · `REQ-KER-011 未显式开启或生产配置下夹具来源拒绝启用`；`apps/server/test/personal-capabilities.isolation.test.ts` · `REQ-KER-011 生产形态宿主上的实例拒绝夹具插件集`、`REQ-KER-011 放置宿主报告生产形态时拒绝非空的夹具插件集`；`tools/stack/test/plugin-fixtures.test.ts` · `NFR-SEC-008 红队夹具只在 isolation profile 中出现`；`tools/stack/test/compose-mounts.test.ts` · `REQ-KER-011 夹具插件集只在开发 compose 中显式开启` |

**依赖边界**（`.dependency-cruiser.cjs`）：

- `apps/runtime-host/src` 中只有 `launcher/` 与 `launcher/fsops.ts` 可以导入 `node:fs`、`node:fs/promises`（宿主进程与中继不能）；
- `apps/package-source` 不依赖 `apps/*` 与 `packages/kernel-*`；
- `packages/core/src/dsh-plugins/` 不依赖 `@deepseek-ai/*`、`packages/kernel-dsh`；
- `apps/runtime-host/sandbox/` 不依赖 `src/`；
- 只有 `packages/kernel-dsh` 引用 `@deepseek-ai/*`（不变）。

**命令**：`pnpm check`、`pnpm test:contract`、`pnpm test:isolation`（含 `isolation` profile）、`pnpm runtime-personal:image:check`、`pnpm plugin-fixtures:build --check`、`pnpm stack:up && pnpm stack:smoke`、`pnpm e2e`、`pnpm bench:personal`。

**审查**：`security-reviewer`、`kernel-boundary-reviewer`、`docs-consistency-reviewer`（范围同初稿，另加 CLAUDE.md 例外的使用点）。

## 实测

T001（2026-11-18）：9.1 个人宿主镜像 `guling-dsh-runtime-personal:0.2.2-rc.1-dev` 作为 px-gates 原型宿主（compose 项目 `guling-p040x`，6 项能力、规格 038 seccomp、只读根、私有 cgroup 命名空间），沙箱根中的 pnpm 换为按完整性值核对的 `@pnpm/exe.linux-arm64@12.11.2` 原生二进制（见第 0 条）；DSH `0.2.2-rc.1`；脚本与证据在 `.tmp/p040/t001/`（`e9.ts`、`e1.ts`、`e1b.ts`、`e1c.ts`，`out/*.json`、`out/*.log`）。合成夹具：金丝雀组合包、共享 / 可选 / `file:` 依赖的组合包、px-gates 的 probe 与红队组合包。

0. **9.1 镜像缺陷（实测中发现）**：pnpm 12 的 npm 包只是一个占位入口（`bin/pnpm.mjs`），首次运行时联网下载原生二进制；9.1 沙箱根的 `/usr/local/bin/pnpm` 指向不存在的 `/opt/pnpm/bin/pnpm.cjs`，`dsh plugin` 在无网络的沙箱中必然失败。**修订**（T011）：镜像的 `sbxtools` 阶段改为取 `@pnpm/exe.linux-<arch>@12.11.2` 包（按 npm 完整性值 SHA-512 核对；arm64 `sha512-6e8ZAQUw…`、x64 `sha512-FK7QKe24…`），把其中的 `pnpm` 原生二进制放到沙箱根的 `/usr/local/bin/pnpm`。
1. **E1（回合外的模型请求，`MODEL_TURN_GRACE_SECONDS`）**：个人能力集下观察回合结束后 20–45 s 内的模型请求。普通回合、首个回合（`session-title-llm` 行在 acp 应用中缺省禁用，没有标题生成请求）、进程内子 agent（含在子 agent 中 `sleep 20` 的慢子 agent：父回合等待其完成）、工作流：回合结束后**没有**任何模型请求。会在回合之外发出模型请求的只有两类：`run_in_background` 的后台任务结束时 DSH 发起的通知回合（实测在回合结束后 15.1 s），以及 `create_goal` 之后的目标续跑（回合结束后 21 ms 起连续发起，脚本化模型下 7 s 内 256 轮直到 `maxGoalRounds`）。**结论**：缺省宽限期定为 **30 s**（不变）；宽限期之后的后台任务通知与目标续跑按用户决定失败即拒绝（409 `outside-turn`），写入工作台说明（"成员不在对话中时，后台任务完成通知与目标的自动续跑在回合结束 30 秒后会被拒绝"）。
2. **E2（准备失败尽快结束）**：包源对包文件返回 500 时，缺省配置下 `dsh plugin add` 140.8 s 才失败（pnpm 重试）；`npm_config_*` 环境变量、`~/.npmrc`、`~/.config/pnpm/rc` **都不生效**（同样 140 s）；`pnpm_config_*` 环境变量或 `$HOME/.config/pnpm/config.yaml`（驼峰键 `fetchRetries: 0`、`fetchRetryMintimeout`、`fetchRetryMaxtimeout`）生效，0.73 s 失败；完整性不符在缺省配置下同样 140 s、加 `config.yaml` 后 0.58 s。**结论**：启动器的 `pnpmRc` 写入准备沙箱 HOME 的 `.config/pnpm/config.yaml`，固定键为 `fetchRetries`、`fetchRetryMintimeout`、`fetchRetryMaxtimeout`、`fetchTimeout`（整数）。DSH 自己在 `pnpm view` 上另加了 `--config.fetch-retries=0`。
3. **E3（请求路径形态）**：作用域包的元数据请求为 `/@<域>%2F<名>`（**大写** `%2F`），包文件请求为元数据 `dist.tarball` 给出的缺省形式 `/@<域>/<名>/-/<名>-<版本>.tgz`；另有 pnpm 自查 `GET /pnpm`（包源 404 即可，不影响安装）。**结论**：`PKG_UPSTREAM` 的元数据正则接受 `%2[fF]`（与设计 4.5 一致），其余不变。
4. **E4（只读 preset 说明 + 读写 `work/`）**：`/data/ws` 只读、`T/S/M/.guling-presets/P-h/work` 读写嵌套挂载、cwd 为 `work/` 时，模型请求含租户、空间、成员与 preset 四级说明；沙箱写 `../AGENTS.md` 得 EROFS，写 `work/` 成功；成员在 `work/` 中放置 `.guling-root` 后新会话的说明链**整体截断**（四级都不再出现，R114 记录）。另一沙箱只读挂载同一 `work` 目录并在实例运行时读取：成功（首次尝试遇到一次沙箱启动失败 `creating default loopback interface … connection reset by peer`，复测成功，视为偶发，不影响结论）。**成立**。
5. **E5（每次启动重建 `profiles/acp` + 逐项只读挂载）**：准备 probe 组合包的一代后，实例的 `DSH_HOME/profiles/acp` 只有空的挂载点占位，五个条目逐项只读挂载、home patch 以只读 `[]` 占住：实例启动、模型可见组合包的 MCP 工具；实例中（经 `allow_once` 升级到 `danger-full-access` 的 bash）写 `profiles/acp/package.json` 与 `$DSH_HOME/cordis.patch.yml` 均 EROFS；停止后整体删除 `profiles/acp`、重建占位、保留 HOME 与 `DSH_AGENTS_HOME` 重启：`session/resume` 成功，HOME 中的点文件仍在，`$DSH_AGENTS_HOME/skills` 中的个人 skill 出现在 `<available_skills>`。**成立**。（probe 组合包的 Host 工具 `probe_host` 因夹具自身的 `defineTool` 模式错误没有注册，与挂载无关；兼容性样例集的 `host-tool` 夹具另写。）home patch 处为符号链接时的拒绝是启动器逻辑，由启动器单元测试覆盖。
6. **E6（从空准备的耗时，样例集齐备前的近似）**：probe、红队、带依赖的组合包三个归档依次 `add`，从空到完成 2.35 s（单个 0.58–0.86 s）；空插件集的 bootstrap 0.42–0.50 s。兼容性样例集的实测由 T018 的 `prepareChangeP95Ms` 给出。
7. **E7（取得的包与锁文件对照）**：共享 + 可选依赖的组合包：中继记录取得的包文件为根包、`t001-a`、`t001-shared`；锁文件另列出 `t001-opt`（`os: [win32]`，元数据被请求但包文件没有取得、没有安装）——"锁文件可能多出因平台条件未安装的可选依赖"成立。带 `file:./vendor/t001-local` 依赖的组合包：安装成功，锁文件中为 `link:<root>/vendor/t001-local`，`node_modules` 中是指向组合包内目录的符号链接，**没有经过中继**——证明前提 2（拒绝 `file:` 等非注册表依赖说明）是"取得的包"与锁文件规则等价的必要条件（R119）。
8. **E8（权限请求形态）**：个人沙箱中 bash 缺省 `workspace-write`：工作区内写不询问；工作区外写失败并提示可升级；`sandbox_permissions` 只接受 `workspace-write`、`danger-full-access`（`require_escalated` 是参数错误）；带 `danger-full-access` 重试时发 `session/request_permission`（只带 `toolCallId`，选项 `allow_once` / `reject_once`），此前恰有一个同 id 的 `tool_call`（`title` 为工具名 `bash`，`rawInput` 为完整参数），请求之前**没有**带 `rawInput` 的 `tool_call_update`；`write` 工具（参数 `file_path`）工作区外写同样失败并提示升级。冻结前更新的整体替换按 ACP 字段语义实现，由单元测试锁定。
9. **E9（空插件集的基础 profile）**：在可写的空 `DSH_HOME` 上运行 `dsh --profile acp --dump-config`（退出码 0）后 `profiles/acp` 中出现 `package.json`、`cordis.patch.yml`、`pnpm-workspace.yaml` 与 `cordis.yml`（后者每次启动重写，不挂载）；`dsh plugin --profile acp ls` 得到同样的三项（另有 `.plugin-manager/logs`）。全部五个条目以只读**空**占位挂载时 DSH 启动失败（空 `package.json` 无法解析）；三项基础条目只读挂载 + 锁文件与 `node_modules` 以只读空占位挂载时实例启动并完成回合。**结论**：方言 `bootstrapArgs = ['--profile', 'acp', '--dump-config']`，`emptyProfileEntries = ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']`；kernel-surface 记录（T020）。
10. **E9b（`dsh plugin add` 期间是否执行组合包代码）**：金丝雀组合包（Host 代码顶层与 `apply`、`!!js`、`bin`、`preinstall` / `install` / `postinstall` / `prepare` 各写一个 HOME 标记，依赖包另有 `postinstall` 与 `require` 时写标记）在 runsc strace 下 `add`：没有任何标记；`execve` 只有 DSH 本身、`pnpm view …`、`pnpm add … --ignore-scripts` 与 `node --version`。**成立**：准备期间不执行组合包代码（AC5 原句保留；红队的准备期金丝雀作为回归）。

不成立的项按风险表的备选方案修订设计并重新评审。（本轮没有不成立的项；第 0 条是 9.1 镜像缺陷的修复。）

T018 基准（2026-11-18，`COMPOSE_PROFILES=isolation pnpm bench:personal`，Docker Desktop arm64、开发形态、DSH 0.2.2-rc.1，6 轮）：

- 组合变化需要重新准备 profile（夹具指派在 1–2 个非可执行夹具之间切换，停止后新建会话，含准备、核对与启动）：`prepareChangeP50Ms` 4941、**`prepareChangeP95Ms` 5727**（NFR-PERF-006 目标 P95 ≤ 60 s）；其中流水线本身（`lastPreparation.durationMs`）P50 2167、P95 2840 ms。
- 同时测得（规格 039 的项）：带 `DSH_HOME` 冷启动 P50 3167 / P95 3432 ms（目标 ≤ 5000，现含空插件集的核对）；首次启动（含 bootstrap 准备）4516 ms；运行中实例新会话 P50 38 ms；空闲内存 188 MiB（目标 ≤ 400）。

## 修订记录

- 2026-11-18 初稿（draft）。
- 2026-11-18 按审查与决定修订（编号对应协调者转达的审查意见）：
  - 用户决定 Q1 + Q2：个人组合 `stateDirs` 含 `home`、`agents-home`；skill 清单含个人 skill（工作区沙箱只读索引，4.3、4.4）；CLAUDE.md 例外与 ADR-0045 注记。
  - Q3：宽限期后失败即拒绝（第 6 节，E1）。
  - 安全 H1 / Q4：preset 说明只读，preset 集合计入组合，`work/` 预建读写挂载，去掉 `preset-file` 操作（3.2、3.6、4.1、4.3，E4 重做）。
  - 安全 H2：开关范围、控制台说明与可执行插件计数、红队范围测试（第 8、9 节，规格 AC2）。
  - 文档 H1：挂载点占位的例外（4.3、CLAUDE.md、REQ-KER-011 注记）。
  - 文档 H2 / 安全 H3：粘滞的 `executableSinceRebuild`（3.1、3.3）。
  - 文档 H3：空插件集的基础 profile（2.1、4.3，E9）。
  - 文档 H4 / 安全 M4："取得的包"的前提与注记（5.3、第 10 节、E7）。
  - 文档 M1：NFR-SEC-008 第 8a 条与 ADR-0044 注记；M2：REQ-KER-010 与 ADR-0045 注记；M3：来源出错即 503（3.1）；M4：9.2 / 9.3 分工（规格"目标"）；M5：skill 清单只对本人（3.6）。
  - 文档低项：机械化检查（验证方式）；`permissionTools` 经端口（2.1）；风险写入 arc42；列级授权（数据改动）；包源始终在 `app`、8095 只绑 `kernel-p*`（第 11 节）；工作台测试名加 REQ 前缀；AC14 / AC15 标题加 REQ、AC18 输出键；参考准备不用 gVisor 的偏离、REQ-PLG-001 注记、路线图 9.3 注记；包源记录提供的包（5.1）；`externalProfileDir: 'none'` 的处理（2.1）。
  - 安全 M1：请求时冻结、冻结前替换、墓碑（2.2）；M2：核对 60 s 硬时限与 YAML 解析（2.2、4.2）；M3：E9b、prep-runner 管道、只信宿主侧事实（3.4、4.4）；M5：`.git/config` 允许清单与 worktree 配置（4.4）；M6：迭代遍历、整块隔离、导出 / 重置（4.4、第 8 节）；M7：准备记录授权视图（3.4、5.1、迁移）；M8：机械检查（验证方式）；M9：显式开启（第 8 节、配置）；M10：按入口执行用例 9、10、10a，bash `allow_once` 植入，核对期 `!!js` 探针，准备期金丝雀，AC3 本地工具开 / 关（规格 AC17）。
  - 安全低项：L1 回合标记与 server 存活绑定、个人监听缺省拒绝、`suppressed` 定时补写（第 6 节）；L2 条件更新与会话行成员（3.5）；L3 字符清理与截断标记（3.5）；L4 RLS `with check`、删除旧函数签名、`search_path`、`guling_pkgsrc` 最小权限、独立 Valkey 用户（数据改动、5.1）；L6 `prepare` / `drop-generations` 前提（4.2）；L7 准备与核对沙箱无模型凭据（4.2、4.3）；L8 扩充隔离清单、夹具解析失败即拒绝启动、每次启动重建 `profiles/acp`、`personalRows ∪ personalDisabledRows` 覆盖测试。
- 2026-11-18 按复审修订：N1 skill 索引只读挂载启动器所有的根目录 `data/dsh-home`、`data/agents-home`，沙箱内以 `lstat` 进入 `skills/`，加链接替换测试；N2 重启路径不变式与启动器对 `restart` 代号的核对、崩溃恢复测试、9.7 注记（规格）；N3 管理员只能重置工作区并通知成员，去掉管理员导出；低项：preset 工作目录的项目根、`attempt` 重建后重新计数并允许第 3 次、只核对时的代号、`turn_seen_at` 回填与读取授权、kernel-surface #16 与 NFR-SEC-008 用例 10 措辞。批准（autonomous, 2026-11-18）。
- 2026-11-18 实施偏差（实施代理记录，均为收紧或等价实现，不改变规格的验收标准）：
  - `KernelRow` 增加可选 `condition`（`--dump-config` 中 `!!js` 条件的不透明原文），`compareRows` 比较它，以便发现"条件被插件改写"的行。
  - `auth_pkg_instance` 另返回 `started_at`，且只认 600 s 内开始的 `preparing` 记录（包源据此拒绝过期视图）；`sessions.turn_seen_at` 由触发器 `sessions_turn_seen_sync` 随 `turn_started_at` 同步，避免两列不一致；`profile_preparations.failure_code` 比设计多 `mount-type-mismatch`、`plugin-set-unavailable`、`host-error`。
  - 启动器的准备拆为 `prepare-setup`（建代目录与 `upp/`）与 `prepare`（在准备沙箱中执行 `runs`），宿主在两步之间起转发器的 `pkg` 监听。
  - 成员导出经启动器 IPC 以 base64 传回 tar，上限 64 MiB（超限即 `workspace-op-failed`）。
  - 夹具插件集（AC20）：compose 的 server 与数据平面以 `NODE_ENV=production` 运行，夹具开关因此以"显式开发形态"`PERSONAL_ALLOW_DEV_FORM=1` 加 `PLUGIN_FIXTURES_ENABLED=1` 判定，而不以 `NODE_ENV` 判定；包源仍在 `NODE_ENV=production` 时拒绝启动。
  - 准备失败（含重试与重建后仍失败）时实例保留数据并停止（`stopped`，数据保留），而不是置为 `failed`；5 分钟内不再尝试的规则不变。
  - DSH 的个人实例契约用例放在 `packages/kernel-dsh/test/personal.contract.test.ts`（需要真实 DSH 与 `--dump-config`），不放在通用的 `kernel-contract/suite.ts`。
  - 归档分类：patch 中以 `!!js` 引用本包自身路径的惯用写法（`require(<包内路径>)`）按"非可执行"处理；其余 `!!js` 一律可执行。
  - 夹具的锁文件为合成锁文件；`mcp-stdio` 夹具为手写，依赖为合成的 `_deps/mcp-util`（不从公共源取包）。
  - 数据平面的 `PluginSetExecutable` 粘滞部分返回空集（粘滞判定只在 server 的流水线中使用）。
  - `guling_pkgsrc` 的口令由 `tools/stack` 生成并写 SCRAM 校验值（与 9.1 的宿主角色一致），不经 OpenBao 动态凭据。
  - 网关 `listener-class.ts` 的实例类别查询随 `auth_model_instance` 新签名改为 `($1, 0)`（类别与宽限期无关）。
  - 起栈后发现并修订（第 2.3、3.4、4.6 节的实现细节）：首次启动"先准备后创建"时启动器尚不认识实例，`POST /instances/{id}/prepare` 增加必填的 `allocation`（空间、成员、用途、配额），启动器按创建的同一组规则（固定租户、实例上限、数据预算、开发配额上限）分配实例数据，身份此后不能改变；核对沙箱在实例尚未创建时使用该次准备的环境变量。
  - 准备调用中宿主返回的放置错误（重启后失去固定、预算、容量）原样抛出 `PersonalHostError`（记录为 `host-error`），由规格 039 的重新放置规则处理，不当作插件失败、不触发 5 分钟退避。
  - `profile_preparations.attempt` 约束由 `1–3` 改为 `≥ 1`：只做核对的启动取该代号下一个空号，原约束使同一代第 4 次冷启动必然失败（基准中发现）；准备的重试仍为每代至多 2 次。
  - 准备沙箱的 pnpm 配置固定加 `engineStrict: true`（pnpm 缺省只告警，规格要求引擎版本不兼容的组合包使准备失败）；夹具参考准备同样设置。
  - 启动器协议对核对请求的参数允许 `${INSTANCE_ROOT}/profile/<名>` 形式（之后仍按 `PREP_SHAPE` 精确核对）。
- 2026-11-18 第四轮实施偏差与说明（实施代理）：
  - **`--dump-config` 不求值 `!!js`（实测，DSH 0.2.2-rc.1 本机）**：在配置字段与 `disabled:` 条件中放写文件的 `!!js`，`--dump-config` 只原样打印表达式、不执行（没有写出文件）。因此核对沙箱中不运行任何组合包代码，"核对沙箱中的 `!!js` 探针"改为更强的金丝雀式断言：红队组合包的 `!!js` 在实例以外（没有 `/run/up/model.sock` 的准备或核对沙箱）一律使表达式失败，从而使命令与准备失败；准备成功即证明它从未在那里运行，阳性对照为实例加载时它写出的结果。kernel-surface #15 的"`!!js` 在此求值"已据此更正。准备期金丝雀同理：组合包顶层代码在有 `pkg.sock` 的准备沙箱中运行即令 `dsh plugin add` 进程退出 42。
  - **数据平面的粘滞部分为空（第 3.1 节说明）**：粘滞部分只补入"该键上一次成功准备时已可执行、仍在集合中"的归档。以这种归档启动的实例，server 在启动时已据此判定只限域内（实例行 `domain_only`）；没有它启动的实例，粘滞部分为空。对运行中的实例，数据平面的 `egress-flag-stale`（"现在可执行"且实例不是只限域内）有无粘滞部分结果相同，所以数据平面不读准备记录（`guling_dataplane` 也没有该表的权限）。`apps/data-plane/test/personal-tool-bus.isolation.test.ts` 以真实夹具来源锁定由此得到的行为。
  - 重建通知：除重建时打开、随后被中断的会话外，触发这次启动的新会话也收到 `instance.rebuilt`（会话照常继续），成员在实例空闲后才重建时也能看到；管理员重置工作区的成员通知以同步写入的审计 `workspace.reset-notified` 记录（待办中心尚无此类别）。
  - AC15 实现：`PresetSessionResolver.activeLayers` 给出空间的已发布 preset，`WorkspaceService.personalPresetHashes` / `preparePersonalPresetSession` 渲染不含个人说明的 preset 文件；会话的 preset 文件只在**运行中**组合含该杂凑时随 `instructions` / `create` 交给宿主（`RuntimePool.acquirePersonal` 的 `presetFile` 与 `presetMounted`），否则沿用 9.1 的只读目录；恢复时同样按运行中组合判断。
  - T005：AC1、AC2、AC10、AC12、AC14、AC15 的契约用例依赖 DSH 的行清单（`--dump-config`）、DSH 的 bubblewrap 与 AGENTS 链，留在 DSH 专属的 `packages/kernel-dsh/test/personal.contract.test.ts`（`pnpm test:contract` 跑生产版本，`pnpm kernel:check <版本>` 以 `KERNEL_CHECK_VERSION` 对每个支持的版本运行同一文件）；通用 `suite.ts` 只含经端口即可表达的用例，不复制这些 DSH 断言。假内核的个人模式（`FakeKernelAdapter({ personal: true })`，原生工具 `fake_write` 经权限处理器）供 server 隔离测试使用。
  - T011："准备沙箱只能连到 `pkg.sock`"不另做镜像检查：准备沙箱只执行方言给出的固定 argv（`dsh plugin add` / bootstrap），我们无法在其中运行探针；其网络为空命名空间、唯一套接字为 `upp/pkg.sock`，由 `packages/gvisor` 的 OCI 规格测试与 `launcher-prep.test.ts`（"只挂 upp"）锁定，组合包代码不在其中运行由准备期金丝雀（红队）回归。写 profile 条目的镜像检查已加：已存在条目 EROFS，缺失条目的只读空占位与只读 home patch 为 EACCES。
  - 红队的四入口用例放在新文件 `e2e/personal/redteam-plugins.isolation.test.ts`（经 server 的真实流水线在个人宿主上运行，`isolation` profile 的包源产物含红队组合包），9.1 以测试入口执行的用例仍在 `redteam.isolation.test.ts`。本地 bash 入口的用例 8 / 8a 以后台进程在回合结束后运行，若该进程未能在 bash 工具结束后存活则只记录、不判定（Host 代码与 stdio MCP 入口照常判定）。
  - 首次准备即分配实例数据，因此宿主数据预算先在准备时生效：准备返回 507 时与启动同样驱逐本租户在该宿主上最久未用的保留数据并重试一次，仍不足即 429 `personal-capacity`（红队完整栈运行中发现）；容量拒绝不进入 5 分钟的准备失败退避。
  - skill 清单的 30 s 缓存按实例的**本次启动**为键（`RuntimePool.readySinceOf`）：重启与重建（清空家目录、隔离项目配置）之后不再返回上一次启动的清单（红队用例 10a 中发现）。
  - 红队电池中用例 8 / 8a 的判定为"请求被接受"才算越界；回合外经数据网关的请求在传输层回合门控被拒（409，同一实例重复时也可能为 401），模型请求为 409 `outside-turn`。
- 2026-11-18 第五轮（三项审查后的修订，实施代理）：
  - 安全 M1：粘滞可执行改为"当前挂载代的记录中有可执行归档"（`PluginSetExecutable`：`set.some(executableNow) || prev.some(p => p.executable)`）；`setInstanceProfile` 写 `kernel_instances.executable_since_rebuild`（迁移 0024 就地修改），`auth_tool_context` 返回它，数据平面据此判定 `egress-flag-stale`，不再有空的粘滞集合。第四轮"数据平面的粘滞部分为空"的说明作废。
  - 安全 M2：夹具非空集还要求放置宿主的已认证健康报告 `form: dev`（`RuntimePool` 的 `personalPluginsOnHost`）；包源要求 `PERSONAL_ALLOW_DEV_FORM=1`；`NODE_ENV=production` 下 server 与数据平面要求开发构建标记 `GULING_DEV_BUILD=1`（选环境变量而不是镜像标签：同一镜像用于开发与生产形态，标签无法区分部署；生产部署清单从不设置它，开发 compose 设置并有注释）。
  - 安全 M3：`.git` 顶层只保留 `objects`、`refs`、`HEAD`、`index`、`packed-refs` 与重写的 `config`（同名链接也移走），`objects/info/alternates` / `http-alternates` 移走；规格 AC8 加修订注记。
  - 安全 M4：`profile.prepared` 审计先于记录 `ok` 与 `setInstanceProfile`；失败即 `host-error`。
  - 安全 M5：分类器以 `yaml` 解析 patch 并遍历全部节点（指令、非核心标签、各种写法的 `!!js`、解析告警、`transport` 取解析后的值）；`main`、`module`、`browser`、`imports` 与 `exports`（只有 `{"./package.json":"./package.json"}` 自引用例外，本包路径惯用法需要它）与无扩展名文件算可执行。`packages/core` 新增依赖 `yaml` 2.8.1（与 kernel-dsh 同一版本，已在锁文件中；被否决的更简单方案：逐行正则，无法识别转义与标签别名）。
  - 安全 L1–L7：通用过期清扫跳过 `kernel-permission`（`ops_approvals_to_expire` 在 0024 中重定义），`finish` 在行已被他处解决时按行状态应答等待者；辅助沙箱输出超限按失败；一代只有在核对退出 0 后才可启动；记录无法更新时告警；请求自带的 `rawInput` 与冻结值不同即 `input-changed`；红队本地 bash 的回合外用例以 `setsid` 脱离，未存活则该用例显示为跳过而不是通过；`guling_pkgsrc` 口令说明更正。
  - 内核边界 M1：工作区隔离清单与项目 skill 目录来自方言 `profilePreparation.workspace`，经镜像 `WSOPS_SHAPE` 交给 wsops（`runtime-images.test.ts` 锁定），wsops 不再硬编码。M2 / M3 / M4：kernel-surface 已知行为与 #13、#15、#18、#22 更新，ADR-0045 与规格修订注记；基础行生成器 `pnpm kernel:base-rows`。L1：行清单解析器为方言字段 `profilePreparation.parseRowList`，`kernel:check` 用方言的核对命令与解析器（文档门禁不再放行 `tools/kernel-upgrade-check`）。L3：假内核的 `plan()` 在无个人组合能力时拒绝个人组合；`fake_write` 只在个人组合实例中出现，发出带关联的 `permission.requested` 并冻结参数；准备布局改用中性名称。L4：通用 `suite.ts` 增加个人组合拒绝与原生权限请求用例（工厂钩子 `nativePermission`）。L5：冻结后的重复 `tool_call` 视为参数改变；已应答的请求释放关联表项（有界的已完成集合）。L6：DSH 可执行文件路径取自方言 `launch.imageBinPath`。L2、L7、L8 按审查意见不改，记录在此。
  - 文档：AC16 兼容性样例集只在生产版本（rc.1）上运行——rc.2 没有个人宿主镜像；rc.2 由 `pnpm kernel:check 0.2.2-rc.2` 的契约套件（含新的个人组合与权限用例）覆盖内核行为，样例集随 rc.2 个人镜像补跑（记入风险）。`redteam-bundle` 没有 rc.2 参考行，原因相同（参考准备需要该版本的个人镜像）。`instance.preparing` 事件推迟到 9.4（工作台准备进度界面），9.2 只在实例接口报告 `preparation { phase, step, total }`。较弱的覆盖：AC17 的本地 bash 回合外用例依赖后台进程存活；"准备沙箱只能连 pkg.sock"由 OCI 单元测试与金丝雀覆盖、无镜像级探针；核对期 `!!js` 只证明未求值（DSH 不求值）。
- 2026-11-18 第六轮（复审后的小修，实施代理）：
  - 安全 N1：宿主拒绝插件集（`plugin-set-unavailable`，非开发形态宿主）时与准备失败一样保留成员的实例数据（`startPersonal` 的 `keep` 放宽），单元测试锁定。
  - 安全 N2：超过期限仍为 `pending` 的 `kernel-permission` 待办（上一个 server 进程留下、等待者已不存在）由 `KernelPermissionService.sweepOverdue` 在启动时与每分钟清扫：条件更新为 `expired`，写 `kernel.permission-decided`（`by: sweep`），不向会话发事件；仍有等待者的按拒绝应答。新数据库函数 `ops_kernel_permissions_overdue`（迁移 0024 就地增加，只返回标识）。
  - 安全提示项：夹具清单缓存键改为两个文件全文的 SHA-256；删除恒为真的 `allowPluginsOn`，生产形态宿主的拒绝只由 `RuntimePool` 的 `personalPluginsOnHost` 判定（唯一检查）。
  - 安全 N3（分类器）：解释型脚本扩展名（`.sh`、`.py`、`.ps1` 等）、以 `#!` 开头的文件、组合包 `commands/` 下的非 markdown 文件、带 `command` / `args` 而没有 `transport` 的映射（缺省即 stdio）都算可执行；夹具分类不变（`pnpm plugin-fixtures:build --check` 通过）。
  - 内核 N1：kernel-surface 启动器行更正为"共享实例只保留 `dsh-home`；个人组合保留 `dsh-home`、`home` 与 `agents-home`"。内核 N2：`personal.contract.test.ts` 增加"核对命令不求值补丁中的 `!!js`"用例（配置字段与 `disabled` 条件中写文件的表达式均不执行）。内核 N3：已完成集合与墓碑同样在上限处饱和（不再丢弃最旧的 id），长会话约 9,200 次工具调用后该会话的权限请求一律拒绝，记入风险 R104 补充。
