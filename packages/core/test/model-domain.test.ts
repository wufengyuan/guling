// Spec 024 AC6 (REQ-MOD-002, ADR-0029): whether a model is in the domain; anything unknown counts as "maybe egress".
import { describe, expect, it } from 'vitest';
import { classifyModelDomain, possiblyEgress, routeInDomain } from '../src/index.ts';

const backends = new Map([['local', { egress: false }], ['cloud', { egress: true }]]);

describe('REQ-MOD-002 classifyModelDomain 与 routeInDomain：目录、后端声明、guling-default、缺失即可能出域', () => {
  it('REQ-MOD-002 classifyModelDomain 与 routeInDomain：目录、后端声明、guling-default、缺失即可能出域', () => {
    expect(classifyModelDomain('guling-default', undefined, new Map())).toBe('in-domain');
    expect(classifyModelDomain('m', { egress: false, backend: 'local' }, backends)).toBe('in-domain');
    expect(classifyModelDomain('m', { egress: true, backend: 'local' }, backends)).toBe('maybe-egress');
    expect(classifyModelDomain('m', { egress: false, backend: 'cloud' }, backends)).toBe('maybe-egress');
    expect(classifyModelDomain('m', { egress: false, backend: 'unknown' }, backends)).toBe('maybe-egress');
    expect(classifyModelDomain('m', undefined, backends)).toBe('maybe-egress');
    expect(classifyModelDomain('m', { egress: null as unknown as boolean, backend: 'local' }, backends)).toBe('maybe-egress');
    expect(classifyModelDomain('m', { egress: false, backend: null as unknown as string }, backends)).toBe('maybe-egress');
    const rows = new Map([['a', { egress: false, backend: 'local' }], ['b', { egress: false, backend: 'cloud' }]]);
    expect(routeInDomain({ executor: 'a' }, rows, backends)).toBe(true);
    expect(routeInDomain({ orchestrator: 'a', executor: 'a' }, rows, backends)).toBe(true);
    expect(routeInDomain({ orchestrator: 'b', executor: 'a' }, rows, backends)).toBe(false);
    expect(routeInDomain({ orchestrator: 'a', executor: 'b' }, rows, backends)).toBe(false);
    expect(routeInDomain({ orchestrator: 'a' }, rows, backends)).toBe(false);
  });

  it('REQ-MOD-002 possiblyEgress（控制台）与 classifyModelDomain 一致', () => {
    for (const row of [{ egress: false, backend: 'local' }, { egress: true, backend: 'local' }, { egress: false, backend: 'cloud' }, { egress: false, backend: 'x' }]) {
      expect(possiblyEgress(row, backends)).toBe(classifyModelDomain('m', row, backends) === 'maybe-egress');
    }
  });
});
