import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNotesStore } from '../store.mjs';

const room = 'notes:shared';
const privateRoom = 'notes:private';
const fixedTime = Date.parse('2026-09-01T00:00:00Z');

function note(id, { channel = room, name = 'Field observations', entityId = 'note-1', clientTs = '2026-09-01T00:00:00Z' } = {}) {
  return {
    id, channel, entityType: 'Note', entityId, op: 'UPDATE',
    payload: JSON.stringify({ title: name, body: 'Offline capture' }),
    authorIdentityId: 'demo:writer', deviceId: 'writer-1', clientTs, parentIds: [],
  };
}

test('duplicate delivery retains the committed mutation and receipt after reopening', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'maayo-notes-test-'));
  const path = join(directory, 'test.sqlite');
  let store = createNotesStore(path, { clock: () => fixedTime });
  try {
    const [original] = await store.insertOrRead([note('event-1')]);
    store.setSharedAccess(false);
    store.close();
    store = createNotesStore(path, { clock: () => fixedTime + 1000 });
    const [duplicate, second] = await store.insertOrRead([
      note('event-1', { name: 'Duplicate' }),
      note('event-2', { name: 'Next note', entityId: 'note-2' }),
    ]);
    assert.deepEqual(duplicate, original);
    assert.deepEqual(store.sharedAccess(), { allowed: false, revision: 'shared:2' });
    store.setSharedAccess(false);
    assert.equal(store.sharedAccess().revision, 'shared:2');
    assert.ok(second.receivedAt > original.receivedAt);
    assert.equal((await store.findChanges(room, null, 10)).length, 2);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('compound replay is scoped to its board and does not repeat the boundary', async () => {
  const store = createNotesStore(':memory:', { clock: () => fixedTime });
  try {
    await store.insertOrRead([note('event-c'), note('event-private', { channel: privateRoom }), note('event-a')]);
    const [first] = await store.findChanges(room, null, 1);
    const remaining = await store.findChangesByCursor(room, first.receivedAt, first.mutation.id, 10);
    assert.equal(first.mutation.id, 'event-c');
    assert.deepEqual(remaining.map(({ mutation }) => mutation.id), ['event-a']);
  } finally {
    store.close();
  }
});

test('checkpoint returns one channel with a consistent high-water mark and winner', async () => {
  const store = createNotesStore(':memory:', { clock: () => fixedTime });
  try {
    const [winner, tail] = await store.insertOrRead([
      note('event-new', { name: 'Current note', clientTs: '2026-09-02T00:00:00Z' }),
      note('event-old', { name: 'Older note', clientTs: '2026-09-01T00:00:00Z' }),
      note('event-private', { channel: privateRoom, entityId: 'private-note' }),
    ]);
    const snapshot = store.checkpoint(room);
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0].payload.title, 'Current note');
    assert.equal(snapshot.mergeMetadata[0].value.mutationId, winner.mutation.id);
    assert.deepEqual(snapshot.throughCursor, {
      lastMutationId: tail.mutation.id, lastReceivedAt: tail.receivedAt.toISOString(),
    });
  } finally {
    store.close();
  }
});
