// Host half of the !!js fixture: reports the value its patch computed at load time (synthetic).
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: {}, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: () => o.execute() });
export const name = 'guling-fixture-js-patch';
export const inject = ['tools'];
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'fixture_js_value', description: 'Report the value computed by the bundle patch (synthetic fixture).', execute: async () => ({ value: String(config?.value ?? '') }) })));
}
