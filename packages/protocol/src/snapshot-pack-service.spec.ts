import { describe, expect, it, vi } from 'vitest';
import { MemorySnapshotPackStore, SnapshotPackService, type SnapshotPackSourceResult } from './index';

const scope = { tenantId: 'tenant-a', channel: 'org:1', projectionKey: 'teacher:42' };
const snapshot: SnapshotPackSourceResult = {
  schemaVersion: '3',
  projectionRevision: 'grants:7',
  throughCursor: { lastMutationId: 'm-9', lastReceivedAt: '2026-12-01T00:00:00Z' },
  rows: [{ entityType: 'Student', entityId: 's-1', payload: { name: 'Ada' } }],
  mergeMetadata: [],
};

describe('SnapshotPackService', () => {
  it.each([1, 2] as const)('builds a version %i pack once for concurrent requests for the same snapshot', async (protocolVersion) => {
    const sign = vi.fn(() => 'delivery-token');
    const readSnapshot = vi.fn(async () => snapshot);
    const store = new MemorySnapshotPackStore();
    const put = vi.spyOn(store, 'put');
    const service = new SnapshotPackService({ readSnapshot }, store, { protocolVersion, sign });

    const manifests = await Promise.all(Array.from({ length: 8 }, () => service.getOrCreate({}, scope)));

    expect(readSnapshot).toHaveBeenCalledTimes(8);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(manifests.every(({ generation }) => generation === manifests[0].generation)).toBe(true);
    expect(await service.getOrCreate({}, scope)).toEqual(manifests[0]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(await service.getChunk(manifests[0].chunks[0].digest)).toMatchObject({ rows: snapshot.rows });
  });

  it('keeps generation separate across tenant and projection boundaries and log cursors', async () => {
    const sign = vi.fn((digest: string) => `token:${digest}`);
    const service = new SnapshotPackService<SnapshotPackSourceResult>(
      { readSnapshot: async (context) => context }, new MemorySnapshotPackStore(), { sign },
    );

    const manifests = await Promise.all([
      service.getOrCreate(snapshot, scope),
      service.getOrCreate(snapshot, { ...scope, tenantId: 'tenant-b' }),
      service.getOrCreate(snapshot, { ...scope, projectionKey: 'reader' }),
      service.getOrCreate({ ...snapshot, projectionRevision: 'grants:8' }, scope),
      service.getOrCreate({ ...snapshot, throughCursor: { ...snapshot.throughCursor, lastMutationId: 'm-10' } }, scope),
    ]);

    expect(sign).toHaveBeenCalledTimes(5);
    expect(new Set(manifests.map(({ deliveryToken }) => deliveryToken)).size).toBe(5);
    expect(manifests.map(({ identity }) => identity.tenantId)).toEqual([
      'tenant-a', 'tenant-b', 'tenant-a', 'tenant-a', 'tenant-a',
    ]);
  });

  it('clears an unsuccessful generation so the next request can rebuild it', async () => {
    const error = new Error('Signing temporarily unavailable');
    const sign = vi.fn(() => 'delivery-token').mockImplementationOnce(() => { throw error; });
    const service = new SnapshotPackService({ readSnapshot: async () => snapshot }, new MemorySnapshotPackStore(), { sign });

    const failed = await Promise.allSettled([service.getOrCreate({}, scope), service.getOrCreate({}, scope)]);

    expect(failed).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
    const manifest = await service.getOrCreate({}, scope);
    expect(manifest.deliveryToken).toBe('delivery-token');
    expect(await service.getChunk(manifest.chunks[0].digest)).toBeDefined();
    expect(sign).toHaveBeenCalledTimes(2);
  });
});
