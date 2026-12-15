import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { buildSnapshotPack } from '@maayo/protocol';
import { SyncEngine } from '../engine';

const cursor = { lastMutationId: 'pack-head', lastReceivedAt: '2026-12-01T00:00:10Z' };
const tail = {
  id: 'tail', channel: 'org:1', entityType: 'Student', entityId: 'fresh',
  op: 'UPDATE', payload: JSON.stringify({ name: 'Fresh with tail' }),
  authorIdentityId: 'u-1', deviceId: 'server',
  clientTs: '2026-12-01T00:00:11Z', parentIds: [],
};
const tailCursor = { lastMutationId: tail.id, lastReceivedAt: tail.clientTs };

function fixturePack() {
  return buildSnapshotPack({
    tenantId: 'tenant-a', channel: 'org:1', projectionKey: 'reader',
    projectionRevision: 'grants:7', schemaVersion: '3', throughCursor: cursor,
  }, {
    rows: [
      { entityType: 'Student', entityId: 'fresh', payload: { name: 'Fresh' } },
      { entityType: 'Student', entityId: 'other', payload: { name: 'Other' } },
    ],
    mergeMetadata: [],
  }, { maxRowsPerChunk: 1, sign: () => 'pack-delivery-token' });
}

function makeEngine(onAuthError?: (status: number, phase: 'push' | 'pull') => void, workingSet = false) {
  return new SyncEngine({
    baseUrl: 'https://sync.example.test',
    dbName: crypto.randomUUID(),
    channels: workingSet ? [] : ['org:1'],
    tables: { Student: 'id' },
    authHeaders: () => ({ Authorization: 'Bearer fixture', 'If-None-Match': '"legacy-validator"' }),
    checkpoint: {
      projectionKey: 'reader', expectedProjectionRevision: 'grants:7',
      supportedSchemaVersion: workingSet ? 'default' : '3', replaceEntityTypes: ['Student'],
      snapshotPack: {
        tenantId: workingSet ? undefined : async () => 'tenant-a',
        concurrency: 1,
      },
    },
    onAuthError,
  });
}

