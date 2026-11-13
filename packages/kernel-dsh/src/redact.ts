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
