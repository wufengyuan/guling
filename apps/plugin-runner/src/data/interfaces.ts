// The runner's own interface addresses and control network subnets (spec 044 design 2.2, 4.7; security M6): reported in
// /v1/state, added to the always-denied set by the server, and re-read by the relay on every connection.
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

function prefixLength(netmask: string): number {
  if (netmask.includes(':')) return netmask.split(':').reduce((n, g) => n + (g === '' ? 0 : [...parseInt(g, 16).toString(2)].filter((b) => b === '1').length), 0);
  return netmask.split('.').reduce((n, o) => n + [...Number(o).toString(2)].filter((b) => b === '1').length, 0);
}

/** Network address of `address/prefix` (IPv4 only; IPv6 control subnets are reported as /128 of the address). */
function networkOf(address: string, prefix: number): string {
  const n = address.split('.').reduce((acc, o) => (acc << 8n) | BigInt(Number(o)), 0n);
  const mask = prefix === 0 ? 0n : ((1n << 32n) - 1n) ^ ((1n << BigInt(32 - prefix)) - 1n);
  const net = n & mask;
  return [24n, 16n, 8n, 0n].map((s) => String((net >> s) & 255n)).join('.');
}

export interface InterfaceView {
  addresses: string[];
  controlSubnets: string[];
}

/** All interface addresses; the subnets of the interfaces carrying `controlAddress` (the control listener's address). */
export function readInterfaces(controlAddress: string, read: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces): InterfaceView {
  const all = Object.values(read()).flatMap((list) => list ?? []);
  const addresses = [...new Set(all.map((i) => i.address.split('%')[0]!))].toSorted();
  const controlSubnets = all
    .filter((i) => i.address === controlAddress)
    .map((i) => (i.family === 'IPv4' ? `${networkOf(i.address, prefixLength(i.netmask))}/${prefixLength(i.netmask)}` : `${i.address.split('%')[0]}/128`));
  return { addresses, controlSubnets: [...new Set(controlSubnets)] };
}
