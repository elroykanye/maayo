import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createNotesApp } from '../server.mjs';

test('Maayo serves the notes only to their granted board and binds the author', async () => {
  const { app, close } = await createNotesApp({ databasePath: ':memory:' });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const changes = channel => `${origin}/sync/changes?channel=${encodeURIComponent(channel)}`;
    assert.equal((await fetch(changes('notes:shared'))).status, 403);

    const page = await fetch(origin);
    assert.equal(page.status, 200);
    const cookie = page.headers.get('set-cookie').split(';', 1)[0];
    const session = await fetch(`${origin}/demo/session`, { headers: { cookie } }).then(response => response.json());
    assert.equal(session.shared.allowed, true);
    assert.equal((await fetch(changes('notes:shared'), { headers: { cookie } })).status, 200);

    const event = {
      id: 'personal-write', channel: 'notes:personal', entityType: 'Note', entityId: 'new-note',
      op: 'CREATE', authorIdentityId: session.author, deviceId: 'test-tab',
      clientTs: new Date().toISOString(), parentIds: [],
      payload: JSON.stringify({ title: 'Field notes', body: 'Written while disconnected', channel: 'notes:personal' }),
    };
    const push = mutation => fetch(`${origin}/sync/mutations`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [mutation] }),
    }).then(response => response.json());
    const { accepted } = await push(event);
    assert.equal(accepted[0].id, event.id);
    assert.deepEqual((await push(event)).accepted, accepted);
    assert.equal((await push({ ...event, id: 'wrong-author', authorIdentityId: 'other-writer' })).rejected[0].code,
      'author_mismatch');
    const shared = { ...event, id: 'readonly-write', channel: 'notes:shared',
      payload: JSON.stringify({ title: 'Cannot write here', body: '', channel: 'notes:shared' }) };
    assert.equal((await push(shared)).rejected.length, 1);

    const checkpoint = await fetch(`${origin}/sync/checkpoint?channel=notes%3Apersonal`, { headers: { cookie } });
    assert.equal(checkpoint.status, 200);
    const body = await checkpoint.json();
    assert.equal(body.protocolVersion, 2);
    assert.equal(body.rows.find(row => row.entityId === event.entityId).payload.title, 'Field notes');
    assert.equal(body.throughCursor.lastMutationId, event.id);

    const setAccess = originHeader => fetch(`${origin}/demo/access`, {
      method: 'POST', headers: { cookie, Origin: originHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowed: false }),
    });
    assert.equal((await setAccess('http://127.0.0.1:1')).status, 403);
    assert.equal((await setAccess(origin)).status, 200);
    assert.equal((await fetch(changes('notes:shared'), { headers: { cookie } })).status, 403);
    assert.equal((await fetch(changes('notes:personal'), { headers: { cookie } })).status, 200);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    close();
  }
});
