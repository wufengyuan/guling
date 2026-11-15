// Spec 012 AC6: the master key file must hold exactly 32 bytes as 64 lowercase hex characters.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { rulePdp } from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import { composeDataPlane, parseHandleMasterKey } from '../src/composition.ts';

describe('REQ-DP-004 主密钥格式（规格 012 AC6）', () => {
  it('accepts 64 lowercase hex characters (trailing newline allowed) and refuses anything else', () => {
    expect(parseHandleMasterKey(`${'ab'.repeat(32)}\n`)).toHaveLength(32);
    for (const bad of ['', 'ab'.repeat(31), 'AB'.repeat(32), 'zz'.repeat(32), `${'ab'.repeat(32)}00`]) expect(() => parseHandleMasterKey(bad)).toThrow(/64/);
  });
});

describe('REQ-DP-002 组合根不注入 PDP（规格 017 AC6，ADR-0022）', () => {
  it('the production composition uses the rule PDP and never passes `pdp`', async () => {
    const signer = Ed25519TokenSigner.generate('data-plane').exportPem();
    const server = Ed25519TokenSigner.generate('server').exportPem();
    const dp = composeDataPlane({
      db: { appUrl: 'postgres://nobody:none@127.0.0.1:9/none' },
      serverInternalUrl: 'http://127.0.0.1:9',
      connectors: [],
      signingKeyPem: signer.privatePem!,
      serverPublicKeyPem: server.publicPem,
      mcp: { host: '127.0.0.1', port: 0 },
      internal: { host: '127.0.0.1', port: 0 },
      handleMasterKey: Buffer.alloc(32, 1),
    });
    try {
      expect((dp.bus as unknown as { pdp: unknown }).pdp).toBe(rulePdp);
    } finally {
      await dp.db.close();
    }
    const source = readFileSync(new URL('../src/composition.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bpdp\s*:/);
  });
});
