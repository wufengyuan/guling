// Spec 021 review M2: production code never falls back to a default suite. CredentialService, WebSessionService and
// TenancyService take the suite as a required argument, and so do the A7 / A8 / A9 digest functions (compile-time). The
// services that still have an optional `suite` (default intl, test convenience) and the remaining defaulted helper
// (`detailSha256`) are checked here: every construction or call in production sources passes the suite explicitly.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'test' || name === 'dist' || name === 'generated' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.tsx?$/.test(name) && !name.endsWith('.test.ts')) yield p;
  }
}

/** The argument text of every `<head>(…)` occurrence (balanced parentheses; good enough for this repository's style). */
function calls(text: string, head: RegExp): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(head)) {
    let i = m.index + m[0].length - 1;
    let depth = 0;
    const start = i;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) break;
    }
    out.push(text.slice(start + 1, i));
  }
  return out;
}

const src = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const SERVICES = ['CredentialService', 'WebSessionService', 'TenancyService', 'PresetService', 'PluginService', 'MarketService', 'MarketIntakeWorker', 'DataPluginService', 'ModelGatewayService', 'WorkspaceService'];

describe('NFR-CMP-001 生产组合根不使用缺省套件', () => {
  it('NFR-CMP-001 生产组合根不使用缺省套件', () => {
    const missing: string[] = [];
    let seen = 0;
    for (const top of ['apps', 'tools']) {
      for (const file of sources(join(ROOT, top))) {
        const rel = relative(ROOT, file);
        if (rel.startsWith('apps/workbench/')) continue;
        const text = readFileSync(file, 'utf8');
        for (const svc of SERVICES) {
          for (const args of calls(text, new RegExp(`new ${svc}\\(`, 'g'))) {
            seen++;
            if (!/\bsuite\b/.test(args)) missing.push(`${rel}: new ${svc}(${args.slice(0, 60)}…)`);
          }
        }
      }
    }
    for (const top of ['apps', 'packages', 'tools']) {
      for (const file of sources(join(ROOT, top))) {
        const rel = relative(ROOT, file);
        const text = readFileSync(file, 'utf8');
        for (const args of calls(text, /\bdetailSha256\(/g)) if (!/,/.test(args) && !rel.endsWith('market/intake-decision.ts')) missing.push(`${rel}: detailSha256(${args})`);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(12);
    expect(missing).toEqual([]);
  });

  it('the A7 / A8 / A9 digest functions and the three credential services have no default suite', () => {
    expect(src('packages/core/src/credentials.ts')).toContain('constructor(store: CredentialStore, suite: CryptoSuite)');
    expect(src('packages/core/src/web-sessions.ts')).toContain('constructor(store: WebSessionStore, clock: Clock | undefined, suite: CryptoSuite)');
    expect(src('packages/core/src/tenancy.ts')).not.toMatch(/suite\?: CryptoSuite|deps\.suite \?\? INTL/);
    for (const [f, fn] of [['packages/core/src/data-plugins/confirmation.ts', 'toolSignature'], ['packages/core/src/plugins/rules.ts', 'manifestHash'], ['packages/core/src/plugins/rules.ts', 'bundleHash'], ['packages/core/src/presets/model.ts', 'presetContentHash'], ['packages/core/src/presets/render.ts', 'presetFileHash']] as const) {
      expect(src(f), fn).toMatch(new RegExp(`export function ${fn}\\([^)]*hash: HashFn\\)`));
    }
  });
});
