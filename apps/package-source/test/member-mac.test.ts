// Spec 021 table A A17 (coordinator decisions 1, 4): the package source's log digest of the member is an HMAC under a key
// that exists only in the process's memory — not linkable across restarts — and the package source has no OpenBao or
// Transit access at all.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INTL } from '@guling/crypto';
import { processMemberMac } from '../src/server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const MEMBER = '0f0e0d0c-0b0a-4908-8706-050403020100';

describe('NFR-CMP-001 包源成员摘要为每进程密钥 HMAC', () => {
  it('NFR-CMP-001 包源成员摘要为每进程密钥 HMAC', () => {
    const a = processMemberMac(INTL);
    const b = processMemberMac(INTL);
    // Same process (same function): stable, 12 hex; two starts: unrelated digests of the same member.
    expect(a(MEMBER)).toBe(a(MEMBER));
    expect(a(MEMBER)).toMatch(/^[0-9a-f]{12}$/);
    expect(a(MEMBER)).not.toBe(b(MEMBER));
    // Never the keyless SHA-256 prefix of the member id.
    expect(a(MEMBER)).not.toBe(createHash('sha256').update(MEMBER).digest('hex').slice(0, 12));
    // The key is the suite's HMAC (intl HMAC-SHA256) over the member id.
    const key = Buffer.alloc(32, 7);
    expect(processMemberMac(INTL, key)(MEMBER)).toBe(INTL.hmac(key, Buffer.from(MEMBER)).toString('hex').slice(0, 12));
  });

  it('NFR-CMP-001 包源没有 OpenBao 策略，源码不连接密钥服务，入口每进程生成一次密钥', () => {
    const policies = join(ROOT, 'deploy/compose/openbao/policies');
    expect(readdirSync(policies).some((f) => f.includes('package-source') || f.includes('pkgsrc'))).toBe(false);
    expect(existsSync(join(policies, 'sm'))).toBe(true);
    for (const f of readdirSync(join(ROOT, 'apps/package-source/src'))) {
      const text = readFileSync(join(ROOT, 'apps/package-source/src', f), 'utf8');
      expect(text, f).not.toMatch(/connectSecrets|transit\//);
      expect(text, f).not.toMatch(/createHash\(/);
    }
    const main = readFileSync(join(ROOT, 'apps/package-source/src/main.ts'), 'utf8');
    expect(main.match(/processMemberMac\(/g)).toHaveLength(1);
  });
});
