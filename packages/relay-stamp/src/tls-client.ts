// Client identity of a personal listener connection (spec 039 design 7 / 8): the verified client certificate must carry
// the clientAuth EKU and exactly one `DNS:<host id>` SAN naming a host of the manifest.
import type { TLSSocket } from 'node:tls';

const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

export function clientHostOf(socket: TLSSocket, hosts: ReadonlySet<string>): string | undefined {
  if (!socket.authorized) return undefined;
  const cert = socket.getPeerCertificate();
  if (cert === null || typeof cert !== 'object' || !('subjectaltname' in cert)) return undefined;
  const eku = (cert as { ext_key_usage?: string[] }).ext_key_usage ?? [];
  if (!eku.includes(CLIENT_AUTH)) return undefined;
  const sans = String(cert.subjectaltname ?? '').split(',').map((s) => s.trim());
  if (sans.length !== 1 || !sans[0]!.startsWith('DNS:')) return undefined;
  const id = sans[0]!.slice(4);
  return hosts.has(id) ? id : undefined;
}
