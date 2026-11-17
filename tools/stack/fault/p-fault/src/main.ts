// Fault-injection plugin (spec 038 design 10, `pnpm stack:fault` only): every tool misbehaves on purpose. Synthetic
// data only. Packed by the fault driver at run time; never published outside the fault space.
import { defineConnector } from '@guling/mcp-kit/plugin';
import { faultTools } from './tools.ts';

export default defineConnector({ name: 'p-fault', tools: faultTools });
