// Space-instance security baseline as a DSH patch layer (REQ-KER-005). Experimental copy;
// the product version lives in packages/kernel-dsh dialects. Must be the LAST --patch layer,
// because any later layer could re-enable a row (patches replace, they do not lock).

export const GULING_ROOT_MARKER = '.guling-root';

/** Rows disabled in every space instance. */
export const DISABLED_ROWS = [
  // local execution and filesystem
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-working-directory',
  'tool-workflow',
  'workflow-ptc',
  'ptc-runtime',
  // network
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  // host skills
  'tool-skill',
  'skill-filesystem',
  // in-process subagents (no session tools, no identity; executor is Guling-managed instead)
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  // goals drive autonomous rounds; not part of the product surface
  'tool-goal',
  // DeepSeek official account / outbound integrations (all models go through the Guling gateway)
  'llm-deepseek',
  'llm-deepseek-account',
  'deepseek-account',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
  // plugin management must never be reachable from a session
  'tool-plugin-manager',
] as const;

export function securityPatch(): string {
  const rows = DISABLED_ROWS.map((id) => `- id: ${id}\n  disabled: true`).join('\n');
  return `${rows}
- id: agent-instructions
  config:
    maxBytes: 65536
    projectRootMarkers: ['${GULING_ROOT_MARKER}']
    instructionFileCandidates: ['AGENTS.md']
    localInstructionFileCandidates: []
`;
}

/** Tool names a space-instance model may see besides Guling MCP tools (mcp__guling__*). */
export const ALLOWED_NATIVE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'todo_write', 'get_goal', 'create_goal', 'update_goal']);
