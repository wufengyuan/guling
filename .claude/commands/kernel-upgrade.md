---
description: 检查并适配一个新的 DSH 版本
argument-hint: <DSH 版本号>
---
目标版本：$ARGUMENTS

1. 运行 `pnpm kernel:check $ARGUMENTS`，读生成的报告。
2. 结论"可直接升级"：在对应方言的 versionRange 中加入该版本，更新 support-matrix 与 kernel-surface.md。
3. 结论"需补差异"：复制最近的方言为新方言，只改报告列出的差异；不得修改 packages/core 与 apps/*。
4. 重新运行检查直到全绿；构建新运行时镜像；更新升级手册与进展日志。
5. 用 `git diff --stat` 证明 packages/core 与 apps/* 零改动并写进提交说明。
