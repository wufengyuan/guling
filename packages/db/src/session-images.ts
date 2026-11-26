// Spec 052: message images (migration 0049). Bytes are sealed with the session column key before they reach the
// database and opened only for the session's own reader; queries run under the tenant's RLS.
import { SESSION_IMAGE_DATA, rowKeys, type CheckedImage, type SessionImageStore } from '@guling/core';
import type { ColumnCrypto } from './envelope.ts';
import type { Database } from './pool.ts';

export class PgSessionImageStore implements SessionImageStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }

  async put(tenantId: string, sessionId: string, images: readonly CheckedImage[]): Promise<void> {
    if (images.length === 0) return;
    const sealed = await this.crypto.seal(tenantId, images.map((i) => ({ col: SESSION_IMAGE_DATA, rowKey: rowKeys.id(i.id), sessionId, value: i.bytes })));
    await this.db.withTenant(tenantId, async (tx) => {
      for (const [k, i] of images.entries()) {
        await tx.query('insert into session_images (tenant_id, session_id, id, media_type, byte_size, sha256, data_enc) values ($1, $2, $3, $4, $5, $6, $7)', [tenantId, sessionId, i.id, i.mimeType, i.bytes.length, i.sha256, sealed[k]]);
      }
    });
  }

  async get(tenantId: string, sessionId: string, imageId: string): Promise<{ mimeType: CheckedImage['mimeType']; bytes: Buffer } | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(imageId)) return undefined;
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ media_type: CheckedImage['mimeType']; data_enc: Buffer }>('select media_type, data_enc from session_images where tenant_id = $1 and session_id = $2 and id = $3', [tenantId, sessionId, imageId]),
    );
    const r = rows[0];
    if (r === undefined) return undefined;
    const bytes = await this.crypto.open<Buffer>(tenantId, SESSION_IMAGE_DATA, rowKeys.id(imageId), sessionId, r.data_enc);
    return bytes === null ? undefined : { mimeType: r.media_type, bytes };
  }
}
