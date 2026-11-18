// CycloneDX 1.5 SBOM from the verified package list (spec 041 AC8): name, version, purl and the integrity as SHA-512.
// Deterministic (no time stamps; serial number derived from the archive hash), so the same archive gives the same SBOM.
import { createHash } from 'node:crypto';
import type { Triple } from './types.ts';

export const purlOf = (name: string, version: string) => `pkg:npm/${name.startsWith('@') ? `%40${name.slice(1)}` : name}@${version}`;

export function buildSbom(archiveSha256: string, packages: readonly Triple[]): Record<string, unknown> {
  const h = createHash('sha256').update(`guling-sbom:${archiveSha256}`).digest('hex');
  const serial = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const seen = new Set<string>();
  const components = [];
  for (const p of packages.toSorted((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))) {
    const purl = purlOf(p.name, p.version);
    if (seen.has(purl)) continue;
    seen.add(purl);
    const hex = Buffer.from(p.integrity.replace(/^sha512-/, ''), 'base64').toString('hex');
    components.push({ type: 'library', 'bom-ref': purl, name: p.name, version: p.version, purl, hashes: [{ alg: 'SHA-512', content: hex }] });
  }
  return { bomFormat: 'CycloneDX', specVersion: '1.5', version: 1, serialNumber: serial, metadata: { component: { type: 'application', name: 'guling-intake', version: archiveSha256.slice(0, 12) } }, components };
}

/** Maps Trivy JSON (`Results[].Vulnerabilities[]`) back onto the verified triples; unknown packages are ignored. */
export function vulnerabilitiesFrom(trivy: unknown, packages: readonly Triple[]): { id: string; severity: string; name: string; version: string; integrity: string }[] {
  const out = [];
  const results = (trivy as { Results?: unknown })?.Results;
  if (!Array.isArray(results)) return [];
  for (const r of results) {
    const vs = (r as { Vulnerabilities?: unknown })?.Vulnerabilities;
    if (!Array.isArray(vs)) continue;
    for (const v of vs) {
      const o = v as Record<string, unknown>;
      const p = packages.find((x) => x.name === o.PkgName && x.version === o.InstalledVersion);
      if (p === undefined || typeof o.VulnerabilityID !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(o.VulnerabilityID)) continue;
      const sev = typeof o.Severity === 'string' && ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(o.Severity) ? o.Severity : 'UNKNOWN';
      out.push({ id: o.VulnerabilityID, severity: sev, name: p.name, version: p.version, integrity: p.integrity });
    }
  }
  return out;
}