describe('SyncEngine snapshot-pack recovery', () => {
  beforeEach(() => vi.stubGlobal('navigator', { onLine: true }));
  afterEach(() => vi.unstubAllGlobals());

  it.each(['cold', 'retained', 'working set'] as const)('installs a pack during %s recovery and tails its compound cursor', async (mode) => {
    const pack = await fixturePack();
    const engine = makeEngine(undefined, mode === 'working set');
    if (mode === 'working set') {
      engine.subscribe({
        id: 'visible', tenantId: 'tenant-a', channel: 'org:1',
        projectionKey: 'reader', projectionRevision: 'grants:7', schemaVersion: '3',
      });
    }
    const requests: string[] = [];
    const tailRequest = '/sync/changes';
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture');
      if (url.pathname.endsWith('/manifest')) {
        expect(new Headers(init?.headers).has('If-None-Match')).toBe(false);
        return Response.json(pack.manifest);
      }
      if (url.pathname.includes('/chunks/')) {
        expect(url.searchParams.get('token')).toBe('pack-delivery-token');
        return Response.json(pack.chunks.find(({ digest }) => url.pathname.endsWith(digest)));
      }
      if (url.pathname === tailRequest && url.searchParams.get('lastMutationId') === 'archived') {
        return Response.json({
          code: 'CHECKPOINT_REQUIRED', channel: 'org:1', retainedLogFloor: cursor,
        }, { status: 409 });
      }
      expect(url.pathname).toBe(tailRequest);
      expect(url.searchParams.get('lastMutationId')).toBe(cursor.lastMutationId);
      expect(url.searchParams.get('since')).toBe(cursor.lastReceivedAt);
      return Response.json({ channel: 'org:1', mutations: [tail], cursor: tailCursor, hasMore: false });
    }));

    try {
      if (mode === 'retained') {
        await engine.db._cursors.put({
          channel: 'org:1', lastMutationId: 'archived', lastReceivedAt: '2026-12-01T00:00:01Z',
        });
        await engine.db.table('Student').put({ id: 'stale' });
      }
      await engine.sync();
      expect(engine.status).toBe('idle');
      expect(requests).toEqual([
        ...(mode === 'retained' ? [tailRequest] : []),
        '/sync/snapshot-packs/manifest', ...pack.chunks.map(({ digest }) => `/sync/snapshot-packs/chunks/${digest}`),
        tailRequest,
      ]);
      expect(await engine.db.table('Student').toArray()).toEqual([
        { id: 'fresh', name: 'Fresh with tail' }, { id: 'other', name: 'Other' },
      ]);
      expect(await engine.db._cursors.get('org:1')).toMatchObject(tailCursor);
    } finally {
      engine.stop();
      await engine.db.delete();
    }
  });

  it('rejects activation of a pack whose working set was evicted during download', async () => {
    const pack = await fixturePack();
    const engine = makeEngine(undefined, true);
    let notifyChunk!: () => void;
    const chunkStarted = new Promise<void>((resolve) => { notifyChunk = resolve; });
    let finishTransfer!: () => void;
    const transfer = new Promise<void>((resolve) => { finishTransfer = resolve; });
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const route = new URL(String(input)).pathname;
      if (route.endsWith('/manifest')) return Response.json(pack.manifest);
      notifyChunk();
      await transfer;
      return Response.json(pack.chunks.find(({ digest }) => route.endsWith(digest)));
    });
    vi.stubGlobal('fetch', fetcher);

    try {
      engine.subscribe({
        id: 'visible', tenantId: 'tenant-a', channel: 'org:1',
        projectionKey: 'reader', projectionRevision: 'grants:7', schemaVersion: '3',
      });
      const sync = engine.sync();
      await Promise.race([chunkStarted, sync.then(() => { throw new Error('No chunk request started'); })]);
      await engine.evict('visible');
      finishTransfer();
      await sync;

      expect(engine.status).toBe('idle');
      expect(await engine.db.table('Student').count()).toBe(0);
      expect((await engine.db._cursors.get('org:1'))?.lastMutationId).toBeNull();
      expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname))
        .not.toContain('/sync/changes');
    } finally {
      finishTransfer();
      engine.stop();
      await engine.waitForIdle();
      await engine.db.delete();
    }
  });

  it('rejects simultaneous snapshot subscriptions with different schemas for one channel', async () => {
    const engine = makeEngine(undefined, true);
    const descriptor = {
      id: 'visible', tenantId: 'tenant-a', channel: 'org:1',
      projectionKey: 'reader', projectionRevision: 'grants:7', schemaVersion: '3',
    };
    try {
      engine.subscribe(descriptor);
      expect(() => engine.subscribe({ ...descriptor, id: 'another', schemaVersion: '4' }))
        .toThrow(/conflicting projection identity/);
    } finally {
      engine.stop();
      await engine.db.delete();
    }
  });

  it.each([403, 404, 503])('preserves the replica and does not fall back when the pack manifest returns %i', async (status) => {
    const onAuthError = vi.fn();
    const engine = makeEngine(onAuthError);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}, { status }));
    vi.stubGlobal('fetch', fetcher);
    try {
      await engine.db.table('Student').put({ id: 'previous' });
      await engine.sync();
      expect(engine.status).toBe('error');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(new URL(String(fetcher.mock.calls[0][0])).pathname).toBe('/sync/snapshot-packs/manifest');
      expect(await engine.db.table('Student').toArray()).toEqual([{ id: 'previous' }]);
      expect(await engine.db._cursors.get('org:1')).toBeUndefined();
      expect(onAuthError.mock.calls).toEqual(status === 403 ? [[403, 'pull']] : []);
    } finally {
      engine.stop();
      await engine.db.delete();
    }
  });
});
