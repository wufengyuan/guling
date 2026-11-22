// Spec 022 AC2: `auth: platform` backend keys, read once at start-up from OpenBao
// (`platform/model-gateway/backends/<name>#api_key`) and kept in memory only. Any failed read refuses to start; the error
// names the backend, never the key.
import type { ModelBackends } from '@guling/core';

export class PlatformKeyUnavailable extends Error {
  override name = 'PlatformKeyUnavailable';
  readonly backend: string;
  constructor(backend: string) {
    super(`platform key of backend ${backend} unavailable`);
    this.backend = backend;
  }
}

export async function loadPlatformKeys(backends: ModelBackends, read: (path: string) => Promise<string>): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const [name, b] of backends) {
    if (b.auth !== 'platform') continue;
    let key: string;
    try {
      key = await read(`model-gateway/backends/${name}`);
    } catch {
      throw new PlatformKeyUnavailable(name);
    }
    if (key.length === 0) throw new PlatformKeyUnavailable(name);
    keys.set(name, key);
  }
  return keys;
}
