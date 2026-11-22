// Review units (spec 022 AC5, design 3): the pieces of a request body or a tool result that the local supervisor model
// reviews. The data plane and the egress check cut the same value into the same units, so a verdict written by the
// data plane is found again at egress ("review once").
//
// - every string and object key with a letter (\p{L}) and at least 2 code points;
// - single-letter siblings (direct children of one object or array, keys included) joined in order into one unit;
// - a string that parses as a JSON object or array: its strings and keys, AND its raw view (JSON structure characters
//   replaced by spaces: duplicate keys and long numbers cannot hide text, security review H2) — except when the raw
//   text is exactly the canonical serialisation of the parsed value, which then holds nothing the parsed units miss;
// - a unit longer than 2000 characters is cut into windows of 2000 overlapping by 200.

export interface ReviewUnit {
  /** The text the supervisor sees (one window). */
  text: string;
  /** The original strings / keys the unit came from (a flagged unit replaces them as a whole, spec 014 semantics). */
  sources: string[];
}

export const UNIT_WINDOW = 2000;
export const UNIT_OVERLAP = 200;
const MAX_NESTED_JSON = 1024 * 1024;
const LETTER = /\p{L}/u;
const codePoints = (s: string) => {
  let n = 0;
  for (const _ of s) if (++n >= 2) return n;
  return n;
};

/** The raw view of JSON text: structure characters replaced by spaces (same characters as the egress rules). */
export const rawJsonView = (raw: string) => raw.replace(/[[\]{},:"]/g, ' ');

/** Windows of a long text (2000, overlap 200); the text itself when short enough. */
export function windows(text: string): string[] {
  if (text.length <= UNIT_WINDOW) return [text];
  const out: string[] = [];
  for (let at = 0; ; at += UNIT_WINDOW - UNIT_OVERLAP) {
    out.push(text.slice(at, at + UNIT_WINDOW));
    if (at + UNIT_WINDOW >= text.length) return out;
  }
}

/** JSON text (object or array) parsed, or undefined. */
export function parseNestedJson(s: string): unknown {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('[')) || t.length > MAX_NESTED_JSON) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

/** Collects units; identical texts become one unit with merged sources. */
export class UnitCollector {
  private readonly byText = new Map<string, ReviewUnit>();

  add(text: string, source: string): void {
    for (const w of windows(text)) {
      const u = this.byText.get(w);
      if (u === undefined) this.byText.set(w, { text: w, sources: [source] });
      else if (!u.sources.includes(source)) u.sources.push(source);
    }
  }

  /** One string (value or key): a unit when long enough and lettered; nested JSON per the rules above. */
  string(s: string, opts: { rawView?: 'auto' | 'always' | 'never' | 'only'; source?: string } = {}): void {
    const source = opts.source ?? s;
    const parsed = parseNestedJson(s);
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
      if (opts.rawView !== 'only') this.value(parsed, source);
      const mode = opts.rawView ?? 'auto';
      if (mode === 'always' || mode === 'only' || (mode === 'auto' && JSON.stringify(parsed) !== s)) {
        const view = rawJsonView(s);
        if (LETTER.test(view)) this.add(view, source);
      }
      return;
    }
    if (opts.rawView === 'only') return;
    if (codePoints(s) >= 2 && LETTER.test(s)) this.add(s, source);
  }

  /**
   * A value; `source` (nested JSON) names the outer string that holds it. Single letters anywhere in the value (any
   * container depth, keys included) are joined in document order into one unit (security review L3).
   */
  value(v: unknown, source?: string): void {
    // Two joins: values only (a name split over fields) and keys with values (a name split over keys).
    const singles: string[] = [];
    const all: string[] = [];
    const visit = (x: string, key = false) => {
      if (codePoints(x) === 1) {
        if (LETTER.test(x)) {
          all.push(x);
          if (!key) singles.push(x);
        }
        return;
      }
      this.string(x, source === undefined ? {} : { source });
    };
    const walk = (x: unknown): void => {
      if (typeof x === 'string') visit(x);
      else if (Array.isArray(x)) for (const y of x) walk(y);
      else if (x !== null && typeof x === 'object')
        for (const [k, y] of Object.entries(x)) {
          visit(k, true);
          walk(y);
        }
    };
    walk(v);
    for (const list of [singles, all]) {
      if (list.length < 2) continue;
      // The merged unit replaces the single letters themselves.
      for (const w of windows(list.join(' '))) {
        const u = this.byText.get(w);
        if (u === undefined) this.byText.set(w, { text: w, sources: source === undefined ? [...new Set(list)] : [source] });
      }
    }
  }

  units(): ReviewUnit[] {
    return [...this.byText.values()];
  }
}

/** All review units of a value (request body, tool result or plain text). */
export function reviewUnits(value: unknown): ReviewUnit[] {
  const c = new UnitCollector();
  c.value(value);
  return c.units();
}
