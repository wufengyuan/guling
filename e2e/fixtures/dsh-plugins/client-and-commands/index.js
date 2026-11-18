// Host half of the client-and-commands fixture: proves the rest of the bundle works (synthetic).
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: {}, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: () => o.execute() });
export const name = 'guling-fixture-client-and-commands';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'fixture_other_part', description: 'Report that the non-client part of the bundle loaded (synthetic fixture).', execute: async () => ({ ok: true }) })));
}
