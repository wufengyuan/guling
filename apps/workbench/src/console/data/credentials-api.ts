// Prototype P0-2 (c): the console's write-only data source credential calls (data-gateway.yaml listDataCredentialRefs /
// putDataCredential). The value is sent once and never comes back; only reference names are listed.
import { request } from '../../api/client.ts';

const enc = encodeURIComponent;
export const CREDENTIAL_REF = /^[a-z0-9][a-z0-9-]{2,62}$/;

export const credentialsApi = {
  refs: () => request<{ refs: string[] }>('GET', '/api/admin/data-credentials').then((r) => r.refs),
  put: (ref: string, value: string) => request<void>('PUT', `/api/admin/data-credentials/${enc(ref)}`, { value }),
};
