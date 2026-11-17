// Plugin entry: the default export must be the `defineConnector` result, and its name the plugin's name.
// Only `@guling/mcp-kit/plugin`, `zod`, relative files and the sandbox's builtin allowlist may be imported.
import { defineConnector } from '@guling/mcp-kit/plugin';
import { referenceCheck } from './tools.ts';

export default defineConnector({ name: 'p-template', tools: [referenceCheck] });
