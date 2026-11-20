import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KernelCapabilities } from '@guling/kernel-port';
import { assertPresetSupported, presetUnavailableReason } from '../../src/index.ts';

const caps = (over: Partial<KernelCapabilities> = {}): KernelCapabilities => ({
  perSessionWorkingDirectory: true,
  contextPropagation: 'session-tool-headers',
  perSessionModel: true,
  cancel: true,
  resume: true,
  externalPermissionRequests: false,
  subagentsInheritSessionTools: false,
  instructionFiles: true,
  healthCheck: true,
  instructionBudgetBytes: 65536,
  personalComposition: false,
  profilePreparation: 'none',
  externalProfileDir: 'none',
  permissionForwarding: false,
  authoringComposition: false,
  ...over,
});

describe('NFR-UPG-001 preset 只按能力分支', () => {
  it('branches on instructionBudgetBytes and perSessionModel only', () => {
    expect(presetUnavailableReason(caps(), 'orch', { orchestrator: 'other' })).toBeUndefined();
    expect(presetUnavailableReason(caps({ instructionBudgetBytes: undefined }), 'orch', {})).toBe('instructions-unsupported');
    expect(presetUnavailableReason(caps({ instructionFiles: false }), 'orch', {})).toBe('instructions-unsupported');
    expect(presetUnavailableReason(caps({ perSessionModel: false }), 'orch', { orchestrator: 'other' })).toBe('route-unsupported');
    // Same model as the profile default needs no per-session model.
    expect(presetUnavailableReason(caps({ perSessionModel: false }), 'orch', { orchestrator: 'orch' })).toBeUndefined();
    expect(() => assertPresetSupported(caps({ perSessionModel: false }), 'orch', { orchestrator: 'x' })).toThrowError(expect.objectContaining({ status: 409, publicCode: 'preset-route-unsupported' }));
    expect(() => assertPresetSupported(caps({ instructionBudgetBytes: undefined }), 'orch', {})).toThrowError(expect.objectContaining({ status: 409, publicCode: 'preset-instructions-unsupported' }));
  });
  it('the presets module never references kernel-dsh, dialects or version strings', () => {
    const dir = join(import.meta.dirname, '../../src/presets');
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), 'utf8');
      expect(text, file).not.toMatch(/@guling\/kernel-dsh|dialects\/|@deepseek-ai|0\.2\.2/);
    }
  });
});
