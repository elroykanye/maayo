import { DatabaseSync } from 'node:sqlite';

export function createNotesStore(path, { clock = Date.now } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS note_events (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      mutation TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS note_events_replay ON note_events (channel, received_at, id);
    CREATE INDEX IF NOT EXISTS note_events_clock ON note_events (received_at);
    CREATE TABLE IF NOT EXISTS demo_access (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
      revision INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO demo_access (id, allowed, revision) VALUES (1, 1, 1);
  `);
  const find = db.prepare('SELECT mutation, received_at FROM note_events WHERE id = ?');
  const lastReceipt = db.prepare('SELECT MAX(received_at) AS time FROM note_events');
  const insert = db.prepare('INSERT INTO note_events (id, channel, received_at, mutation) VALUES (?, ?, ?, ?)');
  const byTime = db.prepare(`
    SELECT mutation, received_at FROM note_events
    WHERE channel = ? AND received_at > ? ORDER BY received_at, id LIMIT ?
  `);
  const byCursor = db.prepare(`
    SELECT mutation, received_at FROM note_events
    WHERE channel = ? AND (received_at, id) > (?, ?) ORDER BY received_at, id LIMIT ?
  `);
  const forCheckpoint = db.prepare(`
    SELECT mutation, received_at FROM note_events WHERE channel = ? ORDER BY received_at, id
  `);
  const readAccess = db.prepare('SELECT allowed, revision FROM demo_access WHERE id = 1');
  const updateAccess = db.prepare('UPDATE demo_access SET allowed = ?, revision = revision + 1 WHERE id = 1 AND allowed <> ?');

  return {
    async insertOrRead(mutations) {
      // Reserve the write lock before allocating a server receipt and reading
      // by ID. A retry gets the committed mutation and its original receipt.
      db.exec('BEGIN IMMEDIATE');
      try {
        let time = lastReceipt.get().time ?? -1;
        const saved = [];
        for (const mutation of mutations) {
          const existing = find.get(mutation.id);
          if (existing) {
            saved.push(readEvent(existing));
            continue;
          }
          time = Math.max(clock(), time + 1);
          insert.run(mutation.id, mutation.channel, time, JSON.stringify(mutation));
          saved.push({ mutation, receivedAt: new Date(time) });
        }
        db.exec('COMMIT');
        return saved;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async findChanges(channel, since, limit) {
      return byTime.all(channel, since?.getTime() ?? -1, limit).map(readEvent);
    },
    async findChangesByCursor(channel, since, lastMutationId, limit) {
      return byCursor.all(channel, since.getTime(), lastMutationId, limit).map(readEvent);
    },
    checkpoint(channel) {
      // Both the rows and the high-water mark come from this single read.
      const events = forCheckpoint.all(channel).map(readEvent);
      const latest = new Map();
      for (const { mutation } of events) {
        const payload = JSON.parse(mutation.payload);
        const previous = latest.get(mutation.entityId);
        if (!previous || compareNoteWrites(mutation, previous.mutation) > 0) {
          latest.set(mutation.entityId, { mutation, payload });
        }
      }
      const head = events.at(-1);
      const records = [...latest.values()];
      return {
        throughCursor: head
          ? { lastMutationId: head.mutation.id, lastReceivedAt: head.receivedAt.toISOString() }
          : { lastMutationId: null, lastReceivedAt: null },
        rows: records.map(({ mutation, payload }) => ({
          entityType: 'Note', entityId: mutation.entityId, payload,
        })),
        mergeMetadata: records.map(({ mutation }) => ({
          entityType: 'Note',
          entityId: mutation.entityId,
          value: { policy: 'LWW', clientTs: mutation.clientTs, deviceId: mutation.deviceId, mutationId: mutation.id },
        })),
      };
    },
    sharedAccess() {
      const { allowed, revision } = readAccess.get();
      return { allowed: Boolean(allowed), revision: `shared:${revision}` };
    },
    setSharedAccess(allowed) {
      updateAccess.run(Number(allowed), Number(allowed));
    },
    close() {
      db.close();
    },
  };
}

function readEvent(event) {
  return { mutation: JSON.parse(event.mutation), receivedAt: new Date(event.received_at) };
}

function compareNoteWrites(a, b) {
  const left = [a.clientTs, a.deviceId, a.id];
  const right = [b.clientTs, b.deviceId, b.id];
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}
