// Smoke: sequential checks that start personal instances release the host capacity after them (spec 039 / 022 / 023 / 027).
import { describe, expect, it } from 'vitest';
import { releasingPersonal } from '../src/check-release.ts';

describe('releasingPersonal', () => {
  it('returns the check result and releases afterwards, also when the check throws', async () => {
    const calls: string[] = [];
    const release = async () => void calls.push('release');
    const ok = releasingPersonal(async () => (calls.push('check'), { name: 'c', ok: true, detail: 'd' }), release);
    expect(await ok({}, { exec: () => ({ code: 0, stdout: '' }) })).toEqual({ name: 'c', ok: true, detail: 'd' });
    expect(calls).toEqual(['check', 'release']);
    const boom = releasingPersonal(async () => {
      throw new Error('x');
    }, release);
    await expect(boom({}, { exec: () => ({ code: 0, stdout: '' }) })).rejects.toThrow('x');
    expect(calls).toEqual(['check', 'release', 'release']);
  });

  it('a failing release never changes the check result', async () => {
    const c = releasingPersonal(async () => ({ name: 'c', ok: false, detail: 'd' }), async () => {
      throw new Error('down');
    });
    expect(await c({}, { exec: () => ({ code: 0, stdout: '' }) })).toEqual({ name: 'c', ok: false, detail: 'd' });
  });
});
