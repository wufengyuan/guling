// Data source credentials (spec 044 design 4.3, AC8; security M1): read by the runner itself with its own OpenBao role,
// which may only read `guling/data-sources/<this tenant>/*`. Values live in this process's memory only (Buffers zeroed when
// the sandbox stops); they reach the sandbox only through the inherited pipe, never a file, a spec or a log.
export interface CredentialReader {
  read(mount: 'kv', path: string, field: string): Promise<string>;
}

const REF = /^[a-z0-9][a-z0-9-]{2,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class CredentialUnavailable extends Error {}

/** KV v2 path of a credential reference (`guling/data-sources/<tenant>/<ref>`, field `value`). */
export function credentialPath(tenantId: string, ref: string): string {
  if (!UUID.test(tenantId) || !REF.test(ref)) throw new CredentialUnavailable('reference invalid');
  return `guling/data-sources/${tenantId}/${ref}`;
}

export class CredentialStore {
  private readonly reader: CredentialReader;
  private readonly tenantId: string;

  constructor(reader: CredentialReader, tenantId: string) {
    this.reader = reader;
    this.tenantId = tenantId;
  }

  /** `{ variable: value }` for a sandbox; any failure refuses the whole start (fail closed). */
  async load(credentials: readonly { env: string; ref: string }[]): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    try {
      for (const c of credentials) {
        const value = await this.reader.read('kv', credentialPath(this.tenantId, c.ref), 'value');
        if (Buffer.byteLength(value) < 8) throw new CredentialUnavailable('credential too short');
        out.set(c.env, Buffer.from(value, 'utf8'));
      }
    } catch (error) {
      wipe(out);
      throw error instanceof CredentialUnavailable ? error : new CredentialUnavailable('unavailable');
    }
    return out;
  }
}

/** Zeroes every buffer (on stop) and empties the map. */
export function wipe(m: Map<string, Buffer>): void {
  for (const b of m.values()) b.fill(0);
  m.clear();
}

/** The pipe payload: one JSON object `{ variable: value }` (written once, then the pipe is closed). */
export function pipePayload(m: Map<string, Buffer>): Buffer {
  const o: Record<string, string> = {};
  for (const [k, v] of m) o[k] = v.toString('utf8');
  return Buffer.from(JSON.stringify(o));
}
