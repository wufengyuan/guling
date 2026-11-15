#!/usr/bin/env node
// NFR-PERF-002 / spec 020 AC15: single-shot column encryption costs, in-process (no database, no Transit).
//   - derive: one HKDF-SHA256 derivation (cache miss path);
//   - seal / open 1 KiB session-event payload (budget: P95 ≤ 50 µs each);
//   - 100 session titles decrypted (budget: ≤ 5 ms per 100 rows, P95).
// Exits non-zero when a budget is missed. Synthetic values only.
import { createSecretKey, randomBytes } from 'node:crypto';
import { deriveKey, openColumn, sealColumn, sessionColumnInfo, TENANT_COLUMN_INFO, type ColumnBinding } from '@guling/crypto';

const N = 20_000;
const WARMUP = 2_000;
const tenantId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-0000000000aa';
const dek = createSecretKey(randomBytes(32));
const key = deriveKey(dek, sessionColumnInfo(sessionId));

function measure(label: string, n: number, f: (i: number) => void): { p50: number; p95: number; p99: number } {
  for (let i = 0; i < WARMUP; i++) f(i);
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = process.hrtime.bigint();
    f(i);
    t.push(Number(process.hrtime.bigint() - s) / 1000);
  }
  t.sort((a, b) => a - b);
  const q = (p: number) => t[Math.min(t.length - 1, Math.floor(p * t.length))]!;
  const r = { p50: q(0.5), p95: q(0.95), p99: q(0.99) };
  console.log(`${label.padEnd(34)} p50 ${r.p50.toFixed(1).padStart(8)} µs  p95 ${r.p95.toFixed(1).padStart(8)} µs  p99 ${r.p99.toFixed(1).padStart(8)} µs`);
  return r;
}

const payload = Buffer.from(JSON.stringify({ text: 'x'.repeat(1000) }).slice(0, 1024));
const ev = (i: number): ColumnBinding => ({ alg: 1, dekVersion: 1, tenantId, table: 'session_events', column: 'payload', rowKey: `${sessionId}:${i + 1}` });
const sealed = Array.from({ length: 1000 }, (_, i) => sealColumn(key, ev(i), payload));

const derive = measure('HKDF derive (cache miss)', N, () => deriveKey(dek, TENANT_COLUMN_INFO));
const seal = measure('seal 1 KiB event payload', N, (i) => sealColumn(key, ev(i % 1000), payload));
const open = measure('open 1 KiB event payload', N, (i) => openColumn(key, ev(i % 1000), sealed[i % 1000]!));
const titles = Array.from({ length: 100 }, (_, i) => {
  const s = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const k = deriveKey(dek, sessionColumnInfo(s));
  const b: ColumnBinding = { alg: 1, dekVersion: 1, tenantId, table: 'sessions', column: 'title', rowKey: s };
  return { k, b, ct: sealColumn(k, b, Buffer.from('合成会话标题，四十字以内'.repeat(3))) };
});
const list = measure('open 100 titles (cached keys)', 2_000, () => {
  for (const t of titles) openColumn(t.k, t.b, t.ct);
});

const failures: string[] = [];
if (seal.p95 > 50) failures.push(`seal P95 ${seal.p95.toFixed(1)} µs > 50 µs`);
if (open.p95 > 50) failures.push(`open P95 ${open.p95.toFixed(1)} µs > 50 µs`);
if (list.p95 > 5000) failures.push(`100-row decrypt P95 ${list.p95.toFixed(1)} µs > 5 ms`);
console.log(`derive P95 ${derive.p95.toFixed(1)} µs (reported only)`);
if (failures.length > 0) {
  console.error(`FAIL: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('PASS (NFR-PERF-002, spec 020 AC15)');
