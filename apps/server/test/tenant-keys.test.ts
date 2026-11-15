// Spec 020 AC3 (REQ-OPS-004): the tenant creation flow — both KEKs before the tenant row (spec 019 AC3 + guling-handles),
// then the column DEK (server keyring) and the handle DEK through the data plane's internal endpoint (the server cannot
// create it, H1). A DEK failure only alerts; the tenant is created. Real data-plane listener, in-memory keyrings.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantKeyring, type ToolBusService } from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import { listenInternal } from '../../data-plane/src/internal.ts';
import { MemoryDekStore, MemoryDekWrapper } from '../../../packages/core/test/envelope-fakes.ts';
import { DataPlaneHandleKeys } from '../src/composition.ts';

const server = Ed25519TokenSigner.generate('server');
const verifier = Ed25519TokenSigner.fromPem('server', undefined, server.exportPem().publicPem);
const T = '00000000-0000-4000-8000-00000000ab01';
const handleStore = new MemoryDekStore();
const handleWrapper = new MemoryDekWrapper('handles');
const dataPlaneHandles = new TenantKeyring({ purpose: 'handles', store: handleStore, wrapper: handleWrapper, canCreate: true, checkTenantStatus: true });
let close: () => Promise<void>;
let url = '';
beforeAll(async () => {
  const l = await listenInternal({ bus: {} as ToolBusService, verifier, handleKeys: dataPlaneHandles }, 0, '127.0.0.1');
  close = l.close;
  url = l.url;
});
afterAll(async () => close());

describe('REQ-OPS-004 租户创建流程中的 DEK（规格 020 AC3）', () => {
  it('the column DEK version 1 is created by the server keyring; the handle DEK by the data plane (201, then 200)', async () => {
    const columnStore = new MemoryDekStore();
    const columns = new TenantKeyring({ purpose: 'columns', store: columnStore, wrapper: new MemoryDekWrapper('columns'), canCreate: true, checkTenantStatus: true });
    expect(await columns.ensureCurrent(T)).toEqual({ version: 1, created: true });
    expect(await columns.ensureCurrent(T)).toEqual({ version: 1, created: false });
    const client = new DataPlaneHandleKeys(url, server);
    expect(await client.create(T)).toEqual({ version: 1, created: true });
    expect(await client.create(T)).toEqual({ version: 1, created: false });
    expect(handleStore.rowsOf(T, 'handles').map((r) => r.version)).toEqual([1]);
    expect(columnStore.rowsOf(T, 'handles')).toEqual([]);
  });

  it('a data plane that cannot reach Transit answers 503; the server-side client throws (the caller only alerts)', async () => {
    handleWrapper.fail = 'refuse';
    try {
      await expect(new DataPlaneHandleKeys(url, server).create('00000000-0000-4000-8000-00000000ab02')).rejects.toThrow(/HTTP 503/);
    } finally {
      handleWrapper.fail = 'none';
    }
  });
});
