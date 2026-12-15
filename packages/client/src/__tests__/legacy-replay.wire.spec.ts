import { createServer, type Server } from 'node:http';
import { expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import type { Mutation } from '@maayo/protocol';
import { SyncEngine } from '../engine';

it('continues across HTTP pages after replaying legacy data', async () => {
  const channel = 'org:wire';
  const clientTs = '2026-09-01T12:00:00.000Z';
  const legacy: Mutation = {
    id: 'legacy',
    channel,
    entityType: 'Student',
    entityId: 'old-student',
    op: 'CREATE',
    payload: '[]',
    authorIdentityId: 'user-1',
    deviceId: 'device-1',
    clientTs,
    parentIds: [],
  };
  const valid: Mutation = {
    ...legacy,
    id: 'valid',
    entityId: 'student-1',
    payload: JSON.stringify({ name: 'Ada' }),
  };
  const seenCursors: Array<string | null> = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method !== 'GET' || url.pathname !== '/sync/changes') {
      response.writeHead(404).end();
      return;
    }
    const previous = url.searchParams.get('lastMutationId');
    seenCursors.push(previous);
    const page = seenCursors.length === 1 ? legacy : valid;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      channel,
      mutations: [page],
      cursor: { lastMutationId: page.id, lastReceivedAt: clientTs },
      hasMore: page === legacy,
    }));
  });
  const baseUrl = await listen(server);
  const engine = new SyncEngine({
    baseUrl,
    dbName: `test-http-legacy-${crypto.randomUUID()}`,
    channels: [channel],
    tables: { Student: 'id, name' },
  });
  try {
    await engine.sync();

    expect(seenCursors).toEqual([null, 'legacy']);
    expect(engine.status).toBe('idle');
    expect(await engine.db.table('Student').toArray()).toMatchObject([{ id: 'student-1', name: 'Ada' }]);
    expect(await engine.db._cursors.get(channel)).toMatchObject({ lastMutationId: 'valid' });
  } finally {
    engine.stop();
    try {
      await engine.db.delete();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Client test server has no TCP address');
  return `http://127.0.0.1:${address.port}`;
}
