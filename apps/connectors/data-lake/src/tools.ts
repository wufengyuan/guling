// The lake connector's tools (spec 027 AC5 / AC6 / AC7): one mcp-kit tool `lake_<template>` per catalog template.
// Order per call: caller context (level from the token) → tenant binding → source enabled → hourly budget → row scope →
// compile → choose the role by level → query (read-only, checked session) → truncation / disclosure control → result
// with `_meta.guling.sourceRole`. Failures are fixed-text `ToolFailure`s with a code.
import { z, type ZodRawShape, type ZodType } from 'zod';
import { withResultMeta, type CallerContext, type ConnectorTool } from '@guling/mcp-kit';
import type { Bindings, LakeSource } from './bindings.ts';
import type { HourlyBudget } from './budget.ts';
import { maxLevel, minLevel, toolLevel, toolMeta, type Catalog, type Level, type Param, type RowsTemplate } from './catalog.ts';
import { careTeam, compileAggregate, compileRows, snake } from './compile.ts';
import type { LakeDriver, Role, Row } from './driver.ts';
import { lakeFailure } from './errors.ts';
import { disclose } from './sdc.ts';

export const CONNECTOR_NAME = 'lake';
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const CODE_PREFIX = /^[A-Z][0-9A-Z.]{0,7}$/;
const HANDLE_VALUE = /^[A-Za-z0-9_-]{1,64}$/;
const UNIVERSE_TTL_MS = 10 * 60_000;

const n = (rs: Row[] | undefined): number => (typeof rs?.[0]?.n === 'number' ? rs[0].n : Number.NaN);

export interface LakeDeps {
  catalog: Catalog;
  bindings: Bindings;
  driver: LakeDriver;
  monitor: { isEnabled(source: string): boolean };
  budget: HourlyBudget;
  log?: (e: Record<string, unknown>) => void;
  now?: () => number;
}

function schemaOf(p: Param): ZodType {
  const base = p.kind === 'enum' ? z.enum(p.values as [string, ...string[]]) : p.kind === 'month' ? z.string().regex(MONTH) : p.kind === 'codePrefix' ? z.string().regex(CODE_PREFIX) : z.string().regex(HANDLE_VALUE);
  return p.required ? base : base.optional();
}

/** The data source role for a call: max(L1, min(level, tool level)); L3 unconfigured → L2 (L3 columns then invisible). */
export function roleFor(level: Level, tool: Level, source: LakeSource): Role {
  const role = maxLevel('L1', minLevel(level, tool)) as Role;
  return role === 'L3' && source.roles.L3 === undefined ? 'L2' : role;
}

export function lakeTools(deps: LakeDeps): ConnectorTool[] {
  const { catalog } = deps;
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? Date.now;
  const universes = new Map<string, { n: number; at: number }>();

  async function rows(name: string, t: RowsTemplate, args: Record<string, unknown>, ctx: CallerContext, source: LakeSource, rowScope: string): Promise<unknown> {
    const view = catalog.views[t.view]!;
    let scope: { column: string; team: number } | null = null;
    if (view.subject === 'person') {
      // Spec 027 AC2: non-synthetic sources are `none` — row templates refuse; `space-only` has no own scope.
      if (rowScope === 'none' || (ctx.scope === 'own' && rowScope === 'space-only')) throw lakeFailure('lake-scope');
      if (ctx.scope === 'own') scope = { column: view.scopeColumn!, team: careTeam(ctx.tenantId, ctx.memberId) };
    }
    const role = roleFor(ctx.level, toolLevel(t, view), source);
    const compiled = compileRows(catalog, name, source.schema, args, { visible: role, scope });
    const [found = []] = await deps.driver.query(source, role, [compiled]);
    if (found.length === 0 && Object.values(t.params).some((p) => p.kind === 'handle')) throw lakeFailure('lake-not-found');
    const out = found.slice(0, t.maxRows).map((r: Row) =>
      Object.fromEntries(Object.entries(t.output).map(([k, o]) => {
        const v = r[snake(k)] ?? null;
        return [k, typeof v === 'string' && o.maxChars !== undefined && v.length > o.maxChars ? `${v.slice(0, o.maxChars - 1)}…` : v];
      })),
    );
    return withResultMeta({ rows: out, truncated: found.length > t.maxRows }, { sourceRole: role });
  }

  async function aggregate(name: string, args: Record<string, unknown>, ctx: CallerContext, source: LakeSource): Promise<unknown> {
    const c = compileAggregate(catalog, name, source.schema, args);
    const rangeKey = `${source.name}|${JSON.stringify(c.universe.values)}`;
    const cached = universes.get(rangeKey);
    const fresh = cached !== undefined && now() - cached.at < UNIVERSE_TTL_MS;
    const result = await deps.driver.query(source, 'L1', fresh ? [c.cells, c.population] : [c.cells, c.population, c.universe]);
    const universe = fresh ? cached.n : n(result[2]);
    if (!fresh) {
      universes.set(rangeKey, { n: universe, at: now() });
      if (universes.size > 1000) universes.delete(universes.keys().next().value!);
    }
    const population = n(result[1]);
    if (!Number.isFinite(population) || !Number.isFinite(universe)) throw lakeFailure('lake-unavailable');
    let d;
    try {
      d = disclose(catalog, name, args, { rows: result[0] ?? [], population, universe });
    } catch (error) {
      if ((error as { code?: string }).code === 'lake-narrow') deps.budget.narrow(ctx.tenantId, ctx.memberId);
      throw error;
    }
    if (d.outOfDomain > 0) log({ level: 'warn', event: 'lake.out-of-domain', source: source.name, tool: name, rows: d.outOfDomain });
    return withResultMeta({ cells: d.cells, total: d.total }, { sourceRole: 'L1' });
  }

  return Object.entries(catalog.templates).map(([name, t]) => {
    const meta = toolMeta(catalog, name);
    const inputSchema: ZodRawShape = Object.fromEntries(Object.entries(t.params).map(([k, p]) => [k, schemaOf(p)]));
    return {
      name,
      title: t.title,
      description: t.description,
      kind: 'read',
      level: meta.level,
      revision: meta.revision,
      ...(meta.fieldLevels === undefined ? {} : { fieldLevels: meta.fieldLevels }),
      ...(meta.identifiers === undefined ? {} : { identifiers: meta.identifiers }),
      ...(meta.handleParams === undefined ? {} : { handleParams: meta.handleParams }),
      ...(meta.aggregate === undefined ? {} : { aggregate: meta.aggregate }),
      inputSchema,
      async handler(args: Record<string, unknown>, ctx: CallerContext) {
        const binding = deps.bindings.bindingFor(ctx.tenantId);
        if (binding === undefined) throw lakeFailure('lake-unbound');
        if (!deps.monitor.isEnabled(binding.source.name)) throw lakeFailure('lake-source-disabled');
        const verdict = deps.budget.take(ctx.tenantId, ctx.sessionId, ctx.memberId, t.mode === 'aggregate');
        if (verdict !== 'ok') throw lakeFailure(verdict);
        return t.mode === 'rows' ? rows(name, t, args, ctx, binding.source, binding.rowScope) : aggregate(name, args, ctx, binding.source);
      },
    } satisfies ConnectorTool;
  });
}
