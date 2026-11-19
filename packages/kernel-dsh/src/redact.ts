import { TOOL_TITLE_MAX } from '@guling/kernel-port';

const SENSITIVE_KEY = /^(headers|authorization|cookie|set-cookie|x-guling-.*|api[-_]?key)$/i;
const CREDENTIAL_VALUE = /gls_[A-Za-z0-9_-]{16,}/g;

/** Deep-copies `value`, masking header/credential fields and any session-credential-looking strings. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[TRUNCATED]';
  if (typeof value === 'string') return value.replace(CREDENTIAL_VALUE, '[REDACTED]');
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    return out;
  }
  return value;
}

export function redactText(text: string): string {
  return text.replace(CREDENTIAL_VALUE, '[REDACTED]');
}

// Bidi controls and zero-width characters are display hazards in reported names and paths (spec 042 security review).
// oxlint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** A kernel-reported display string (tool title, tool name, path): control / bidi / zero-width stripped, redacted, capped. */
export function displayText(value: unknown, max = TOOL_TITLE_MAX): string {
  return typeof value === 'string' ? redactText(value.replace(UNSAFE_DISPLAY_CHARS, '')).slice(0, max) : '';
}
