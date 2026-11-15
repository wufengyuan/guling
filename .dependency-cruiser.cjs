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
      name: 'workbench-only-contracts',
      comment: '工作台只依赖接口类型（contracts）与前端库，不得引用领域、数据库、内核或服务端代码（规格 006）',
      severity: 'error',
      from: { path: '^apps/workbench/' },
      // Allowlist: only its own files, the contracts package and installed libraries. Bare `@guling/*` names catch
      // undeclared workspace packages, which do not resolve to a path.
      to: { pathNot: ['^apps/workbench/', '^packages/contracts/', 'node_modules/'], path: ['^(packages|apps|tools|e2e)/', '^@guling/(?!contracts($|/))'] },
    },
    {
      name: 'data-plane-boundaries',
      comment: '数据平面只依赖领域、数据库、加密、接口类型、mcp-kit 与 MCP SDK；不得引用 server、内核适配器或运行时（ADR-0006 / ADR-0018）',
      severity: 'error',
      from: { path: '^apps/data-plane/src/' },
      // Allowlist (spec 010 design): anything else — other workspace packages or third-party libraries — is refused.
      to: {
        pathNot: ['^apps/data-plane/src/', '^packages/(core|db|crypto|contracts|mcp-kit|secrets)/', 'node_modules/@modelcontextprotocol/sdk/'],
        dependencyTypesNot: ['core'],
      },
    },
    {
      name: 'model-gateway-boundaries',
      comment: '模型网关只依赖领域、数据库与加密（规格 013）；不得引用 server、数据平面、连接器或内核',
      severity: 'error',
      from: { path: '^apps/model-gateway/src/' },
      to: { pathNot: ['^apps/model-gateway/src/', '^packages/(core|db|crypto|secrets)/'], dependencyTypesNot: ['core'] },
    },
    {
      name: 'connectors-boundaries',
      comment: '连接器只依赖 mcp-kit、crypto 与 zod（规格 011）；不得引用领域、数据库、server、数据平面或内核',
      severity: 'error',
      from: { path: '^apps/connectors/[^/]+/src/' },
      to: {
        pathNot: ['^apps/connectors/[^/]+/src/', '^packages/(mcp-kit|crypto)/', 'node_modules/zod/'],
        dependencyTypesNot: ['core'],
      },
    },
    {
      name: 'connectors-no-test-helpers',
      comment: '连接器运行代码不得引用 mcp-kit 测试桩（规格 011）',
      severity: 'error',
      from: { path: '^apps/connectors/[^/]+/src/' },
      to: { path: '^packages/mcp-kit/src/testing\\.ts$' },
    },
    {
      name: 'data-plane-test-exports',
      comment: '数据平面的子路径导出（目录、调用器、rpc）只供连接器测试使用（规格 011）',
      severity: 'error',
      from: { pathNot: ['^apps/data-plane/', '^apps/connectors/[^/]+/test/'] },
      to: { path: '^apps/data-plane/src/(catalog|connectors|rpc)\\.ts$' },
    },
    {
      name: 'mcp-kit-boundaries',
      comment: '连接器套件只依赖领域（声明校验）、加密、MCP SDK 与 zod（规格 010）',
      severity: 'error',
      from: { path: '^packages/mcp-kit/' },
      to: { path: ['^apps/', '^packages/(?!mcp-kit/|core/|crypto/)', 'node_modules/(?!@modelcontextprotocol/|zod/)'] },
    },
    {
      name: 'forensics-node-only',
      comment: '取证包校验工具是可单独复制运行的单文件，只能引用 node: 内置模块（规格 018 AC9）',
      severity: 'error',
      from: { path: '^tools/forensics/src/' },
      to: { dependencyTypesNot: ['core'] },
    },
    {
      name: 'secrets-only-from-apps-and-tools',
      comment: 'OpenBao 客户端只由应用（组合根）与工具引用；领域层只依赖 core 中的端口（规格 019）',
      severity: 'error',
      from: { pathNot: ['^apps/', '^tools/', '^packages/secrets/', '^e2e/'] },
      to: { path: '^packages/secrets/' },
    },
    {
      name: 'secrets-boundaries',
      comment: 'packages/secrets 只依赖 core 的端口与 Node 内置模块，不引入第三方库（规格 019：所需接口不到十个）',
      severity: 'error',
      from: { path: '^packages/secrets/src/' },
      to: { pathNot: ['^packages/secrets/src/', '^packages/core/'], dependencyTypesNot: ['core'] },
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
    exclude: { path: '(node_modules|/generated/)' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'], extensions: ['.ts', '.tsx', '.js', '.json'] },
  },
};
