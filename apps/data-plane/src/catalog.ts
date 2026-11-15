// Tool directory (spec 010 AC1): the built-in ask_user plus every connector tool whose `_meta.guling` is valid.
import { forbiddenTool, metadataProblem, undeclaredIdentifyingParamNames, type GuardOptions, toolMetaProblem, type DataLevel, type ToolCatalog, type ToolDescriptor, type ToolKind } from '@guling/core';
import type { Ed25519TokenSigner } from '@guling/crypto';

export interface CatalogEntry extends ToolDescriptor {
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ConnectorRegistration {
  name: string;
  url: string;
}

export const CONNECTOR_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const RESERVED = (name: string) => name.startsWith('guling') || name === 'ask';

export const ASK_USER: CatalogEntry = {
  name: 'ask_user',
  connector: null,
  tool: 'ask_user',
  title: '向用户提问',
  kind: 'read',
  level: 'L0',
  description: '向会话本人提问。立即返回待办编号，不等待回答；用户的回答稍后作为新消息发给你。',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', minLength: 1, maxLength: 2000 },
      options: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 100 } },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

/** Refuses bad registrations at start (fail fast); reserved names would let a connector impersonate a service. */
export function validateRegistrations(list: unknown): ConnectorRegistration[] {
  if (!Array.isArray(list)) throw new Error('CONNECTORS must be a JSON array');
  const seen = new Set<string>();
  return list.map((c: { name?: unknown; url?: unknown }) => {
    const name = String(c.name);
    if (!CONNECTOR_NAME.test(name) || RESERVED(name)) throw new Error(`connector name not allowed: ${name}`);
    if (seen.has(name)) throw new Error(`duplicate connector: ${name}`);
    seen.add(name);
    const url = new URL(String(c.url));
    if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '' || url.search !== '') throw new Error(`connector url not allowed: ${name}`);
    return { name, url: url.toString() };
  });
}

type Rpc = (url: string, token: string, method: string, params?: Record<string, unknown>) => Promise<unknown>;

export class RegistryCatalog implements ToolCatalog {
  private entries = new Map<string, CatalogEntry>([[ASK_USER.name, ASK_USER]]);
  private timer: NodeJS.Timeout | undefined;
  private readonly connectors: ConnectorRegistration[];
  private readonly signer: Ed25519TokenSigner;
  private readonly rpc: Rpc;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly guard: GuardOptions;

  constructor(deps: { connectors: ConnectorRegistration[]; signer: Ed25519TokenSigner; rpc: Rpc; log?: (e: Record<string, unknown>) => void; guard?: GuardOptions }) {
    this.connectors = deps.connectors;
    this.signer = deps.signer;
    this.rpc = deps.rpc;
    this.log = deps.log ?? (() => undefined);
    this.guard = deps.guard ?? {};
  }

  list(): CatalogEntry[] {
    return [...this.entries.values()];
  }

  get(name: string): CatalogEntry | undefined {
    return this.entries.get(name);
  }

  urlOf(connector: string): string | undefined {
    return this.connectors.find((c) => c.name === connector)?.url;
  }

  /** Reads every connector's tools/list; a connector that does not answer loses its tools until it does. */
  async refresh(): Promise<void> {
    const found: CatalogEntry[] = [];
    for (const c of this.connectors) {
      try {
        const token = this.signer.sign({ sub: 'data-plane', aud: c.name, typ: 'catalog' }, 60);
        const result = (await this.rpc(c.url, token, 'tools/list')) as { tools?: { name: string; title?: string; description?: string; inputSchema?: Record<string, unknown>; _meta?: { guling?: unknown } }[] };
        for (const t of result.tools ?? []) {
          const meta = t._meta?.guling as { kind: ToolKind; level: DataLevel; fieldLevels?: Record<string, DataLevel>; identifiers?: Record<string, string>; handleParams?: Record<string, string> } | undefined;
          let problem = typeof t.name !== 'string' || !TOOL_NAME.test(t.name)
            ? 'bad tool name'
            : (t.title !== undefined && (typeof t.title !== 'string' || t.title.length > 100)) || (t.description !== undefined && typeof t.description !== 'string')
              ? 'bad title or description'
              : forbiddenTool(t.name) || forbiddenTool(`${c.name}_${t.name}`) ? 'platform-forbidden tool' : toolMetaProblem(meta);
          // Spec 014 AC3: titles, descriptions and schemas reach the model as they are — bounded, no instructions in them.
          if (problem === undefined && ((t.description ?? '').length > 1000 || JSON.stringify(t.inputSchema ?? {}).length > 8 * 1024)) problem = 'metadata-too-large';
          // Spec 017 AC4 (heuristic, top-level parameters only): an identifying-looking parameter must be declared, or research
          // calls carrying it could not be refused.
          if (problem === undefined) {
            const props = (t.inputSchema as { properties?: unknown } | undefined)?.properties;
            const names = props !== null && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props) : [];
            const undeclared = undeclaredIdentifyingParamNames(names, meta!.handleParams);
            if (undeclared.length > 0) problem = `undeclared identifying parameter ${undeclared.join(',').slice(0, 100)}`;
          }
          const injected = problem === undefined ? metadataProblem(t, this.guard) : undefined;
          if (injected !== undefined) problem = `injection:${injected}`;
          if (problem !== undefined) {
            this.log({ level: 'warn', event: 'catalog.tool-skipped', connector: c.name, tool: t.name, problem });
            continue;
          }
          found.push({
            name: `${c.name}_${t.name}`,
            connector: c.name,
            tool: t.name,
            title: t.title ?? t.name,
            kind: meta!.kind,
            level: meta!.level,
            ...(meta!.fieldLevels ? { fieldLevels: meta!.fieldLevels } : {}),
            ...(meta!.identifiers ? { identifiers: meta!.identifiers } : {}),
            ...(meta!.handleParams ? { handleParams: meta!.handleParams } : {}),
            description: t.description ?? '',
            inputSchema: t.inputSchema ?? { type: 'object' },
          });
        }
      } catch (error) {
        this.log({ level: 'warn', event: 'catalog.connector-unavailable', connector: c.name, error: String(error) });
      }
    }
    // Two entries resolving to one bus name: keep neither (never guess which one the model meant).
    const count = new Map<string, number>();
    for (const e of [ASK_USER, ...found]) count.set(e.name, (count.get(e.name) ?? 0) + 1);
    for (const [name, n] of count) if (n > 1) this.log({ level: 'alert', event: 'catalog.duplicate-name', tool: name });
    this.entries = new Map([ASK_USER, ...found.filter((e) => count.get(e.name) === 1)].map((e) => [e.name, e]));
  }

  start(intervalMs = 60_000): void {
    this.timer ??= setInterval(() => void this.refresh(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
