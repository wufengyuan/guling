// Per-model reply caps (2026-11-29, spec 054 note): the most reply tokens a model's backend accepts. The kernel profile
// asks for at most this (KernelProfile `maxTokens`) and the model gateway clamps `max_tokens` / `max_completion_tokens`
// to it before forwarding (a safety net: an over-limit request is refused upstream with 400). A value set in 设置 › 模型
// wins; otherwise a default by model name family; unknown models get a conservative default. A leaf module.

/** Bounds of a value set by an admin or a member (tokens). */
export const MIN_OUTPUT_TOKENS = 256;
export const MAX_OUTPUT_TOKENS = 1_048_576;
/** A model whose family is not known: DeepSeek-type endpoints allow only 8 Ki. */
export const UNKNOWN_MODEL_MAX_OUTPUT_TOKENS = 8192;
/** The platform default model (`guling-default`, the deployment's in-domain backend): the cap used before per-model caps. */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_768;

/** Name families, first match wins (lower-cased backend model name). */
const FAMILIES: readonly (readonly [RegExp, number])[] = [
  // Claude Haiku 4.5: 64 000 output tokens.
  [/claude.*haiku.*4[._-]5|claude.*4[._-]5.*haiku/, 64_000],
  // Claude 3 / 3.5: 4 096 and 8 192.
  [/claude-3-(?:haiku|opus|sonnet)/, 4096],
  [/claude-3[._-]5/, 8192],
  // Other Claude models: 32 000 (Opus 4 / 4.1 allow exactly that; later models allow more).
  [/claude/, 32_000],
  // DeepSeek: the reasoner allows 64 Ki (32 Ki by default); chat and others 8 Ki.
  [/deepseek-(?:reasoner|r1)/, 32_768],
  [/deepseek/, 8192],
];

/** The default reply cap of a backend model name (no value set). */
export function defaultMaxOutputTokens(backendModel: string): number {
  const name = typeof backendModel === 'string' ? backendModel.toLowerCase() : '';
  for (const [re, cap] of FAMILIES) if (re.test(name)) return cap;
  return UNKNOWN_MODEL_MAX_OUTPUT_TOKENS;
}

/** A value an admin or member may set: an integer within the bounds. */
export const outputTokensOk = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_OUTPUT_TOKENS && v <= MAX_OUTPUT_TOKENS;

/** The cap in force: the set value when valid, else the name-family default. */
export function effectiveMaxOutputTokens(set: number | null | undefined, backendModel: string): number {
  return outputTokensOk(set) ? set : defaultMaxOutputTokens(backendModel);
}

/** The request fields naming a reply cap (OpenAI chat completions). */
const CAP_FIELDS = ['max_tokens', 'max_completion_tokens'] as const;

/**
 * The model gateway's safety net: every reply-cap field present (not null) becomes at most `cap`; a value that is not a
 * positive integer within the cap (a string, a fraction, 0, a negative or larger number) is replaced by `cap`. Absent or
 * null fields are left alone (the backend's own default applies). Returns a new object; `body` is not changed.
 */
export function clampOutputTokens<T extends Record<string, unknown>>(body: T, cap: number): T {
  const limit = Number.isInteger(cap) && cap > 0 ? cap : UNKNOWN_MODEL_MAX_OUTPUT_TOKENS;
  let out: T | undefined;
  for (const f of CAP_FIELDS) {
    if (!Object.hasOwn(body, f)) continue;
    const v = body[f];
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= limit) continue;
    out ??= { ...body };
    (out as Record<string, unknown>)[f] = limit;
  }
  return out ?? body;
}
