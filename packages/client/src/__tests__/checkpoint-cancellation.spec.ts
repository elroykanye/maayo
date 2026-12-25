import { describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import { buildSnapshotPack, type BuiltSnapshotPack } from '@maayo/protocol';
import {
  computeCheckpointChecksum,
  enqueue,
  installCheckpoint,
  installSnapshotPack,
  openDatabase,
} from '../index';

const identity = {
  tenantId: 'tenant-a', channel: 'org:1', projectionKey: 'reader',
  projectionRevision: 'grants:7', schemaVersion: '3',
  throughCursor: { lastMutationId: 'new', lastReceivedAt: '2026-12-01T00:00:01Z' },
};
const previousCursor = {
  channel: 'org:1', lastMutationId: 'previous', lastReceivedAt: '2026-12-01T00:00:00Z',
};
const payload = {
  rows: [{ entityType: 'Student', entityId: 'next', payload: { name: 'New replica' } }],
  mergeMetadata: [],
};

async function checkpoint() {
  const header = {
    protocolVersion: 2 as const, channel: identity.channel, schemaVersion: identity.schemaVersion,
    projectionKey: identity.projectionKey, projectionRevision: identity.projectionRevision,
    throughCursor: identity.throughCursor,
  };
  const body = { ...header, ...payload };
  return {
    ...body,
    integrity: {
      algorithm: 'sha-256' as const, scope: 'rows-and-merge-metadata' as const,
      checksum: await computeCheckpointChecksum(body),
    },
  };
}

describe('checkpoint activation cancellation', () => {
  it.each(['checkpoint', 'snapshot pack'] as const)('rolls back a %s aborted after entity writes begin', async (format) => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const table = db.table('Student');
    const controller = new AbortController();
    const cancellation = new DOMException('View closed', 'AbortError');
    let writes = 0;
    const abortOnCreate = () => {
      writes++;
      controller.abort(cancellation);
    };
    try {
      await table.put({ id: 'previous', name: 'Previous replica' });
      await db._cursors.put(previousCursor);
      const pending = await enqueue(db, {
        channel: identity.channel, entityType: 'Student', entityId: 'queued', op: 'CREATE',
        payload: { name: 'Queued edit' }, authorIdentityId: 'u-1',
      });
      const built: BuiltSnapshotPack = await buildSnapshotPack(identity, payload);
      const envelope = await checkpoint();
      const options = {
        expectedChannel: identity.channel, expectedProjectionKey: identity.projectionKey,
        expectedProjectionRevision: identity.projectionRevision, supportedSchemaVersion: identity.schemaVersion,
        replaceEntityTypes: ['Student'], signal: controller.signal,
      };

      table.hook('creating', abortOnCreate);
      const install = format === 'checkpoint'
        ? installCheckpoint(db, envelope, options)
        : installSnapshotPack(db, built.manifest, async (_ref, index) => built.chunks[index], options, controller.signal);

      await expect(install).rejects.toBe(cancellation);
      expect(writes).toBe(1);
      expect(await table.toArray()).toEqual([{ id: 'previous', name: 'Previous replica' }]);
      expect(await db._cursors.get(identity.channel)).toEqual(previousCursor);
      expect(await db._outbox.get(pending.id)).toEqual(pending);
    } finally {
      table.hook('creating').unsubscribe(abortOnCreate);
      await db.delete();
    }
  });
});
