import { enqueue, installSnapshotPackFromHttp, openDatabase, SyncEngine } from '@maayo/client';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function installAndReplay() {
  const channel = 'org:browser/term:一';
  const tables = { Student: 'id' };
  const dbName = `maayo-spring-browser-${crypto.randomUUID()}`;
  const db = openDatabase(dbName, tables);
  const students = db.table('Student');
  let engine;
  try {
    await students.put({ id: 'stale-student', name: 'Before bootstrap' });
    const edit = await enqueue(db, {
      channel, entityType: 'Student', entityId: 'student-offline', op: 'CREATE',
      payload: { name: 'Queued offline' }, authorIdentityId: 'browser-fixture',
    });
    const started = performance.now();
    const manifest = await installSnapshotPackFromHttp(db, {
      baseUrl: location.origin,
      tenantId: 'test tenant/一',
      expectedChannel: channel,
      expectedProjectionKey: 'reader + fixture',
      expectedProjectionRevision: 'grants:1',
      supportedSchemaVersion: 'browser-v1',
      replaceEntityTypes: ['Student'],
    });
    check(manifest.protocolVersion === 2 && manifest.chunks.length === 2, 'Expected two Spring v2 chunks');
    const snapshotCursor = await db._cursors.get(channel);
    check(snapshotCursor.lastMutationId === 'snapshot-002'
      && snapshotCursor.lastReceivedAt === manifest.identity.throughCursor.lastReceivedAt, 'Snapshot cursor mismatch');
    const winner = snapshotCursor.lwwWinners?.['Student\0student-1'];
    check(winner?.mutationId === 'snapshot-001' && winner.deviceId === 'fixture-server',
      'Spring snapshot merge metadata did not survive activation');

    const first = await students.get('student-1');
    const second = await students.get('student-2');
    check(await students.count() === 2 && first?.name === 'Zoë' && first.coefficient === 1e-7
      && first.scores.a === 1 && first.scores.z === 2 && second?.name === 'Ada'
      && second.coefficient === 1.2e20 && second.scores.b === 0.5, 'Spring snapshot contents did not survive activation');
    check(await db._outbox.count() === 1 && (await db._outbox.get(edit.id))?.payload === edit.payload,
      'Snapshot activation did not preserve the queued edit');

    let pages = 0;
    let staleOutcome;
    engine = new SyncEngine({
      baseUrl: location.origin, dbName, tables, channels: [channel],
      onApplied: (mutation, outcome) => {
        if (mutation.id === 'tail-003') staleOutcome = outcome;
      },
      onTelemetry: event => {
        if (event.phase === 'pull' && event.status === 'end') pages++;
      },
    });
    await engine.sync();
    check(engine.status === 'idle', `Warm sync ended with status ${engine.status}`);
    const finalCursor = await db._cursors.get(channel);
    check(pages === 3 && finalCursor.lastMutationId === edit.id, 'Did not replay three pages through the accepted edit');
    check(staleOutcome === 'skipped', 'An older tail update overwrote the checkpoint winner');
    const history = await db._history.get(edit.id);
    check(await db._outbox.count() === 0 && history?.receivedAt === finalCursor.lastReceivedAt,
      'Queued edit was not acknowledged at the committed cursor');
    check(await students.count() === 3 && (await students.get('student-tail'))?.name === 'Remote tail'
      && (await students.get('student-1'))?.name === 'Zoë' && (await students.get('student-2'))?.name === 'Ada',
      'Replay did not preserve the snapshot and materialize the remote tail');
    return { ok: true, snapshotCursor, finalCursor, editId: edit.id, pages, elapsedMs: performance.now() - started };
  } finally {
    engine?.stop();
    await db.delete();
  }
}

let report;
try {
  report = await installAndReplay();
} catch (error) {
  report = { ok: false, error: error.stack ?? String(error) };
}
await fetch('/browser-fixture/result', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report),
});
