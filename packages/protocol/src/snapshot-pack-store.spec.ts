import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSnapshotPack, MemorySnapshotPackStore } from './index';

const start = Date.parse('2026-12-15T00:00:00.000Z');

function buildPack(revision: string, ids: string[], ttlMs: number) {
  return buildSnapshotPack({
    tenantId: 'tenant-a',
    channel: 'org:1',
    projectionKey: 'teacher:42',
    projectionRevision: revision,
    schemaVersion: '3',
    throughCursor: { lastMutationId: 'm-9', lastReceivedAt: new Date(start).toISOString() },
  }, {
    rows: ids.map((entityId) => ({ entityType: 'Student', entityId, payload: {} })),
    mergeMetadata: [],
  }, {
    maxRowsPerChunk: 1,
    createdAt: new Date(start).toISOString(),
    expiresAt: new Date(start + ttlMs).toISOString(),
  });
}

describe('MemorySnapshotPackStore', () => {
  afterEach(() => vi.restoreAllMocks());

  it('drops expired manifests and chunks while retaining shared chunks until the last expiry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const store = new MemorySnapshotPackStore();
    const shorter = await buildPack('shorter', ['shorter', 'shared'], 1_000);
    const longer = await buildPack('longer', ['longer', 'shared'], 2_000);

    await store.put(longer);
    await store.put(shorter);
    expect(await store.getChunk(shorter.chunks[0].digest)).toEqual(shorter.chunks[0]);

    now.mockReturnValue(start + 1_000);
    expect(await store.getManifest(shorter.manifest.cacheKey)).toBeUndefined();
    expect(await store.getChunk(shorter.chunks[0].digest)).toBeUndefined();
    expect(await store.getManifest(longer.manifest.cacheKey)).toEqual(longer.manifest);
    expect(await store.getChunk(longer.chunks[1].digest)).toEqual(longer.chunks[1]);

    now.mockReturnValue(start + 2_000);
    expect(await store.getChunk(longer.chunks[1].digest)).toBeUndefined();
    expect(await store.getManifest(longer.manifest.cacheKey)).toBeUndefined();
  });

  it('keeps previously issued chunks available after replacing the manifest for the same cache key', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const store = new MemorySnapshotPackStore();
    const previous = await buildPack('same', ['previous'], 2_000);
    const replacement = await buildPack('same', ['replacement'], 1_000);

    await store.put(previous);
    await store.put(replacement);
    expect(await store.getManifest(previous.manifest.cacheKey)).toEqual(replacement.manifest);

    now.mockReturnValue(start + 1_000);
    expect(await store.getManifest(previous.manifest.cacheKey)).toBeUndefined();
    expect(await store.getChunk(replacement.chunks[0].digest)).toBeUndefined();
    expect(await store.getChunk(previous.chunks[0].digest)).toEqual(previous.chunks[0]);

    now.mockReturnValue(start + 2_000);
    expect(await store.getChunk(previous.chunks[0].digest)).toBeUndefined();
  });

  it('ignores an already expired pack without replacing the live manifest', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(start + 1_000);
    const store = new MemorySnapshotPackStore();
    const live = await buildPack('same', ['live'], 2_000);
    const stale = await buildPack('same', ['stale'], 1_000);

    await store.put(live);
    await store.put(stale);

    expect(await store.getManifest(live.manifest.cacheKey)).toEqual(live.manifest);
    expect(await store.getChunk(live.chunks[0].digest)).toEqual(live.chunks[0]);
    expect(await store.getChunk(stale.chunks[0].digest)).toBeUndefined();
  });
});
