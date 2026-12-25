import { afterEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { openDatabase, pull, SyncEngine } from '../index';

const channel = 'org:1';
const previous = { lastMutationId: 'm-2', lastReceivedAt: '2026-12-01T00:00:00.000001Z' };
const next = { ...previous, lastMutationId: 'm-3' };
const request = { channel, baseUrl: 'https://sync.example.test' };
const mutation = {
  id: 'm-3', channel, entityType: 'Student', entityId: 's-1', op: 'UPDATE',
  payload: '{"name":"New"}', authorIdentityId: 'u-1', deviceId: 'server',
  clientTs: '2026-12-01T00:00:01Z', parentIds: [],
};

describe('replay cursor progress', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['the same instant with a different spelling', { ...previous, lastReceivedAt: '2026-12-01T01:00:00.000001+01:00' }],
    ['an earlier instant', { ...next, lastReceivedAt: '2026-12-01T00:00:00Z' }],
    ['an incomplete cursor', { ...next, lastReceivedAt: null }],
  ] as const)('preserves local state if a continuing page returns %s', async (_case, cursor) => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      channel, mutations: [mutation], cursor, hasMore: true,
    })));
    try {
      await db.table('Student').put({ id: 's-1', name: 'Previous' });
      await db._cursors.put({ channel, ...previous });
      await expect(pull(db, request)).rejects.toThrow('Replay continuation cursor did not advance');
      expect(await db.table('Student').get('s-1')).toEqual({ id: 's-1', name: 'Previous' });
      expect(await db._cursors.get(channel)).toEqual({ channel, ...previous });
      expect(await db._history.count()).toBe(0);
    } finally {
      await db.delete();
    }
  });

  it.each([
    [{ ...next, lastReceivedAt: '2026-12-01 00:00:00Z' }, undefined],
    [{ ...previous, lastReceivedAt: '2026-12-01T00:00:00Z' },
      { ...previous, lastReceivedAt: '2026-12-01 00:00:00Z' }],
  ] as const)('rejects an invalid or non-advancing continuation with timestamps %j', async (cursor, stored) => {
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      channel, mutations: [mutation], cursor, hasMore: true,
    })));
    try {
      if (stored) await db._cursors.put({ channel, ...stored });
      await expect(pull(db, request)).rejects.toThrow('Replay continuation cursor did not advance');
      expect(await db._cursors.get(channel)).toEqual(stored ? { channel, ...stored } : undefined);
      expect(await db.table('Student').count()).toBe(0);
    } finally {
      await db.delete();
    }
  });

  it('accepts the server’s tied ID order and an unchanged terminal cursor', async () => {
    const oldCursor = { ...previous, lastMutationId: '\uE000' };
    const serverCursor = { ...previous, lastMutationId: '\u{10000}' };
    const db = openDatabase(crypto.randomUUID(), { Student: 'id' });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        channel, mutations: [{ ...mutation, id: serverCursor.lastMutationId }], cursor: serverCursor, hasMore: true,
      }))
      .mockResolvedValueOnce(Response.json({ channel, mutations: [], cursor: serverCursor, hasMore: false })));
    try {
      await db._cursors.put({ channel, ...oldCursor });
      await expect(pull(db, request)).resolves.toMatchObject({ cursor: serverCursor, hasMore: true });
      await expect(pull(db, request)).resolves.toMatchObject({ cursor: serverCursor, hasMore: false });
      expect(await db.table('Student').get('s-1')).toMatchObject({ name: 'New' });
    } finally {
      await db.delete();
    }
  });

  it('rejects a tied cursor cycle before applying the repeated page', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ channel, mutations: [mutation], cursor: next, hasMore: true }))
      .mockResolvedValueOnce(Response.json({
        channel, mutations: [{ ...mutation, id: previous.lastMutationId, entityId: 'skipped' }],
        cursor: { ...previous, lastReceivedAt: '2026-12-01T01:00:00.000001+01:00' }, hasMore: true,
      }))
      .mockRejectedValue(new Error('Unexpected extra pull'));
    vi.stubGlobal('fetch', fetcher);
    const engine = new SyncEngine({ baseUrl: request.baseUrl, channels: [channel], dbName: crypto.randomUUID(),
      tables: { Student: 'id' } });
    try {
      await engine.db._cursors.put({ channel, ...previous });
      await engine.sync();
      expect(engine.status).toBe('error');
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(await engine.db._cursors.get(channel)).toMatchObject(next);
      expect(await engine.db.table('Student').get('skipped')).toBeUndefined();
    } finally {
      engine.stop();
      await engine.db.delete();
    }
  });

  it('stops the engine after a single non-advancing response', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ channel, mutations: [], cursor: previous, hasMore: true }))
      .mockRejectedValue(new Error('Unexpected extra pull'));
    vi.stubGlobal('fetch', fetcher);
    const engine = new SyncEngine({ baseUrl: request.baseUrl, channels: [channel], dbName: crypto.randomUUID() });
    try {
      await engine.db._cursors.put({ channel, ...previous });
      await engine.sync();
      expect(engine.status).toBe('error');
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      engine.stop();
      await engine.db.delete();
    }
  });
});
