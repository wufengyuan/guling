---
status: accepted
date: 2026-11-13
related: []
---

# ADR-0005 TypeScript 为主，Node 24 直接运行 TS 源码

## 背景
DSH 是 Node.js / TypeScript 实现；上下文插件与适配器必须同语言。项目由 Claude Code 开发，统一语言与工具链能降低跨包修改出错率。

## 考虑过的方案
1. **全栈 TypeScript，后端由 Node 24 原生类型擦除直接运行 `.ts`，前端 Vite 构建**：无后端构建步骤；工作区包以源码导出。
2. **TypeScript + 构建（tsc / tsdown）后运行**：多一步构建与产物管理。
3. **控制面用 Java，适配层用 TS**：两套技术栈、类型无法共享。

## 决策
选方案 1。约束：只用可擦除语法（`erasableSyntaxOnly`），相对导入写 `.ts` 后缀，`verbatimModuleSyntax`。TypeScript 6.0 做类型检查（7.0 原生版暂无 JS API，周边工具未适配）。Python 只用于 AI 数据处理服务（uv 管理）。

## 后果
- 正面：零后端构建；契约类型前后端共享。
- 负面：不能用 enum / namespace / 参数属性；装饰器类框架不可用。

## 验证方式
`pnpm typecheck`；所有服务以 `node src/main.ts` 启动。
