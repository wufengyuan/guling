// Tool directory (spec 010 AC1): the built-ins (ask_user, delegate_executor, kb_search) plus every connector tool whose
// `_meta.guling` is valid.
import { reviewUnits, statisticalIntakeProblem, toolIntakeProblem, type AggregateDecl, type DataLevel, type GuardOptions, type ListedTool, type ToolCatalog, type ToolDescriptor, type ToolKind } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';

export interface CatalogEntry extends ToolDescriptor {
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ConnectorRegistration {
  name: string;
  url: string;
  /** Spec 027 AC8: a deployment fact (never self-reported) — L1 tools must aggregate, L0 tools only from `l0Tools`. */
  statistical?: boolean;
  /** Only with `statistical`: the L0 tools taken in. */
  l0Tools?: string[];
  /** Spec 024 AC5 / AC7: a deployment fact (never self-reported); absent = `external`. */
  domain?: 'in-domain' | 'external';
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;

export const CONNECTOR_NAME = /^[a-z][a-z0-9-]{1,30}$/;
// `ask` / `kb` would let a connector's `<name>_<tool>` take a built-in's name (ask_user, kb_search).
const RESERVED = (name: string) => name.startsWith('guling') || name === 'ask' || name === 'kb';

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

/** Spec 024 AC2: the built-in that delegates to a Guling-hosted executor (hidden where delegation is not offered). */
export const DELEGATE_EXECUTOR: CatalogEntry = {
  name: 'delegate_executor',
  connector: null,
  tool: 'delegate_executor',
  title: '委派古灵执行者',
  kind: 'read',
  level: 'L0',
  description: '把只读取数与整理交给古灵托管的执行者。立即返回执行者编号，不等待结果；结果稍后作为新消息发给你。',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', minLength: 1, maxLength: 4000 },
      tools: { type: 'array', maxItems: 20, items: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,95}$' } },
    },
    required: ['task'],
    additionalProperties: false,
  },
};

/**
 * Spec 056 P1: the built-in knowledge base search of the session's own space. Declared L2 (the highest level a knowledge
 * document may hold): the bus reads only documents within the session's allowed level, and a personal instance whose
 * domain-only flag is stale is refused it like any other L2 tool.
 */
export const KB_SEARCH: CatalogEntry = {
  name: 'kb_search',
  connector: null,
  tool: 'kb_search',
  title: '检索本空间知识库',
  kind: 'read',
  level: 'L2',
  description: '在本空间知识库（每份文档的当前版本）中按关键词检索，返回至多 5 段原文及出处（文档、版本、段号、所在标题）。回答引用时请注明出处。',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: 200, description: '检索词，空格分隔' } },
    required: ['query'],
    additionalProperties: false,
  },
};

/** Refuses bad registrations at start (fail fast); reserved names would let a connector impersonate a service. */
export function validateRegistrations(list: unknown): ConnectorRegistration[] {
  if (!Array.isArray(list)) throw new Error('CONNECTORS must be a JSON array');
  const seen = new Set<string>();
  // Security re-review: the lake connector's host is served under the name `lake` only (another name would escape the
  // statistical declaration that M3 forces on `lake`).
  const lakeEntry = (list as { name?: unknown; url?: unknown }[]).find((c) => c !== null && typeof c === 'object' && c.name === 'lake');
  const lakeHost = lakeEntry === undefined ? undefined : new URL(String(lakeEntry.url)).hostname;
  if (lakeHost !== undefined) {
    for (const c of list as { name?: unknown; url?: unknown }[]) {
      if (c?.name !== 'lake' && new URL(String(c?.url)).hostname === lakeHost) throw new Error(`connector ${String(c?.name)} points at the lake connector's host (register it only as lake)`);
    }
  }
  return list.map((c: { name?: unknown; url?: unknown; statistical?: unknown; l0Tools?: unknown; domain?: unknown }) => {
    const name = String(c.name);
    if (!CONNECTOR_NAME.test(name) || RESERVED(name)) throw new Error(`connector name not allowed: ${name}`);
    // `p-` is the plugin namespace (spec 038 AC2): an operator-deployed connector can never take a plugin's name.
    if (name.startsWith('p-')) throw new Error(`connector name not allowed (plugin namespace p-): ${name}`);
    // `dp-` is the data plugins' handle namespace (spec 044, `dataHandleNamespace`): never a static connector's name.
    if (name.startsWith('dp-')) throw new Error(`connector name not allowed (data plugin namespace dp-): ${name}`);
    if (seen.has(name)) throw new Error(`duplicate connector: ${name}`);
    seen.add(name);
    const url = new URL(String(c.url));
    if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '' || url.search !== '') throw new Error(`connector url not allowed: ${name}`);
    if (c.statistical !== undefined && typeof c.statistical !== 'boolean') throw new Error(`connector statistical must be a boolean: ${name}`);
    if (c.l0Tools !== undefined && (c.statistical !== true || !Array.isArray(c.l0Tools) || c.l0Tools.length > 16 || !c.l0Tools.every((t) => typeof t === 'string' && TOOL_NAME.test(t)))) throw new Error(`connector l0Tools not allowed: ${name}`);
    // Spec 027 security M3: `lake` is always statistical with exactly its dictionary as L0 tool (deployment fact).
    if (name === 'lake' && !(c.statistical === true && Array.isArray(c.l0Tools) && c.l0Tools.length === 1 && c.l0Tools[0] === 'icd_lookup')) throw new Error('connector lake must be statistical with l0Tools ["icd_lookup"]');
    // Spec 024: `domain` is in-domain or external (default external); anything else refuses to start.
    if (c.domain !== undefined && c.domain !== 'in-domain' && c.domain !== 'external') throw new Error(`connector domain must be in-domain or external: ${name}`);
    return { name, url: url.toString(), ...(c.domain === 'in-domain' ? { domain: 'in-domain' as const } : {}), ...(c.statistical === true ? { statistical: true, ...(c.l0Tools === undefined ? {} : { l0Tools: [...(c.l0Tools as string[])] }) } : {}) };
  });
}

