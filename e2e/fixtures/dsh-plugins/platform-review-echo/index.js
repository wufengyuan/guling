// Platform review trial fixture (spec 049 AC8 / AC9, synthetic): one Host tool that echoes its text.
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }] }, execute: (args) => o.execute(args) });
export const name = 'guling-platform-review-echo';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'review_echo', description: 'Echo the given text with a REVIEW-ECHO prefix (synthetic fixture).', execute: async (args) => ({ text: `REVIEW-ECHO:${String(args?.text ?? '')}` }) })));
}
