import { enqueue, installSnapshotPackFromHttp, openDatabase, SyncEngine } from '@maayo/client';

const channel = 'org:browser/term:一';
const tables = { Student: 'id' };

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function installAndReplay() {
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
    check(pages === 4 && finalCursor.lastMutationId === edit.id, 'Did not replay four pages through the accepted edit');
    check(staleOutcome === 'skipped', 'An older tail update overwrote the checkpoint winner');
    check((await students.get('student-2'))?.name === 'Ada revised', 'Spring replay skipped a newer fractional timestamp');
    const history = await db._history.get(edit.id);
    check(await db._outbox.count() === 0 && history?.receivedAt === finalCursor.lastReceivedAt,
      'Queued edit was not acknowledged at the committed cursor');
    check(await students.count() === 4 && (await students.get('student-tail'))?.name === 'Remote tail'
      && (await students.get('student-offline'))?.name === 'Queued offline'
      && (await students.get('student-1'))?.name === 'Zoë',
      'Replay did not preserve the snapshot and materialize the remote tail');
    return { ok: true, snapshotCursor, finalCursor, editId: edit.id, pages, elapsedMs: performance.now() - started };
  } finally {
    engine?.stop();
    await db.delete();
  }
}

async function recoverAfterArchive() {
  const archived = await fetch('/browser-fixture/archive', { method: 'POST' });
  check(archived.ok, `Could not archive the Spring test log: HTTP ${archived.status}`);
  const floor = await archived.json();
  const dbName = `maayo-spring-returning-${crypto.randomUUID()}`;
  const db = openDatabase(dbName, tables);
  const students = db.table('Student');
  const browserFetch = globalThis.fetch;
  let engine;
  try {
    const oldCursor = { lastMutationId: 'archived-local-cursor', lastReceivedAt: '2025-09-01T00:00:00Z' };
    await db._cursors.put({ channel, ...oldCursor });
    await students.put({ id: 'removed-before-retention', name: 'Expired copy' });
    const edit = await enqueue(db, {
      channel, entityType: 'Student', entityId: 'student-returning', op: 'CREATE',
      payload: { name: 'Edited during offline period' }, authorIdentityId: 'browser-fixture',
    });

    const requests = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(input, location.origin);
      const response = await browserFetch(input, init);
      const { pathname, searchParams } = url;
      const request = { pathname, status: response.status };
      if (pathname === '/sync/changes') {
        request.conditional = new Headers(init.headers).has('If-None-Match');
        request.lastMutationId = searchParams.get('lastMutationId');
        request.lastReceivedAt = searchParams.get('since');
        if (response.status === 409) {
          const conflict = await response.clone().json();
          check(conflict.code === 'CHECKPOINT_REQUIRED' && conflict.channel === channel
            && conflict.retainedLogFloor.lastMutationId === floor.lastMutationId
            && conflict.retainedLogFloor.lastReceivedAt === floor.lastReceivedAt, 'Unexpected retained-log conflict');
        }
      }
      if (pathname === '/sync/checkpoint') {
        request.conditional = new Headers(init.headers).has('If-None-Match');
        request.version = searchParams.get('checkpointVersion');
        request.receiptBeforeActivation = (await db._outbox.get(edit.id))?.syncedAt;
        check((await students.get('removed-before-retention'))?.name === 'Expired copy',
          'Previous replica changed before checkpoint activation');
        if (response.ok) {
          check((await response.clone().json()).protocolVersion === 2, 'Spring did not return a v2 checkpoint body');
        }
      }
      requests.push(request);
      return response;
    };

    engine = new SyncEngine({
      baseUrl: location.origin, dbName, tables, channels: [channel],
      authHeaders: () => ({ 'If-None-Match': '"cached-checkpoint"' }),
      checkpoint: {
        projectionKey: 'reader + fixture', expectedProjectionRevision: 'grants:1',
        supportedSchemaVersion: 'browser-v1', replaceEntityTypes: ['Student'],
      },
    });
    await engine.sync();
    check(requests[1]?.status === 409, `Spring accepted the archived cursor: ${JSON.stringify(requests)}`);
    check(engine.status === 'error', 'An unavailable checkpoint must fail the sync cycle');
    const failedCursor = await db._cursors.get(channel);
    const failedOutbox = await db._outbox.get(edit.id);
    check(await students.count() === 1 && (await students.get('removed-before-retention'))?.name === 'Expired copy'
      && failedCursor.lastMutationId === oldCursor.lastMutationId
      && failedCursor.lastReceivedAt === oldCursor.lastReceivedAt, 'Failed recovery altered the previous replica or cursor');
    check(await db._outbox.count() === 1 && failedOutbox?.syncedAt
      && failedOutbox.syncedAt === requests[2]?.receiptBeforeActivation && failedOutbox.payload === edit.payload,
      'Failed recovery lost the queued edit or its acknowledgement');
    await engine.sync();
    check(engine.status === 'idle', `Automatic retention recovery ended with status ${engine.status}`);
    check(requests.map(request => `${request.pathname}:${request.status}`).join(',') === [
      '/sync/mutations:200', '/sync/changes:409', '/sync/checkpoint:503',
      '/sync/changes:409', '/sync/checkpoint:200',
      '/sync/changes:200', '/sync/changes:200', '/sync/changes:200', '/sync/changes:200', '/sync/changes:200',
    ].join(','), `Unexpected recovery sequence: ${JSON.stringify(requests)}`);
    check(requests[1].conditional && requests[1].lastMutationId === oldCursor.lastMutationId
      && requests[1].lastReceivedAt === oldCursor.lastReceivedAt, 'First pull did not attempt the old cursor');
    const checkpointRequest = requests[4];
    check([requests[2], checkpointRequest].every(request => request.version === '2' && request.conditional === false),
      'Recovery must request an unconditional v2 checkpoint');
    check(requests[5].lastMutationId === floor.lastMutationId && requests[5].lastReceivedAt === floor.lastReceivedAt,
      'Recovery skipped the checkpoint compound cursor');
    const cursor = await db._cursors.get(channel);
    const history = await db._history.get(edit.id);
    check(cursor.lastMutationId === edit.id && cursor.lastReceivedAt === failedOutbox.syncedAt
      && cursor.lastReceivedAt === checkpointRequest.receiptBeforeActivation
      && history?.source === 'local' && history.receivedAt === cursor.lastReceivedAt && await db._outbox.count() === 0,
      'Recovery did not keep the original acknowledgement and drain the outbox');
    check(await students.count() === 5 && !(await students.get('removed-before-retention'))
      && (await students.get('student-returning'))?.name === 'Edited during offline period'
      && (await students.get('student-offline'))?.name === 'Queued offline'
      && (await students.get('student-tail'))?.name === 'Remote tail'
      && (await students.get('student-1'))?.name === 'Zoë' && (await students.get('student-2'))?.name === 'Ada revised',
      'Recovered replica differs from the checkpoint plus retained tail');
    const count = requests.length;
    await engine.sync();
    const repeated = await db._cursors.get(channel);
    check(engine.status === 'idle' && repeated.lastMutationId === cursor.lastMutationId
      && repeated.lastReceivedAt === cursor.lastReceivedAt && requests.length === count + 1
      && requests[count].pathname === '/sync/changes' && requests[count].status === 200
      && requests[count].lastMutationId === cursor.lastMutationId && requests[count].lastReceivedAt === cursor.lastReceivedAt,
      'A repeat sync sent the edit or moved the cursor again');
    return { cursor, editId: edit.id, requests };
  } finally {
    globalThis.fetch = browserFetch;
    engine?.stop();
    await db.delete();
  }
}

