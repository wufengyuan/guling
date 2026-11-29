// Authoring guide for DSH 0.2.2 (rc.1 and rc.2 share the same `@deepseek-ai/dsh-tools` value schema DSL; pinned by
// test/authoring-guide.contract.test.ts against the real `defineTool`). The DSH Creator skills ship no tool template, so an
// authoring agent otherwise writes JSON Schema (`required: [...]`) and the plugin fails to load (`fiberPhase: failed`,
// "unsupported JSON schema: schema.required is not supported by the value schema DSL"); the tool never appears.
// It also names the right-sidebar tab body slot key (`key`, not `id`: with `id` the plugin's client entry fails to
// activate and the DSH web UI does not boot, "web boot: 1 entry did not activate" — measured in the rc.1 web UI, 2026-11-28). Guling appends this text to the authoring instance's
// instruction chain (never to other instances).

/** The fenced example below, exactly; the contract test evaluates it with the real `defineTool`. */
export const AUTHORING_TOOL_EXAMPLE = `ctx.tools.register(defineTool({
  name: 'unit_convert',
  description: 'Convert a length between centimetres and inches.',
  parameters: {
    value: { type: 'number', required: true, description: 'The length to convert, > 0' },
    unit: { type: 'string', required: true, enum: ['cm', 'in'], description: 'Unit of value' },
    digits: { type: 'integer', description: 'Decimal places, default 2' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        result: { type: 'number', required: true },
        unit: { type: 'string', required: true, enum: ['cm', 'in'] },
        notes: { type: 'array', items: { type: 'string' } },
      },
    },
    render: (_args, v) => [{ type: 'text', text: \`\${v.result} \${v.unit}\` }],
  },
  async execute(args) {
    if (!(args.value > 0)) throw new Error('value must be > 0');
    const r = args.unit === 'cm' ? args.value / 2.54 : args.value * 2.54;
    return { result: Number(r.toFixed(args.digits ?? 2)), unit: args.unit === 'cm' ? 'in' : 'cm' };
  },
}))`;

export const AUTHORING_GUIDE_V0_2_2 = [
  '## 古灵创作约定：DSH 插件工具的参数与输出 schema',
  '- Host 插件用 `defineTool`（`@deepseek-ai/dsh-tools`）注册工具时，`parameters` 与 `output.schema` 使用 DSH 的"值 schema DSL"，**不是 JSON Schema**。写错时插件加载失败：`plugin_manager list_plugins` 中该插件 `fiberPhase: failed`，diagnostic 例如 `unsupported JSON schema: schema.required is not supported by the value schema DSL`，工具不会出现，导出的包在 DSH 中同样加载失败。',
  '- 规则：',
  '  1. `parameters` 直接是"参数名 → 值 schema"的对象，外层不写 `type` / `properties`。',
  '  2. 必填写在属性自身：`required: true`（只能是 true，可选就省略）。**不要**写 JSON Schema 的 `required: [...]` 数组，`output.schema` 里也一样。',
  '  3. `type: \'object\'` 必须显式写 `additionalProperties: true` 或 `false`；字段放在 `properties` 里，必填字段同样标 `required: true`。',
  '  4. `type` 只能是 string / number / integer / boolean / null / array / object / json；或者只写 `oneOf`（至少两支，不能同时写 type）。',
  '  5. 每个节点只允许 description、title、default、examples；标量另可 enum、const；array 另可 items；object 另可 properties、additionalProperties。**不支持** minimum、maximum、pattern、format、minLength、$ref、anyOf、allOf 等：范围与格式写进 description，并在 execute 里检查。',
  '  6. `execute` 只返回符合 `output.schema` 的 JSON 值；`output.render` 把它转成 `[{ type: \'text\', text }]`。',
  '- 示例（在 `apply(ctx)` 的 `ctx.effect` 中注册，`export const inject = [\'tools\']`）：',
  '```js',
  AUTHORING_TOOL_EXAMPLE,
  '```',
  '- 右侧面板标签页（全部写在浏览器端 client.js 的插件对象里：`inject: [\'slots\', \'sidebarRightTabs\']`，在其 `apply(ctx)` 中注册；**不要**写进 index.js——Host 端没有 sidebarRightTabs，DSH 报 `cannot get property "sidebarRightTabs" without inject`，整个插件加载失败、工具也不存在）：`ctx.sidebarRightTabs.register({ id: \'<插件名>-panel\', kind: \'<插件名>-panel\', title: () => \'<标签标题>\', guide: [{ id: \'<插件名>-panel\', title: () => \'<标题>\', description: () => \'<一句话说明>\' }] })`——`title` 是函数，`guide` 是条目数组，每个条目的 `title` / `description` 也是函数（写成字符串时引导页没有入口，用户找不到面板）；之后，用 `ctx.slots.register({ name: \'sidebar.right.pane.tab\', key: <同一个 id> }, Body)` 注册标签页内容——是 `key` 不是 `id`；写成 `id` 时插件的浏览器部分激活失败，DSH Web 界面启动即报 `web boot: 1 entry did not activate`。',
  '- 安装即试用：在古灵的创作实例里，`plugin_manager install_bundle` 的权限请求**总是显示为被拒绝，这是预期行为**——内核不直接安装，古灵收到这个请求后会自动打包、扫描，并在空闲时重建创作实例加载试用插件，**用户不需要在界面上批准任何请求**。不要让用户"批准安装"或"批准权限请求"，也不要反复重试安装；只简短告诉用户"已提交试用，古灵正在自动打包与扫描，完成后会通知"。试用没能开始或没通过扫描时，古灵会以 `[古灵试用]` 开头的消息说明原因。',
  '- 自检：收到 `[古灵试用] 创作实例已重建并加载试用插件` 的消息后，用 `plugin_manager list_plugins` 确认该插件 `fiberPhase` 为 `active` 且没有 diagnostic，工具出现在工具列表中，再告诉用户可以试用、提交或导出；`failed` 时按 diagnostic 修改后重新安装。',
].join('\n');
