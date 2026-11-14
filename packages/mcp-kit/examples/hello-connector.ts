// The README's example: a read-only connector for a (synthetic) ward system. Run with
//   BUS_PUBLIC_KEY_FILE=… node packages/mcp-kit/examples/hello-connector.ts
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { Ed25519TokenSigner } from '@guling/crypto';
import { createConnector, type ConnectorTool } from '../src/index.ts';

/** Synthetic data only. The connector — not the bus — knows who is responsible for which patient. */
const PATIENTS = [
  { bed: '3-01', name: '测试患者甲', ward: '3 病区', doctor: 'dr-a' },
  { bed: '3-02', name: '测试患者乙', ward: '3 病区', doctor: 'dr-b' },
];

export const wardTools: ConnectorTool[] = [
  {
    name: 'bed_list',
    title: '病区床位',
    description: '列出病区的床位与患者（按数据范围过滤）。',
    kind: 'read',
    level: 'L3',
    fieldLevels: { 'beds[].bed': 'L1', 'beds[].ward': 'L1', 'beds[].name': 'L3' },
    inputSchema: { ward: z.string().min(1).max(20) },
    handler: ({ ward }, context) => {
      const mine = (p: (typeof PATIENTS)[number]) => context.scope === 'space' || p.doctor === context.memberId;
      return { beds: PATIENTS.filter((p) => p.ward === ward && mine(p)).map(({ bed, name, ward: w }) => ({ bed, name, ward: w })) };
    },
  },
];

export function wardConnector(publicPem: string, kid = 'data-plane') {
  return createConnector({ name: 'ward', verifier: Ed25519TokenSigner.fromPem(kid, undefined, publicPem), tools: wardTools });
}

if (import.meta.main) {
  const pem = readFileSync(process.env.BUS_PUBLIC_KEY_FILE ?? '', 'utf8');
  const running = await wardConnector(pem).listen(Number(process.env.PORT ?? 9101), process.env.HOST ?? '127.0.0.1');
  console.log(`ward connector at ${running.url}`);
}
