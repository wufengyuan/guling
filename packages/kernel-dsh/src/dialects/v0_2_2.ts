import type { HarnessEvent, KernelProfile } from '@guling/kernel-port';
import { redact, redactText } from '../redact.ts';
import type { DshDialect, PatchEntry, RawNotification } from './types.ts';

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
      return [{ type: 'message.delta', sessionId, text: redactText(textOf(u.content)) }];
    case 'agent_thought_chunk':
      return [{ type: 'thought.delta', sessionId, text: redactText(textOf(u.content)) }];
    case 'tool_call': {
      const title = redactText(typeof u.title === 'string' ? u.title : '');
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
      const output = Array.isArray(u.content) ? redactText(u.content.map(textOf).join('')) : undefined;
      const s = status(u.status);
      return [{ type: 'tool.update', sessionId, toolCallId: String(u.toolCallId), ...(s ? { status: s } : {}), ...(output ? { output } : {}) }];
    }
    case 'usage_update':
      return [{ type: 'usage', sessionId, used: Number(u.used), size: Number(u.size) }];
    default:
      // Only the update body: the envelope carries the kernel session id, which never reaches users (AC4).
      return [{ type: 'kernel.unknown', sessionId, kind: `session/update:${u.sessionUpdate}`, raw: redact(u) }];
  }
}

const PROVIDER_ROUTE = 'guling';
const INSTRUCTIONS_ROW = 'agent-instructions';
/**
 * Patches replace a row's whole config: start from the row's shipped defaults. `maxBytes` is also the kernel's
 * instruction budget capability (spec 036: one constant, asserted equal by tests).
 */
export const INSTRUCTIONS_MAX_BYTES = 65536;
const INSTRUCTIONS_DEFAULTS = { maxBytes: INSTRUCTIONS_MAX_BYTES };

const DISABLED_ROWS = [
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
] as const;

function providerLayer(profile: KernelProfile): PatchEntry[] {
  const gw = profile.modelGateway;
  return [
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [PROVIDER_ROUTE]: {
            displayName: '古灵模型网关',
            apiKeyEnv: gw.apiKeyEnv,
            api: 'openai-completions',
            baseURL: gw.baseUrl,
            models: gw.models.map((m) => ({ id: m.id, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}) })),
          },
        },
      },
    },
    { id: 'acp', config: { provider: PROVIDER_ROUTE, model: gw.defaultModel } },
  ];
}

function securityLayer(profile: KernelProfile): PatchEntry[] {
  return [
    ...DISABLED_ROWS.map((id) => ({ id, disabled: true })),
    {
      id: INSTRUCTIONS_ROW,
      config: {
        ...INSTRUCTIONS_DEFAULTS,
        projectRootMarkers: [profile.instructionRootMarker],
        instructionFileCandidates: ['AGENTS.md'],
        localInstructionFileCandidates: [],
      },
    },
  ];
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
    healthCheck: true,
    instructionBudgetBytes: INSTRUCTIONS_MAX_BYTES,
  },
  // Spec 036 T001 E1(a) / (c): DSH merges the chain into one message widest first with this notice, and drops whole
  // levels broadest first when over budget. Pinned by instructions.contract.test.ts.
  instructionPrecedenceNotice: 'More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.',
  instructionDropOrder: 'broadest-first',
  launch: {
    imageBinPath: '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    args: (patchPaths) => ['--profile', 'acp', ...patchPaths.flatMap((p) => ['--patch', `\${INSTANCE_ROOT}/${p}`])],
    flags: ['--profile', '--patch'],
    env: {
      HOME: '${INSTANCE_ROOT}/home',
      DSH_HOME: '${INSTANCE_ROOT}/dsh-home',
      DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home',
      DSH_TELEMETRY_DISABLED: '1',
      // DSH's native addon loader copies .node files into os.tmpdir() before dlopen; the runtime keeps /tmp
      // noexec, so load the prebuilt in place from the read-only image instead.
      NARB_DISABLE_NATIVE_CACHE: '1',
    },
    dirs: ['home', 'dsh-home', 'agents-home'],
    // Experiment V6: session/resume needs DSH_HOME only; HOME and DSH_AGENTS_HOME are rebuilt empty.
    stateDirs: ['dsh-home'],
  },
  modelBinding: { providerRoute: PROVIDER_ROUTE },
  providerLayer,
  securityLayer,
  disabledRows: DISABLED_ROWS,
  reviewedRows: [],
  forbiddenPackages: ['@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-session-reference', '@deepseek-ai/dsh-tool-ask-user'],
  toolAllowlist: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'todo_write', 'get_goal', 'create_goal', 'update_goal'],
  forbiddenToolNames: ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'subagent', 'workflow', 'skill', 'working_directory'],
  driver: {
    modelOption: { configId: 'model', encode: (provider, model) => JSON.stringify([provider, model]) },
    stopReasons: { end_turn: 'end_turn', cancelled: 'cancelled', max_tokens: 'max_tokens', max_turn_requests: 'max_tokens', refusal: 'refusal' },
    mcpServer: (m) => ({ type: 'http', name: m.name, url: m.url, headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) }),
    rejectOptionKinds: ['reject_once', 'reject_always'],
  },
  toolName: (mount, tool) => `mcp__${mount}__${tool}`,
  normalizeEvent: normalize,
};
