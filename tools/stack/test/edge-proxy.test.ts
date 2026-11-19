// Spec 042 AC2: edge's main listener only proxies Guling's server (the workbench never reaches a DSH web resource, a
// runtime host or an instance); the SSO listener (spec 016) proxies only Keycloak. Parses the working-tree nginx.conf.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const CONF = readFileSync(resolve(import.meta.dirname, '../../../deploy/compose/edge/nginx.conf'), 'utf8');

/** The top-level `server { … }` blocks with their listen port and every proxy_pass target. */
function servers(text: string): { listen: string[]; proxies: string[] }[] {
  const out: { listen: string[]; proxies: string[] }[] = [];
  const lines = text.replace(/#[^\n]*/g, '').split('\n');
  let depth = 0;
  let cur: { listen: string[]; proxies: string[] } | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (depth === 0 && /^server\s*\{/.test(line)) cur = { listen: [], proxies: [] };
    if (cur !== undefined) {
      const l = /^listen\s+([^;]+);/.exec(line);
      if (l && depth === 1) cur.listen.push(l[1]!.trim());
      const p = /^proxy_pass\s+([^;]+);/.exec(line);
      if (p) cur.proxies.push(p[1]!.trim());
    }
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (depth === 0 && cur !== undefined) {
      out.push(cur);
      cur = undefined;
    }
  }
  return out;
}

describe('规格 042 edge 反代目标', () => {
  it('REQ-CH-008 edge 只反代 server 的 /api/', () => {
    const all = servers(CONF);
    const main = all.find((s) => s.listen.includes('80'));
    expect(main, 'main listener').toBeDefined();
    expect(main!.proxies.length).toBeGreaterThan(0);
    expect([...new Set(main!.proxies)]).toEqual(['http://server:8080']);
    // The SSO listener (allow-listed): Keycloak only.
    const sso = all.find((s) => s.listen.includes('8081'));
    expect(sso, 'sso listener').toBeDefined();
    expect([...new Set(sso!.proxies)]).toEqual(['http://172.30.40.10:8080']);
    // No other listener exists.
    expect(all.map((s) => s.listen.join(',')).toSorted()).toEqual(['80', '8081']);
    expect(CONF).not.toMatch(/runtime-dsh|:18080|dsh-web/);
  });
});
