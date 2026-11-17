# p-template：古灵连接器插件

由 `pnpm plugin:new <名称>` 生成。插件在平台的 gVisor 沙箱中运行：没有网络、没有文件系统、拿不到平台凭据，每次调用一个新沙箱。

## 目录

- `src/main.ts`：入口，默认导出 `defineConnector({ name, tools })` 的结果，`name` 与插件名一致；
- `src/tools.ts`：工具定义；
- `src/reference.ts`：合成参考数据；
- `test/tools.test.ts`：单元测试（`pnpm plugin:pack` 会先运行它）。

## 规则

- 只能导入 `@guling/mcp-kit/plugin`、`zod`、本插件 `src/` 下的 `.ts` 文件，以及内置模块 `buffer`、`crypto`、`util`、`util/types`、`url`、`events`、`string_decoder`、`timers`、`timers/promises`、`path`、`path/posix`、`assert`、`assert/strict`（可带 `node:` 前缀）；
- 工具只读（`kind: 'read'`），级别不超过 L2，不得声明 `identifiers` / `handleParams`，最多 16 个；
- 只有 `src/**/*.ts` 进入源码包：每行 ≤ 1000 字符，不含双向控制字符与零宽字符；
- 只用合成数据。

## 命令

```
pnpm plugin:try plugins/<名称> <工具> '<JSON 参数>' [--purpose clinical|qc_audit|research] [--scope own|space]
pnpm plugin:pack plugins/<名称>
```

`plugin:pack` 写出 `<名称>-<杂凑前 8 位>.gplugin.json`，在工作台上传为草稿。
