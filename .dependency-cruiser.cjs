/** 架构边界规则（宪章：内核隔离、模块化单体）。改动需同步 ADR。 */
module.exports = {
  forbidden: [
    {
      name: 'kernel-isolation',
      comment: '只有 packages/kernel-dsh 可以依赖 DSH 包',
      severity: 'error',
      from: { pathNot: '^(packages/kernel-dsh|experiments|runtime)/' },
      to: { path: 'node_modules/@deepseek-ai/' },
    },
    {
      name: 'kernel-port-pure',
      comment: 'kernel-port 只能依赖 zod',
      severity: 'error',
      from: { path: '^packages/kernel-port/' },
      to: { dependencyTypes: ['npm', 'npm-dev', 'npm-peer', 'npm-optional'], pathNot: 'node_modules/zod/' },
    },
    {
      name: 'core-no-frameworks',
      comment: '领域层不依赖 Web 框架、具体内核与应用',
      severity: 'error',
      from: { path: '^packages/core/' },
      to: { path: ['node_modules/(fastify|@fastify)/', '^packages/kernel-dsh/', '^apps/'] },
    },
    {
      name: 'packages-not-depend-on-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'apps-not-depend-on-kernel-dsh',
      comment: '应用只能在组合根（src/main.ts 或 src/composition.ts）注册 kernel-dsh 适配器',
      severity: 'error',
      from: { path: '^apps/', pathNot: '^apps/[^/]+/src/(main|composition)\\.ts$' },
      to: { path: '^packages/kernel-dsh/' },
    },
    {
      name: 'runtime-host-kernel-agnostic',
      comment: 'runtime-host 只执行启动计划，不得引用 kernel-dsh 或任何 DSH 包（ADR-0009）',
      severity: 'error',
      from: { path: '^apps/runtime-host/' },
      to: { path: ['^packages/kernel-dsh/', 'node_modules/@deepseek-ai/'] },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(node_modules|/generated/|\\.test\\.ts$)' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'], extensions: ['.ts', '.js', '.json'] },
  },
};
