// Spec 041 T004: the SBOM is a deterministic function of the verified package list; Trivy output maps back onto triples.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildSbom, purlOf, vulnerabilitiesFrom } from '../src/index.ts';

const integ = (s: string) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const P = [{ name: '@acme/root', version: '1.0.0', integrity: integ('r') }, { name: 'lodash', version: '4.17.20', integrity: integ('l') }];

describe('SBOM', () => {
  it('NFR-SEC-010 漏洞扫描的输入由已核对的包清单生成（确定性）', () => {
    const a = JSON.stringify(buildSbom('a'.repeat(64), P));
    expect(JSON.stringify(buildSbom('a'.repeat(64), P.toReversed()))).toBe(a);
    expect(JSON.stringify(buildSbom('b'.repeat(64), P))).not.toBe(a);
    const s = buildSbom('a'.repeat(64), P) as { components: { purl: string; hashes: { content: string }[] }[]; specVersion: string };
    expect(s.specVersion).toBe('1.5');
    expect(s.components.map((c) => c.purl)).toEqual(['pkg:npm/%40acme/root@1.0.0', 'pkg:npm/lodash@4.17.20']);
    expect(s.components[1]!.hashes[0]!.content).toBe(Buffer.from(P[1]!.integrity.slice(7), 'base64').toString('hex'));
    expect(purlOf('x', '1.0.0')).toBe('pkg:npm/x@1.0.0');
  });
  it('NFR-SEC-010 Trivy 结果只映射回已核对的三元组', () => {
    const trivy = { Results: [{ Vulnerabilities: [{ PkgName: 'lodash', InstalledVersion: '4.17.20', VulnerabilityID: 'CVE-2021-23337', Severity: 'HIGH' }, { PkgName: 'ghost', InstalledVersion: '1.0.0', VulnerabilityID: 'CVE-1', Severity: 'CRITICAL' }, { PkgName: 'lodash', InstalledVersion: '4.17.20', VulnerabilityID: '<script>', Severity: 'HIGH' }] }] };
    expect(vulnerabilitiesFrom(trivy, P)).toEqual([{ id: 'CVE-2021-23337', severity: 'HIGH', ...P[1] }]);
    expect(vulnerabilitiesFrom({}, P)).toEqual([]);
  });
});
