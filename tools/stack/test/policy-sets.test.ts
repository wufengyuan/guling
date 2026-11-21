// Spec 021 AC9 / AC12 (REQ-OPS-004): the intl policy set's increment for the software SM provider (each new pattern
// names every capability: the more specific pattern wins and capabilities do not merge) and the sm policy set, which
// only removes lines from the intl set (the revoked Transit signing, datakey and hmac capabilities).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '../../../deploy/compose/openbao/policies');
const paths = (text: string) => text.split('\n').filter((l) => l.startsWith('path '));
const read = (f: string) => readFileSync(join(DIR, f), 'utf8');

describe('REQ-OPS-004 intl 策略集的国密增量：每条新模式写出完整能力', () => {
  it('server: columns KEK and instruction HMAC key create + read; data plane: columns read, handles create + read; gateway its subtree', () => {
    expect(paths(read('guling-server.hcl'))).toEqual(expect.arrayContaining(['path "platform/data/server/kek-sm/columns/+/+" { capabilities = ["create", "read"] }', 'path "platform/data/server/hmac-sm/instructions/+/+" { capabilities = ["create", "read"] }']));
    const dp = paths(read('guling-data-plane.hcl'));
    expect(dp).toEqual(expect.arrayContaining(['path "platform/data/server/kek-sm/columns/+/+" { capabilities = ["read"] }', 'path "platform/data/data-plane/kek-sm/handles/+/+" { capabilities = ["create", "read"] }']));
    expect(dp.some((l) => l.includes('hmac-sm'))).toBe(false);
    expect(paths(read('guling-server.hcl')).some((l) => l.includes('kek-sm/handles'))).toBe(false);
    expect(paths(read('guling-model-gateway.hcl'))).toContain('path "platform/data/model-gateway/*" { capabilities = ["read"] }');
    // Nobody but guling-ops gets update on a version path (create-only: an existing path cannot be overwritten).
    for (const f of ['guling-server.hcl', 'guling-data-plane.hcl', 'guling-archiver.hcl', 'guling-model-gateway.hcl']) {
      for (const l of paths(read(f)).filter((x) => x.includes('-sm/'))) expect(l).not.toContain('"update"');
    }
  });
});

describe('REQ-OPS-004 sm 策略集只做删减', () => {
  const removed: Record<string, string[]> = {
    'guling-server.hcl': ['transit/sign/guling-model-token', 'transit/datakey/plaintext/guling-tenant-*', 'transit/hmac/guling-tenant-*'],
    'guling-archiver.hcl': ['transit/sign/guling-audit-checkpoint'],
    'guling-data-plane.hcl': ['transit/datakey/plaintext/guling-handles-*'],
    'guling-model-gateway.hcl': [],
    'guling-ops.hcl': [],
  };
  for (const [file, gone] of Object.entries(removed)) {
    it(`${file}: the intl set minus exactly ${gone.length} line(s), nothing added`, () => {
      const intl = paths(read(file));
      const sm = paths(read(join('sm', file)));
      expect(sm).toEqual(intl.filter((l) => !gone.some((g) => l.startsWith(`path "${g}"`))));
      expect(intl.length - sm.length).toBe(gone.length);
      // What sm keeps: Transit public keys and decrypt (alg 1 DEKs still unwrap).
      if (file === 'guling-server.hcl') expect(sm).toEqual(expect.arrayContaining(['path "transit/decrypt/guling-tenant-*" { capabilities = ["update"] }', 'path "transit/keys/guling-model-token" { capabilities = ["read"] }']));
      if (file === 'guling-archiver.hcl') expect(sm).toContain('path "transit/keys/guling-audit-checkpoint" { capabilities = ["read"] }');
    });
  }
});

// Spec 021 T020 (design "规格修订" section 4): the sm set carries main's data-source credential paths unchanged, and the
// stage 9 principals (personal / authoring / intake hosts, package source, plugin and data runners) never get an sm path:
// they refuse GULING_CRYPTO=sm before reading any key, and their policies (generated or absent) stay as in intl.
describe('NFR-SEC-003 sm 策略集与阶段 9 主体', () => {
  it('the data-source credential paths of guling-server and guling-ops are in the sm set unchanged', () => {
    for (const f of ['guling-server.hcl', 'guling-ops.hcl']) {
      const intl = paths(read(f)).filter((l) => l.includes('data-sources'));
      expect(intl.length, f).toBeGreaterThan(0);
      expect(paths(read(join('sm', f))).filter((l) => l.includes('data-sources')), f).toEqual(intl);
    }
  });

  it('no policy file exists for a stage 9 principal; the generated data runner policy names no Transit or sm path', async () => {
    const files = readdirSync(DIR);
    expect(files.filter((f) => /runtime|package-source|pkgsrc|plugin-runner|data-runner/.test(f))).toEqual([]);
    const { dataRunnerPolicy } = await import('../src/data-stack.ts');
    const text = dataRunnerPolicy('11111111-1111-4111-8111-111111111111');
    expect(text).not.toMatch(/transit\/|kek-sm|hmac-sm|platform\/|model-gateway/);
  });
});
