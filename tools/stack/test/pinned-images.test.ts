// Digest-pinned images: a local copy with the same manifest digest is used (by image id) instead of a registry pull.
import { describe, expect, it } from 'vitest';
import { pinnedImageFallbacks } from '../src/compose.ts';

const D = `sha256:${'a'.repeat(64)}`;
const ID = `sha256:${'c'.repeat(64)}`;
const text = `    image: \${SEAWEEDFS_IMAGE:-chrislusf/seaweedfs:4.53@${D}}\n    image: postgres:15-alpine\n`;
const inspect = (images: Record<string, string[]>) => (ref: string) => (images[ref] === undefined ? undefined : { id: ID, repoDigests: images[ref]! });

describe('digest-pinned image fallback', () => {
  it('uses the local image id only when the pinned reference is missing and the tag carries the same manifest digest', () => {
    expect(pinnedImageFallbacks(text, inspect({ 'chrislusf/seaweedfs:4.53': [`docker.m.daocloud.io/chrislusf/seaweedfs@${D}`] }), {})).toEqual({ SEAWEEDFS_IMAGE: ID });
    expect(pinnedImageFallbacks(text, inspect({ [`chrislusf/seaweedfs:4.53@${D}`]: [], 'chrislusf/seaweedfs:4.53': [`x@${D}`] }), {})).toEqual({});
    expect(pinnedImageFallbacks(text, inspect({ 'chrislusf/seaweedfs:4.53': [`chrislusf/seaweedfs@sha256:${'b'.repeat(64)}`] }), {})).toEqual({});
    expect(pinnedImageFallbacks(text, inspect({ 'chrislusf/seaweedfs:4.53': [] }), {})).toEqual({});
    expect(pinnedImageFallbacks(text, inspect({}), {})).toEqual({});
  });

  it('a hand-set variable must keep the pinned digest', () => {
    expect(pinnedImageFallbacks(text, inspect({}), { SEAWEEDFS_IMAGE: `mirror.example/chrislusf/seaweedfs@${D}` })).toEqual({});
    expect(() => pinnedImageFallbacks(text, inspect({}), { SEAWEEDFS_IMAGE: 'chrislusf/seaweedfs:latest' })).toThrow(/pinned digest/);
  });
});
