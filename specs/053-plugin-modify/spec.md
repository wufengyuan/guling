# 规格 053：在对话中修改插件、自动试用、可拖动分隔条与运行中排队发送（原型期，一页）

状态：原型期实现（2026-11-26，用户反馈三项 + 协调者追加的"自动试用"）。依据：REQ-PLG-005、REQ-CH-008；参照 DSH 截图 `.tmp/dsh-ref/`（1–9、12、dsh-dev-plugin-tile）。原型期从简：不另写 design.md / ADR，文档同步在里程碑统一做。

## 1. 对话与右侧面板之间的分隔条（DSH）

- 对话列与右侧面板之间有一条可拖动的竖向分隔条：面板宽度 ≥ 300 px，且对话列至少保留 360 px（随左侧栏收起 / 展开而变）；双击恢复默认布局（380 px，退出宽视图）；方向键每次移动 16 px。
- 宽度按成员保存在 localStorage（`guling.rightPanelWidth.<成员 id>`）。拖动时页面上盖一层透明遮罩，插件 iframe 不会吞掉鼠标事件。原有"宽视图"按钮照常工作（拖动后退出宽视图）。
- 验证：`apps/workbench/test/splitter.test.tsx`。

## 2. 修改已安装的插件（"修改此插件"）

- 入口：插件详情页与右侧面板中插件标签页的"修改此插件"（需要成员在该空间有一个活动的个人会话，已安装版本从该会话的个人实例取）。
- `POST /api/authoring/forks { sessionId, packageName }`：只接受调用者自己的活动个人会话、该实例**当前代**中已安装且对本租户可见（已发布或已撤回，未安全撤回、未屏蔽、未暂停安装）的插件，否则 404 `plugin-not-installed`。先写审计 `authoring.plugin-forked`（失败即拒绝），再新建创作会话；文件清单经定义者函数 `plugin_fork_files`（迁移 0050，条件同 `plugin_app_archive`），归档字节经 `plugin_app_archive`，逐个文件在入库宿主的读文件沙箱中读出并按清单核对 SHA-256（服务端从不解包，从不读 DSH_HOME）；数据文件（.csv 等打包会拒绝的类型）、敏感命中、超过 1 MiB 的文件不放入草稿，并告诉 Agent。
- 文件经新的宿主接口 `POST /instances/{id}/workspace-seed` 写入创作工作区的**新目录**：启动器把文件暂存在自己的目录，以一次性工作区沙箱（`/seed` 只读、`/ws` 读写，无网络、无凭据）运行 `wsops seed`：目标目录必须不存在，逐段 lstat、不跟随链接，O_EXCL|O_NOFOLLOW 新建文件；只对非生产宿主上的创作实例。
- 草稿 package.json：版本自动递增补丁号；调用者是本单位市场条目作者时保持包名（提交为原条目新版本），否则包名改为 `<原名>-mod-<成员 6 位>`（平台条目名保留、他人条目归属不同，必须换名），提交时预填标题"X（修改版）"、描述"基于「X」v 修改。"与标签"基于 X 修改"（署名）。
- 会话事件 `authoring.forked`（seeding → ready / failed）；完成后向 Agent 发送一条说明：基于哪个插件与版本、文件在哪个目录、不要改 name / version、改完用 install_bundle 试用。
- 普通个人会话：个人宿主写入的租户级 AGENTS.md 末尾附一段固定的平台约定，告诉 Agent 已安装插件是只读市场版本，用户要改时引导用户点"修改此插件"，不要在工作区另写文件冒充修改。
- 验证：`packages/core/test/plugin-fork.test.ts`（权限：只有自己的个人会话、已安装、可见、租户内；先审计；文件核对；换名与递增）、`apps/runtime-host/test/wsops.test.ts` 与 `launcher-authoring.test.ts`（seed 规则与挂载）、`apps/workbench/test/plugin-modify.test.tsx`。

## 3. 自动试用（DSH：Agent 开发完，右侧"开始"页就有磁贴）

