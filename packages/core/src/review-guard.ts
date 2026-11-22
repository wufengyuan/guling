// Supervised input guard (spec 022 AC6 / AC13, REQ-DP-005): the spec 014 rules first, then the local supervisor (through
// the model gateway's /internal/review) on the units the rules left in place. A unit the supervisor flags replaces the
// original string or key it came from as a whole (spec 014 replacement semantics, numbered placeholder keys). Any
// failure of the review throws: the caller refuses (read: "服务暂不可用"; write execution: "结果暂无法展示…").
import { INJECTION_PLACEHOLDER, inspectValue, type GuardOptions, type InjectionHit } from './injection-guard.ts';
import { reviewUnits } from './review-units.ts';

/** Who the result is for (the gateway checks the instance belongs to the tenant). */
export interface ReviewContext {
  tenantId: string;
  spaceId: string;
  instanceId: string;
}
/** The review port: per unit whether it holds injection (and identifiers), in order; rejects on any failure. */
export type ReviewPort = (ctx: ReviewContext, units: string[], deadlineMs: number) => Promise<{ injection: boolean; identifiers: boolean }[]>;

export interface GuardResult {
  value: unknown;
  hits: InjectionHit[];
  tooLarge?: boolean;
}

/** `value` with every string and key in `flagged` replaced by the placeholder (keys: numbered placeholder keys). */
export function replaceUnits(value: unknown, flagged: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return flagged.has(value) ? INJECTION_PLACEHOLDER : value;
  if (Array.isArray(value)) return value.map((x) => replaceUnits(x, flagged));
  if (value === null || typeof value !== 'object') return value;
  const own = new Set(Object.keys(value));
  let n = 0;
  const placeholderKey = () => {
    let k: string;
    do k = `${INJECTION_PLACEHOLDER}#${++n}`;
    while (own.has(k));
    return k;
  };
  return Object.fromEntries(Object.entries(value).map(([k, x]) => [flagged.has(k) ? placeholderKey() : k, replaceUnits(x, flagged)]));
}

/** Rules, then the supervisor; `deadlineMs` per call (SUPERVISOR_TOOL_DEADLINE_MS or a shorter mount limit). */
export async function supervisedInspect(value: unknown, ctx: ReviewContext, o: { rules?: GuardOptions; review: ReviewPort; deadlineMs: number }): Promise<GuardResult> {
  const r = inspectValue(value, o.rules ?? {});
  if (r.tooLarge === true) return r;
  // Placeholders the rules wrote are not reviewed again.
  const units = reviewUnits(r.value).filter((u) => !u.text.startsWith(INJECTION_PLACEHOLDER));
  if (units.length === 0) return r;
  const verdicts = await o.review(ctx, units.map((u) => u.text), o.deadlineMs);
  if (verdicts.length !== units.length) throw new Error('review answer count');
  const flagged = new Set<string>();
  let count = 0;
  units.forEach((u, i) => {
    if (verdicts[i]!.injection) {
      count++;
      for (const s of u.sources) flagged.add(s);
    }
  });
  if (count === 0) return r;
  return { value: replaceUnits(r.value, flagged), hits: [...r.hits, { rule: 'supervisor', count }] };
}

/**
 * Spec 022 AC13: observed data-tool metadata (name, description, input schema) through the supervisor. Returns the
 * names of flagged tools; throws when the review fails (the caller keeps the previous observation this round).
 */
export async function reviewToolMetadata(tools: readonly { name: string; description?: string; inputSchema?: unknown }[], review: (units: string[]) => Promise<boolean[]>): Promise<Set<string>> {
  const per = tools.map((t) => reviewUnits({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null }).map((u) => u.text));
  const all = [...new Set(per.flat())];
  if (all.length === 0) return new Set();
  const flags = await review(all);
  if (flags.length !== all.length) throw new Error('review answer count');
  const flagged = new Set(all.filter((_, i) => flags[i]));
  return new Set(tools.filter((_, i) => per[i]!.some((u) => flagged.has(u))).map((t) => t.name));
}
