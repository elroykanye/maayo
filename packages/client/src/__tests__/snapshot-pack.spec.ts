import { describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { buildSnapshotPack, type BuiltSnapshotPack } from '@maayo/protocol';
import springPack from '../../../spring/src/test/resources/snapshot-pack-v2.json';
import { enqueue, installSnapshotPack, installSnapshotPackFromHttp, MemorySnapshotChunkCache, openDatabase } from '../index';

const clock = new Date('2026-09-24T00:30:00.000Z');

async function pack() {
  return buildSnapshotPack({
    tenantId: 'tenant-a', channel: 'org:1', projectionKey: 'teacher:42',
    projectionRevision: 'grants:7', schemaVersion: '3',
    throughCursor: { lastMutationId: 'm-9', lastReceivedAt: '2026-09-24T00:00:00.000Z' },
  }, {
    rows: Array.from({ length: 5 }, (_, index) => ({
      entityType: 'Student', entityId: `s-${index}`, payload: { id: `s-${index}`, value: index },
    })),
    mergeMetadata: [],
  }, {
    maxRowsPerChunk: 2,
    sign: () => 'delivery-token',
    createdAt: '2026-09-24T00:00:00.000Z',
    expiresAt: '2026-09-24T01:00:00.000Z',
  });
}

describe('snapshot-pack activation', () => {
  it('installs the version 2 pack shared with the Spring producer', async () => {
    const { manifest, chunks } = springPack as BuiltSnapshotPack;
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    try {
      await installSnapshotPack(db, manifest, async (_reference, index) => chunks[index], {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
        replaceEntityTypes: ['Student'], supportedProtocolVersion: 2,
        now: new Date('2026-09-24T00:01:00Z'),
      });
      expect(await db.table('Student').get('s-1')).toMatchObject({
        name: 'Élodie', grades: { final: 80, Quiz: 0.000001, essay: [72, 0.0000001] },
      });
      expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'm-9' });
    } finally {
      await db.delete();
    }
  });

  it('fetches concurrently, caches chunks, and atomically activates without touching outbox', async () => {
    const db = openDatabase(`snapshot-pack-${Math.random()}`, { Student: 'id' });
    await db.table('Student').put({ id: 'old' });
    const pending = await enqueue(db, {
      channel: 'org:1', entityType: 'Student', entityId: 'local', op: 'CREATE',
      payload: { id: 'local' }, authorIdentityId: 'u-1',
    });
    const built = await pack();
    let inFlight = 0;
    let peak = 0;
    const fetchChunk = vi.fn(async (_reference, index: number) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return built.chunks[index];
    });
    const cache = new MemorySnapshotChunkCache();

    await installSnapshotPack(db, built.manifest, fetchChunk, {
      expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
      expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
      replaceEntityTypes: ['Student'], concurrency: 3, cache, now: clock,
    });

    expect(peak).toBeGreaterThan(1);
    expect(await db.table('Student').count()).toBe(5);
    expect(await db._outbox.get(pending.id)).toBeDefined();
    expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'm-9' });
  });

  it('installs a complete pack even when the retry cache is smaller than the pack', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = new MemorySnapshotChunkCache(1);
    try {
      await installSnapshotPack(db, built.manifest, async (_reference, index) => built.chunks[index], {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        supportedSchemaVersion: '3', replaceEntityTypes: ['Student'],
        cache, now: clock, concurrency: 1,
      });
      expect(await db.table('Student').count()).toBe(5);
      expect(await cache.get(built.chunks[0].digest)).toBeUndefined();
      expect(await cache.get(built.chunks.at(-1)!.digest)).toBeDefined();
    } finally {
      await db.delete();
    }
  });

  it('replaces an incomplete cached chunk during a resumed download', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = new MemorySnapshotChunkCache();
    const [first, ...remaining] = built.chunks;
    await cache.put({ ...first, rows: first.rows.slice(0, 1) });
    for (const chunk of remaining) await cache.put(chunk);
    const fetchChunk = vi.fn(async (_reference, index: number) => built.chunks[index]);

    try {
      await installSnapshotPack(db, built.manifest, fetchChunk, {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
        replaceEntityTypes: ['Student'], cache, now: clock,
      });

      expect(fetchChunk).toHaveBeenCalledTimes(1);
      expect(await cache.get(first.digest)).toEqual(first);
      expect(await db.table('Student').count()).toBe(5);
    } finally {
      await db.delete();
    }
  });

  it('rejects an expired delivery before asking for its chunks', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const fetchChunk = vi.fn(async (_reference, index: number) => built.chunks[index]);
    try {
      await expect(installSnapshotPack(db, built.manifest, fetchChunk, {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
        replaceEntityTypes: ['Student'], now: new Date('2026-09-24T02:00:00Z'),
      })).rejects.toThrow(/expired/i);

      expect(fetchChunk).not.toHaveBeenCalled();
    } finally {
      await db.delete();
    }
  });

  it('keeps only complete chunks after an interrupted transfer and resumes from cache', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = new MemorySnapshotChunkCache();
    const options = {
      expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
      expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
      replaceEntityTypes: ['Student'], cache, now: clock, concurrency: 1,
    };
    try {
      const pending = await enqueue(db, {
        channel: 'org:1', entityType: 'Student', entityId: 'pending', op: 'CREATE',
        payload: { id: 'pending' }, authorIdentityId: 'user-1',
      });
      await db.table('Student').put({ id: 'old' });
      await expect(installSnapshotPack(db, built.manifest, async (_reference, index) => {
        const chunk = built.chunks[index];
        return index === 1 ? { ...chunk, rows: [] } : chunk;
      }, options)).rejects.toThrow(/digest/i);

      expect(await cache.get(built.chunks[0].digest)).toEqual(built.chunks[0]);
      expect(await cache.get(built.chunks[1].digest)).toBeUndefined();
      expect(await db.table('Student').toArray()).toEqual([{ id: 'old' }]);

      const resumed = vi.fn(async (_reference, index: number) => built.chunks[index]);
      await installSnapshotPack(db, built.manifest, resumed, options);
      expect(resumed.mock.calls.map(([, index]) => index)).toEqual([1, 2]);
      expect(await db.table('Student').count()).toBe(5);
      expect(await db._outbox.get(pending.id)).toBeDefined();
      expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'm-9' });
    } finally {
      await db.delete();
    }
  });

  it('cancels other chunk downloads after the first connection fails', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const aborted = vi.fn();
    let notifySecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => { notifySecond = resolve; });
    try {
      await expect(installSnapshotPack(db, built.manifest, async (_reference, index, signal) => {
        if (index === 0) {
          await secondStarted;
          throw new Error('Connection interrupted');
        }
        notifySecond();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted();
            reject(signal.reason);
          }, { once: true });
        });
      }, {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        supportedSchemaVersion: '3', replaceEntityTypes: ['Student'], now: clock, concurrency: 2,
      })).rejects.toThrow('Connection interrupted');
      expect(aborted).toHaveBeenCalledTimes(1);
      expect(await db._cursors.get('org:1')).toBeUndefined();
    } finally {
      await db.delete();
    }
  });

  it('installs normally when the optional local cache is unavailable', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = {
      get: async () => { throw new Error('Cache is unavailable'); },
      put: async () => { throw new Error('Cache storage is full'); },
    };

    try {
      await installSnapshotPack(db, built.manifest, async (_reference, index) => built.chunks[index], {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        supportedSchemaVersion: '3', replaceEntityTypes: ['Student'], now: clock, cache,
      });
      expect(await db.table('Student').count()).toBe(5);
      expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'm-9' });
    } finally {
      await db.delete();
    }
  });

  it('isolates the references and chunks passed to transport and cache callbacks', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = new MemorySnapshotChunkCache();
    const put = vi.spyOn(cache, 'put');
    const fetchChunk = vi.fn(async (_reference, index: number) => built.chunks[index]);

    try {
      await installSnapshotPack(db, built.manifest, fetchChunk, {
        expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
        supportedSchemaVersion: '3', replaceEntityTypes: ['Student'],
        now: clock, concurrency: 1, cache,
      });

      for (const [index, reference] of built.manifest.chunks.entries()) {
        expect(fetchChunk.mock.calls[index][0]).toEqual(reference);
        expect(fetchChunk.mock.calls[index][0]).not.toBe(reference);
        expect(put.mock.calls[index][0]).toEqual(built.chunks[index]);
        expect(put.mock.calls[index][0]).not.toBe(built.chunks[index]);
      }
      expect(await db.table('Student').count()).toBe(5);
    } finally {
      await db.delete();
    }
  });

  it('keeps the previous generation when integrity verification fails', async () => {
    const db = openDatabase(`snapshot-pack-failure-${Math.random()}`, { Student: 'id' });
    await db.table('Student').put({ id: 'old', value: 'safe' });
    const built = await pack();
    built.chunks[0].rows[0].payload.value = 999;

    await expect(installSnapshotPack(db, built.manifest, async (_reference, index) => built.chunks[index], {
      expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
      expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
      replaceEntityTypes: ['Student'], now: clock,
    })).rejects.toThrow(/digest/i);
    expect(await db.table('Student').toArray()).toEqual([{ id: 'old', value: 'safe' }]);
    expect(await db._cursors.get('org:1')).toBeUndefined();
  });

  it('verifies each content-addressed object once and writes atomically in chunk-sized batches', async () => {
    const db = openDatabase(`snapshot-pack-batches-${Math.random()}`, { Student: 'id' });
    const built = await pack();
    const table = db.table('Student');
    const bulkPut = vi.spyOn(table, 'bulkPut');
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const phases: string[] = [];

    await installSnapshotPack(db, built.manifest, async (_reference, index) => built.chunks[index], {
      expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
      expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
      replaceEntityTypes: ['Student'], now: clock,
      onPhase: (event) => {
        phases.push(event.phase);
        throw new Error('telemetry must not affect committed state');
      },
    });

    expect(bulkPut.mock.calls.map(([rows]) => rows.length)).toEqual([2, 2, 1]);
    expect(digest).toHaveBeenCalledTimes(built.chunks.length + 1);
    expect(phases).toEqual([
      'acquire', 'verify', 'plan', 'delete', 'write', 'metadata', 'history', 'cursor', 'commit',
    ]);
    expect(await table.count()).toBe(5);
  });

  it('rolls back every chunk when a later chunk fails', async () => {
    const db = openDatabase(`snapshot-pack-rollback-${Math.random()}`, { Student: 'id,&email' });
    await db.table('Student').put({ id: 'old', email: 'safe@example.test' });
    const built = await pack();
    built.chunks[0].rows[0].payload.email = 'duplicate@example.test';
    built.chunks[1].rows[0].payload.email = 'duplicate@example.test';
    // Rebuild after changing rows so integrity is valid and persistence is the failing boundary.
    const collision = await buildSnapshotPack(built.manifest.identity, {
      rows: built.chunks.flatMap((chunk) => chunk.rows), mergeMetadata: [],
    }, {
      maxRowsPerChunk: 2,
      createdAt: '2026-09-24T00:00:00.000Z',
      expiresAt: '2026-09-24T01:00:00.000Z',
    });

    await expect(installSnapshotPack(db, collision.manifest, async (_reference, index) => collision.chunks[index], {
      expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
      expectedProjectionRevision: 'grants:7', supportedSchemaVersion: '3',
      replaceEntityTypes: ['Student'], now: clock,
    })).rejects.toThrow();

    expect(await db.table('Student').toArray()).toEqual([{ id: 'old', email: 'safe@example.test' }]);
    expect(await db._cursors.get('org:1')).toBeUndefined();
  });
});

