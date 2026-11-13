import type { HarnessEvent } from '@guling/kernel-port';
import { redact } from '../redact.ts';
import type { DshDialect, RawNotification } from './types.ts';

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
const STATUS = new Set<ToolStatus>(['pending', 'in_progress', 'completed', 'failed']);
const status = (v: unknown): ToolStatus | undefined => (typeof v === 'string' && STATUS.has(v as ToolStatus) ? (v as ToolStatus) : undefined);

function textOf(content: unknown): string {
  if (content === null || typeof content !== 'object') return '';
  const c = content as { type?: string; text?: string; content?: unknown };
  if (c.type === 'text' && typeof c.text === 'string') return c.text;
  if (c.type === 'content') return textOf(c.content);
  return '';
}

function normalize(n: RawNotification): HarnessEvent[] {
  const u = n.update as Record<string, unknown> & { sessionUpdate: string };
  const sessionId = n.sessionId;
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      return [{ type: 'message.delta', sessionId, text: textOf(u.content) }];
    case 'agent_thought_chunk':
      return [{ type: 'thought.delta', sessionId, text: textOf(u.content) }];
    case 'tool_call': {
      const title = typeof u.title === 'string' ? u.title : '';
      return [
        {
          type: 'tool.call',
          sessionId,
          toolCallId: String(u.toolCallId),
          title,
          ...(title.startsWith('mcp__') ? { toolName: title } : {}),
          status: status(u.status) ?? 'pending',
          input: redact(u.rawInput),
        },
      ];
    }
    case 'tool_call_update': {
      const output = Array.isArray(u.content) ? u.content.map(textOf).join('') : undefined;
      const s = status(u.status);
      return [{ type: 'tool.update', sessionId, toolCallId: String(u.toolCallId), ...(s ? { status: s } : {}), ...(output ? { output } : {}) }];
    }
    case 'usage_update':
      return [{ type: 'usage', sessionId, used: Number(u.used), size: Number(u.size) }];
    default:
      return [{ type: 'kernel.unknown', sessionId, kind: `session/update:${u.sessionUpdate}`, raw: redact(n) }];
  }
}

export const v0_2_2: DshDialect = {
  id: 'dsh-0.2.2',
  versionRange: ['0.2.2-rc.1'],
  acpSdkVersion: '1.4.0',
  acpAgentName: 'deepseek-harness-acp',
  capabilities: {
    perSessionWorkingDirectory: true,
    contextPropagation: 'session-tool-headers',
    perSessionModel: true,
    cancel: true,
    resume: true,
    externalPermissionRequests: true,
    subagentsInheritSessionTools: false,
    instructionFiles: true,
  },
  launch: {
    profile: 'acp',
    imageBinPath: '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    env: {
      HOME: '${INSTANCE_ROOT}/home',
      DSH_HOME: '${INSTANCE_ROOT}/dsh-home',
      DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home',
      DSH_TELEMETRY_DISABLED: '1',
    },
  },
  modelBinding: { providerRoute: 'guling', displayName: '古灵模型网关', api: 'openai-completions' },
  disabledRows: [
    'tool-bash',
    'tool-pwsh',
    'tool-jobs',
    'tool-fs',
    'tool-fs-search',
    'tool-working-directory',
    'tool-workflow',
    'workflow-ptc',
    'ptc-runtime',
    'tool-web',
    'web',
    'web-search-deepseek',
    'web-deepseek-api',
    'web-fetch-http',
    'tool-skill',
    'skill-filesystem',
    'tool-subagent',
    'tool-subagent-fork',
    'tool-subagent-control',
    'tool-goal',
    'llm-deepseek',
    'llm-deepseek-account',
    'deepseek-account',
    'session-log-deepseek',
    'plugin-package-inventory-deepseek',
    'tool-plugin-manager',
  ],
  rowDefaults: {
    'agent-instructions': { maxBytes: 65536 },
  },
  instructions: { row: 'agent-instructions', candidates: ['AGENTS.md'] },
  toolAllowlist: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'todo_write', 'get_goal', 'create_goal', 'update_goal'],
  driver: {
    modelOption: { configId: 'model', encode: (provider, model) => JSON.stringify([provider, model]) },
  },
  toolName: (mount, tool) => `mcp__${mount}__${tool}`,
  normalizeEvent: normalize,
};
