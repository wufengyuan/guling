// Example plugin `p-bmi` (spec 038 AC1): synthetic data only; also warms the sandbox compile cache at image build.
import { defineConnector } from '@guling/mcp-kit/plugin';
import { bmiCategory } from './tools.ts';

export default defineConnector({ name: 'p-bmi', tools: [bmiCategory] });
