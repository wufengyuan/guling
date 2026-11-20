import { describe, expect, it } from 'vitest';
import { HarnessEvent, KernelError, KernelProfile, LaunchPlan, isKernelError, missingCapabilities, withInstanceSecrets } from '../src/index.ts';

describe('REQ-KER-001 内核契约', () => {
  it('rejects launch plans with absolute or escaping paths', () => {
    const base = { instanceId: 'i-space-a-1', command: 'node', args: [], env: {}, launchDir: 'launch' };
    expect(LaunchPlan.safeParse({ ...base, files: [{ path: 'p/0.yml', content: '' }] }).success).toBe(true);
    expect(LaunchPlan.safeParse({ ...base, files: [{ path: '/etc/passwd', content: '' }] }).success).toBe(false);
    expect(LaunchPlan.safeParse({ ...base, files: [{ path: 'a/../../x', content: '' }] }).success).toBe(false);
    expect(LaunchPlan.safeParse({ ...base, files: [], launchDir: '../up' }).success).toBe(false);
  });

  it('defaults the instruction root marker and validates the gateway', () => {
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw:8080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'm' }], defaultModel: 'm' } });
    expect(profile.instructionRootMarker).toBe('.guling-root');
    expect(KernelProfile.safeParse({ modelGateway: { baseUrl: 'not a url', apiKeyEnv: 'k', models: [], defaultModel: 'm' } }).success).toBe(false);
  });

  it('keeps unknown kernel notifications as kernel.unknown', () => {
    const event = HarnessEvent.parse({ type: 'kernel.unknown', sessionId: 's', kind: 'session/update:plan', raw: { x: 1 } });
    expect(event.type).toBe('kernel.unknown');
  });

  it('reports missing required capabilities', () => {
    expect(
      missingCapabilities({
        perSessionWorkingDirectory: true,
        contextPropagation: 'session-tool-headers',
        perSessionModel: false,
        cancel: true,
        resume: true,
        externalPermissionRequests: true,
        subagentsInheritSessionTools: false,
        instructionFiles: true,
        healthCheck: false,
        personalComposition: false,
        profilePreparation: 'none',
        externalProfileDir: 'none',
        permissionForwarding: false,
        authoringComposition: false,
      }),
    ).toEqual(['perSessionModel']);
  });

  it('REQ-MOD-001 instance secrets must be named in secretEnv, never in env, with a narrow value alphabet (spec 013 AC2)', () => {
    const base = { instanceId: 'i-test-1', command: 'node', args: [], env: { HOME: 'x' }, files: [], launchDir: 'l', secretEnv: ['GW_KEY'] };
    expect(withInstanceSecrets(base, { GW_KEY: 'glm_i-test-1.abc_DEF-9' }).instanceSecrets).toEqual({ GW_KEY: 'glm_i-test-1.abc_DEF-9' });
    expect(() => withInstanceSecrets(base, { OTHER: 'x' })).toThrow(/secretEnv/);
    expect(() => withInstanceSecrets({ ...base, secretEnv: ['HOME'] }, { HOME: 'x' })).toThrow(/env/);
    for (const bad of ['', 'a b', 'x\ny', 'x'.repeat(513), '${INSTANCE_ROOT}/x']) expect(() => withInstanceSecrets(base, { GW_KEY: bad })).toThrow();
    // Errors never echo the value.
    try {
      withInstanceSecrets(base, { GW_KEY: 'secret value!' });
    } catch (error) {
      expect(String(error)).not.toContain('secret value!');
    }
  });

  it('kernel errors carry a code and a Chinese message', () => {
    const error = new KernelError('timeout', 'session/prompt 30s');
    expect(isKernelError(error, 'timeout')).toBe(true);
    expect(error.message).toBe('内核调用超时');
  });
});
