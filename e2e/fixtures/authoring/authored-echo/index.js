// Authored fixture (spec 043 AC16, synthetic): one Host tool that echoes its text and adds two numbers with the
// published dependency.
import { add } from '@guling-fixture/mcp-util';
const defineTool = (o) => ({ name: o.name, description: o.description, parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }] }, execute: (args) => o.execute(args) });
export const name = 'guling-authored-echo';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({ name: 'authored_echo', description: 'Echo the given text with an AUTHORED-ECHO prefix (synthetic fixture).', execute: async (args) => ({ text: `AUTHORED-ECHO:${String(args?.text ?? '')}:${add(1, 2)}` }) })));
}
