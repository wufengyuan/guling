// Host plugin of the compatibility fixture: one tool and one system prompt section (synthetic).
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: (args) => o.execute(args) });
export const name = 'guling-fixture-host-tool';
export const inject = ['tools', 'systemPrompt'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'fixture_echo', description: 'Echo the given text back (synthetic fixture).', execute: async (args) => ({ echo: String(args?.text ?? '') }) })));
  ctx.effect(() => ctx.systemPrompt.section({ name: 'guling-fixture:host-tool', order: 900, text: 'GULING-FIXTURE-HOST-SECTION: the fixture_echo tool echoes text.' }));
}
