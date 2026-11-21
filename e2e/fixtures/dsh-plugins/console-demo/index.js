// Console fixture (spec 045, synthetic): one Host tool that echoes its text.
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }] }, execute: (args) => o.execute(args) });
export const name = 'guling-console-demo';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'console_echo', description: 'Echo the given text with a CONSOLE-ECHO prefix (synthetic fixture).', execute: async (args) => ({ text: `CONSOLE-ECHO:${String(args?.text ?? '')}` }) })));
}
