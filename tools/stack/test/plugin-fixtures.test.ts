// Spec 040 AC20: the red-team fixture is only in the isolation profile (compose environment and artifacts).
import { describe, expect, it } from 'vitest';
import { personalComposeEnv, personalHostsFor } from '../src/personal-tls.ts';

describe('NFR-SEC-008 红队夹具只在 isolation profile 中出现', () => {
  it('NFR-SEC-008 红队夹具只在 isolation profile 中出现', () => {
    expect(personalComposeEnv(personalHostsFor(''), 'v').PLUGIN_FIXTURES_PROFILE).toBe('default');
    expect(personalComposeEnv(personalHostsFor('sso'), 'v').PLUGIN_FIXTURES_PROFILE).toBe('default');
    expect(personalComposeEnv(personalHostsFor('isolation'), 'v').PLUGIN_FIXTURES_PROFILE).toBe('isolation');
    expect(personalComposeEnv(personalHostsFor('isolation'), 'v').PACKAGE_SOURCE_HOSTS).toBe('172.30.22.50,172.30.23.50,172.30.24.50');
  });
});