- 创作会话中 Agent 的 `plugin_manager install_bundle` 被转成试用请求后**自动开始试用**（打包 → 扫描 → 实例空闲后以新组合重建），不再需要点"试用"；上一次打包未完成时等待（约 2 分钟内），被拒或超限时把原因发给 Agent。试用卡显示自动试用的进度。"提交到市场"仍然只由用户明确操作。
- `authoring.draft-updated` 事件增加 `path`、`auto` 与（就绪时）`rootName`。右侧"开始"页在试用进行中显示该插件的磁贴"准备中… / 更新中…"，失败时显示中文原因；实例重建、会话恢复后磁贴变为可点、打开实时面板；之后每次重建（`session.recovered`）插件模块原地重新加载。第一次试用时自动打开"开始"页。
- 创作会话在实例重建后恢复时，工作目录改为 `<成员>/authoring`（此前误用用途目录），并照常提醒 Agent 检查新加载的试用插件（之后每次修改都再 install_bundle 一次即可自动重新试用）。
- 创作实例冷启动上限：compose 中 server 的 `PERSONAL_START_TIMEOUT_MS` 设为 90 s（加载含 Python 后端的插件时 30 s 不够，"personal start timeout"）。

## 4. 运行中发送：排队

- DSH 0.2.2 / ACP 没有轮内追加（kernel-port 无此能力），因此排队：运行中输入框有文字时按钮变为发送箭头，Enter 或点击把消息放入"排队中"列表（可移除），当前一轮结束后逐条发送；输入框为空时按钮仍是停止。队列只在页面内，不持久化。
- 验证：`apps/workbench/test/composer-queue.test.tsx`。

## 5. 修订（2026-11-29）：派生草稿的补丁行跟随新包名；工作区持久化

- 派生草稿（`<名>-mod-<6 位>`）原样复制了原包的 bundle 补丁，其中插入行仍以 `name: <原包名>` 加载原包。入库参考准备中原包不在本组合内，按规格 050 第 9 步受限，提交即 `kernel-package-row`（以 `dsh-medical-pipeline@0.1.3` 复现）。现在复制时，`package.json` 的 `dsh.bundle.patch` 所列 YAML 文件中，整值等于原包名（可带引号、子路径与行尾注释）的 `name:` 行改为新包名；其他内容不变，规格 050 的判定规则不变。给 agent 的说明写明这一点。验证：`packages/core/test/plugin-fork.test.ts`、`packages/kernel-dsh/test/restricted-rows.test.ts`。
- 每次重新部署都会重建宿主容器，实例数据 tmpfs（含工作区与草稿）随之丢失（规格 039 R109；工作区隔离只移走 `.agents`、`.dsh`、`AGENTS.md` 等项目配置，不移走草稿目录）。原型期改为：开发形态的个人宿主与创作宿主（p1、p2、pn1）各有一个持久卷 `ws-keep-*`（`WORKSPACE_KEEP_DIR`），每个实例的 `data/ws` 绑定到卷上 `租户/空间/成员/用途` 目录；实例重建、宿主重启与重新部署后工作区仍在。删除实例不清空该目录。生产形态忽略该设置（需要按工作区的配额）。验证：`apps/runtime-host/test/launcher-workspace-keep.test.ts`、`tools/stack/test/compose-mounts.test.ts`。
- 打包失败给出可读原因：草稿目录不存在为 `pack-dir-missing`，创作实例未运行为 `pack-instance-unavailable`。

## 仍未做（原型期待办）

- P1：Agent 修改文件后若没有再次 install_bundle，不会自动重新试用（只靠给 Agent 的说明）；队列不持久化，刷新页面即丢失。
- P1：同一草稿重复提交同一版本会得到 `version-exists`，需要再递增版本；派生条目的出处只在标题 / 描述 / 标签中，没有专门的数据库字段。
- P1：派生草稿的插入行 id 与原插件相同；原插件与派生插件装在同一组合（例如租户安装了原插件的创作实例中试用）时行 id 重复，可能导致准备核对失败。客户端条目 id 写在插件代码中，古灵不改。
- P1：持久工作区按宿主各一卷；个人实例重新放置到另一个个人宿主（p1 / p2）时看不到原宿主卷上的工作区（创作宿主只有 pn1，不受影响）。
- P1（安全审查中风险）：持久工作区卷没有按工作区的配额，一个实例可以写满测试服务器磁盘、影响全部服务；目前只在绑定时要求卷剩余 ≥ 1 GiB。改为限定大小的文件系统（回环镜像或 xfs 项目配额）前，只用于原型演示。
- P2：持久工作区不计入实例配额、保留期清理与擦除不删除它、宿主改为另一租户时不清除（只按租户目录绑定）；上线前必须去掉或改为按工作区配额、按租户分卷的持久存储（规格 039 R109）。
- P2：数据字典（`pnpm db:docs`）需在有数据库时重新生成（迁移 0050）；修改数据插件（`kind = data`）不提供入口。