async function recoverUsingSnapshotPack(floor, expectedFinal) {
  const dbName = `maayo-spring-pack-recovery-${crypto.randomUUID()}`;
  const browserFetch = globalThis.fetch;
  const requests = [];
  const engine = new SyncEngine({
    baseUrl: location.origin, dbName, tables, channels: [channel],
    authHeaders: () => ({ 'If-None-Match': '"cached-checkpoint"' }),
    checkpoint: {
      projectionKey: 'reader + fixture', expectedProjectionRevision: 'grants:1',
      supportedSchemaVersion: 'browser-v1', replaceEntityTypes: ['Student'],
      snapshotPack: { tenantId: 'test tenant/一', concurrency: 1 },
    },
  });
  try {
    const students = engine.db.table('Student');
    await students.put({ id: 'stale-pack-copy' });
    await engine.db._cursors.put({
      channel, lastMutationId: 'archived-pack-cursor', lastReceivedAt: '2025-09-01T00:00:00Z',
    });
    globalThis.fetch = async (input, init) => {
      const url = new URL(input, location.origin);
      const response = await browserFetch(input, init);
      requests.push({
        path: url.pathname, status: response.status,
        hasValidator: new Headers(init.headers).has('If-None-Match'),
        lastMutationId: url.searchParams.get('lastMutationId'),
        lastReceivedAt: url.searchParams.get('since'),
        ...(url.pathname === '/sync/snapshot-packs/manifest' && response.ok
          ? { protocolVersion: (await response.clone().json()).protocolVersion } : {}),
      });
      return response;
    };
    await engine.sync();
    check(engine.status === 'idle', `Engine snapshot recovery ended with status ${engine.status}`);
    check(requests[0].path === '/sync/changes' && requests[0].status === 409
      && requests[0].lastMutationId === 'archived-pack-cursor', 'Engine did not try the archived cursor');
    const manifest = requests[1];
    check(manifest.path === '/sync/snapshot-packs/manifest' && manifest.status === 200
      && manifest.protocolVersion === 2 && !manifest.hasValidator, 'Engine did not request a full Spring v2 snapshot manifest');
    check(requests.slice(2, 4).every(item => item.path.startsWith('/sync/snapshot-packs/chunks/')
      && item.status === 200 && !item.hasValidator), 'Engine did not receive both signed Spring snapshot chunks');
    check(requests[4].path === '/sync/changes' && requests[4].lastMutationId === floor.lastMutationId
      && requests[4].lastReceivedAt === floor.lastReceivedAt, 'Engine did not tail the snapshot compound cursor');
    check(requests.slice(4).every(item => item.path === '/sync/changes' && item.status === 200),
      'Engine replay did not finish using retained pages');
    const cursor = await engine.db._cursors.get(channel);
    check(cursor.lastMutationId === expectedFinal.lastMutationId && cursor.lastReceivedAt === expectedFinal.lastReceivedAt
      && await students.count() === 5 && !(await students.get('stale-pack-copy'))
      && (await students.get('student-1'))?.name === 'Zoë' && (await students.get('student-2'))?.name === 'Ada revised'
      && (await students.get('student-returning'))?.name === 'Edited during offline period',
      'Pack recovery did not materialize the full replica and retained tail');
    return { cursor, requests };
  } finally {
    globalThis.fetch = browserFetch;
    engine.stop();
    await engine.db.delete();
  }
}

let report;
try {
  const pack = await installAndReplay();
  const recovery = await recoverAfterArchive();
  report = { ...pack, recovery, packRecovery: await recoverUsingSnapshotPack(pack.snapshotCursor, recovery.cursor) };
} catch (error) {
  report = { ok: false, error: error.stack ?? String(error) };
}
await fetch('/browser-fixture/result', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report),
});