describe('snapshot-pack HTTP deadlines', () => {
  const options = {
    baseUrl: 'https://sync.example.test', tenantId: 'tenant-a',
    expectedChannel: 'org:1', expectedProjectionKey: 'teacher:42',
    supportedSchemaVersion: '3', replaceEntityTypes: ['Student'],
    now: clock, concurrency: 1, requestTimeoutMs: 15,
  };

  it('times out a manifest fetch that ignores the request signal', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    let requestSignal: AbortSignal | null | undefined;
    const fetcher = vi.fn<typeof fetch>((_url, init) => {
      requestSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('watchdog: manifest fetch still pending')), 250);
      });
    });
    try {
      await expect(installSnapshotPackFromHttp(db, { ...options, fetch: fetcher }))
        .rejects.toMatchObject({ name: 'TimeoutError', message: 'Request timed out after 15ms' });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(requestSignal?.aborted).toBe(true);
      expect(await db._cursors.get('org:1')).toBeUndefined();
    } finally {
      await db.delete();
    }
  });

  it('times out a stalled chunk body and resumes without losing a prior row or queued edit', async () => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    const built = await pack();
    const cache = new MemorySnapshotChunkCache();
    const attempts: string[] = [];
    let stall = true;
    let stalledSignal: AbortSignal | null | undefined;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const route = new URL(String(input)).pathname;
      if (route.endsWith('/manifest')) return Response.json(built.manifest);
      const digest = route.split('/').at(-1);
      const chunk = built.chunks.find((candidate) => candidate.digest === digest)!;
      attempts.push(chunk.digest);
      const response = Response.json(chunk);
      if (stall && chunk === built.chunks[1]) {
        stalledSignal = init?.signal;
        vi.spyOn(response, 'json').mockImplementation(() => new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('watchdog: chunk body still pending')), 250);
        }));
      }
      return response;
    });

    try {
      await db.table('Student').put({ id: 'old' });
      await db._cursors.put({ channel: 'org:1', lastMutationId: 'old', lastReceivedAt: clock.toISOString() });
      const pending = await enqueue(db, {
        channel: 'org:1', entityType: 'Student', entityId: 'pending', op: 'CREATE',
        payload: { id: 'pending' }, authorIdentityId: 'user-1',
      });
      const install = () => installSnapshotPackFromHttp(db, { ...options, cache, fetch: fetcher });
      await expect(install()).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(stalledSignal?.aborted).toBe(true);
      expect(await db.table('Student').toArray()).toEqual([{ id: 'old' }]);
      expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'old' });
      expect(await db._outbox.get(pending.id)).toBeDefined();
      expect(await cache.get(built.chunks[0].digest)).toEqual(built.chunks[0]);
      expect(await cache.get(built.chunks[1].digest)).toBeUndefined();

      stall = false;
      attempts.length = 0;
      await install();
      expect(attempts).toEqual(built.chunks.slice(1).map(({ digest }) => digest));
      expect(await db.table('Student').count()).toBe(5);
      expect(await db._cursors.get('org:1')).toMatchObject({ lastMutationId: 'm-9' });
      expect(await db._outbox.get(pending.id)).toBeDefined();
    } finally {
      await db.delete();
    }
  });
});