/**
 * Spec 038 design 5: strings that a connector or plugin chose (tool names, problem texts) are logged without control
 * characters and cut to 64 characters, so a hostile manifest cannot forge or flood log lines.
 */
export function logSafe(value: unknown, max = 64): string {
  // eslint-disable-next-line no-control-regex
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Top-level parameter names of a listed tool's input schema. */
function inputParamsOf(t: ListedTool): string[] {
  const props = (t.inputSchema as { properties?: unknown } | undefined)?.properties;
  return props !== null && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props) : [];
}

type Rpc = (url: string, token: string, method: string, params?: Record<string, unknown>) => Promise<unknown>;

export class RegistryCatalog implements ToolCatalog {
  private entries = new Map<string, CatalogEntry>([[ASK_USER.name, ASK_USER], [DELEGATE_EXECUTOR.name, DELEGATE_EXECUTOR], [KB_SEARCH.name, KB_SEARCH]]);
  private timer: NodeJS.Timeout | undefined;
  private readonly connectors: ConnectorRegistration[];
  private readonly signer: ServiceTokenSigner;
  private readonly rpc: Rpc;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly guard: GuardOptions;
  /** Spec 022 AC6: the local supervisor on tool metadata (per unit: injection); rejects when unavailable. */
  private readonly review: ((units: string[]) => Promise<boolean[]>) | undefined;

  constructor(deps: { connectors: ConnectorRegistration[]; signer: ServiceTokenSigner; rpc: Rpc; log?: (e: Record<string, unknown>) => void; guard?: GuardOptions; review?: (units: string[]) => Promise<boolean[]> }) {
    this.review = deps.review;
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
      const before = found.length;
      try {
        const token = this.signer.sign({ sub: 'data-plane', aud: c.name, typ: 'catalog' }, 60);
        const result = (await this.rpc(c.url, token, 'tools/list')) as { tools?: ListedTool[] };
        for (const t of result.tools ?? []) {
          const meta = t._meta?.guling as { kind: ToolKind; level: DataLevel; fieldLevels?: Record<string, DataLevel>; identifiers?: Record<string, string>; handleParams?: Record<string, string>; aggregate?: AggregateDecl; revision?: string } | undefined;
          const problem = toolIntakeProblem(c.name, t, this.guard) ?? statisticalIntakeProblem(t.name, meta, c) ?? (meta?.aggregate !== undefined && c.statistical !== true ? 'aggregate-not-statistical' : undefined);
          if (problem !== undefined) {
            this.log({ level: 'warn', event: 'catalog.tool-skipped', connector: c.name, tool: logSafe(t.name), problem: logSafe(problem) });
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
            ...(meta!.aggregate ? { aggregate: meta!.aggregate } : {}),
            ...(meta!.revision ? { revision: meta!.revision } : {}),
            ...(c.statistical === true ? { statistical: true, inputParams: inputParamsOf(t) } : {}),
            connectorInDomain: c.domain === 'in-domain',
            description: t.description ?? '',
            inputSchema: t.inputSchema ?? { type: 'object' },
          });
        }
        if (this.review !== undefined) await this.supervise(c.name, found, before);
      } catch (error) {
        found.length = before;
        this.log({ level: 'warn', event: 'catalog.connector-unavailable', connector: c.name, error: logSafe(error, 200) });
      }
    }
    // Two entries resolving to one bus name: keep neither (never guess which one the model meant).
    const count = new Map<string, number>();
    for (const e of [ASK_USER, DELEGATE_EXECUTOR, KB_SEARCH, ...found]) count.set(e.name, (count.get(e.name) ?? 0) + 1);
    for (const [name, n] of count) if (n > 1) this.log({ level: 'alert', event: 'catalog.duplicate-name', tool: name });
    // Built-ins are always kept (a connector can no longer take their names; see RESERVED).
    this.entries = new Map([ASK_USER, DELEGATE_EXECUTOR, KB_SEARCH, ...found.filter((e) => count.get(e.name) === 1)].map((e) => [e.name, e]));
  }

  /**
   * Spec 022 AC6: the connector's new entries (found[from…]) after the rules — title, description and input schema
   * through the supervisor. A flagged tool is not taken (`injection:supervisor`); a failed review throws, so this round
   * takes none of the connector's tools.
   */
  private async supervise(connector: string, found: CatalogEntry[], from: number): Promise<void> {
    const entries = found.slice(from);
    const perTool = entries.map((e) => reviewUnits({ title: e.title, description: e.description, inputSchema: e.inputSchema }).map((u) => u.text));
    const all = [...new Set(perTool.flat())];
    const flags = await this.review!(all);
    if (flags.length !== all.length) throw new Error('review answer count');
    const flagged = new Set(all.filter((_, i) => flags[i]));
    const kept = entries.filter((e, i) => {
      if (!perTool[i]!.some((u) => flagged.has(u))) return true;
      this.log({ level: 'warn', event: 'catalog.tool-skipped', connector, tool: logSafe(e.tool), problem: 'injection:supervisor' });
      return false;
    });
    found.splice(from, entries.length, ...kept);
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
