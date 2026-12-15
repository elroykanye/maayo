import { enqueue, installSnapshotPackFromHttp, MemorySnapshotChunkCache, openDatabase, SyncEngine } from '@maayo/client';

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

async function storageAndHeap() {
  const estimate = await navigator.storage.estimate();
  return { originStorageBytes: estimate.usage ?? null, approximateHeapBytes: performance.memory?.usedJSHeapSize ?? null };
}

function sameRecord(actual, expected) {
  return actual != null && Object.keys(actual).length === Object.keys(expected).length
    && Object.entries(expected).every(([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value));
}

async function stats(baseUrl) {
  return fetch(`${baseUrl}/stats`).then(response => response.json());
}

async function storageQuota(action) {
  const response = await fetch(`/quota/${action}`, { method: 'POST' });
  const result = await response.json();
  check(response.ok, `Could not ${action} Chromium storage quota: ${result.error}`);
  return result.quota;
}

async function runSample(plan, config) {
  const { identity, cursor, tailCursor, rows, quotaNotes, stalledChunkTimeoutMs, coldConcurrency } = config;
  const hasQuota = plan.mode === 'quota';
  const needsRetry = plan.mode !== 'cold';
  const quotaBytes = hasQuota ? await storageQuota('limit') : null;
  const dbName = `maayo-benchmark-${plan.id}-${crypto.randomUUID()}`;
  const tables = { Student: 'id' };
  const db = openDatabase(dbName, tables);
  const baseUrl = `${location.origin}/${plan.id}`;
  const phases = [];
  const cache = new MemorySnapshotChunkCache();
  const options = {
    baseUrl, tenantId: identity.tenantId, expectedChannel: identity.channel,
    expectedProjectionKey: identity.projectionKey, expectedProjectionRevision: identity.projectionRevision,
    supportedSchemaVersion: identity.schemaVersion,
    requestTimeoutMs: stalledChunkTimeoutMs || undefined,
    replaceEntityTypes: ['Student'], concurrency: plan.mode === 'cold' ? coldConcurrency : 1, cache, onPhase: event => phases.push(event),
  };
  let engine;
  try {
    const before = await storageAndHeap();
    const edit = await enqueue(db, {
      channel: identity.channel, entityType: 'Student', entityId: 'queued', op: 'CREATE',
      payload: { name: 'Offline queued edit' }, authorIdentityId: 'benchmark',
    });
    let interruptedMs = null;
    let errorName = null;
    let nativeAbort = null;
    if (needsRetry) {
      const previousRow = { id: 'prior', name: 'Existing replica' };
      await db.table('Student').put(previousRow);
      const previousCursor = {
        channel: identity.channel, lastMutationId: 'prior-head', lastReceivedAt: '2026-08-31T00:00:00Z',
      };
      await db._cursors.put(previousCursor);
      const captureAbort = event => { nativeAbort = event.target.error?.name ?? null; };
      const nativeDb = db.backendDB();
      if (hasQuota) nativeDb.addEventListener('abort', captureAbort, { capture: true, once: true });
      const started = performance.now();
      try {
        await installSnapshotPackFromHttp(db, options);
      } catch (error) {
        errorName = error.name;
      } finally {
        if (hasQuota) nativeDb.removeEventListener('abort', captureAbort, true);
      }
      interruptedMs = performance.now() - started;
      const afterDrop = await stats(baseUrl);
      if (hasQuota) {
        check(errorName && nativeAbort === 'QuotaExceededError' && afterDrop.requests.every(value => value === 1),
          `Expected an IndexedDB QuotaExceededError after downloading all chunks, got ${errorName} / ${nativeAbort}: ${JSON.stringify(afterDrop.requests)}`);
        check(phases.length === 0, 'Failed activation reported committed phases');
      } else {
        if (stalledChunkTimeoutMs) check(errorName === 'TimeoutError', `Stalled response produced ${errorName}`);
        check(errorName && afterDrop.requests[0] === 1 && afterDrop.requests[1] === 1
          && afterDrop.requests.slice(2).every(value => value === 0),
        `The expected chunk interruption did not occur: ${JSON.stringify(afterDrop.requests)}`);
      }
      check(await db.table('Student').count() === 1 && sameRecord(await db.table('Student').get('prior'), previousRow),
        'Failed install changed the previous replica');
      check(sameRecord(await db._cursors.get(identity.channel), previousCursor), 'Failed install changed the cursor');
      check(await db._outbox.count() === 1 && sameRecord(await db._outbox.get(edit.id), edit), 'Failed install changed the outbox');
      if (hasQuota) await storageQuota('release');
    }

    const started = performance.now();
    await installSnapshotPackFromHttp(db, options);
    const installMs = performance.now() - started;
    const stored = await db.table('Student').toArray();
    check(stored.length === rows && stored.every(row => {
      const index = Number(row.id.slice('student-'.length));
      return Number.isInteger(index) && index >= 0 && index < rows && row.id === `student-${index}`
        && row.name === `Student ${index}` && row.grade === index % 100
        && (!hasQuota || row.notes === `Row ${index}: ${quotaNotes}`);
    }), 'Stored rows do not match the snapshot');
    const activatedCursor = await db._cursors.get(identity.channel);
    check(activatedCursor.lastMutationId === cursor.lastMutationId
      && activatedCursor.lastReceivedAt === cursor.lastReceivedAt, 'Snapshot cursor is missing');
    check(sameRecord(await db._outbox.get(edit.id), edit), 'Snapshot activation changed the outbox');
    const after = await storageAndHeap();

    let catchUpMs = null;
    if (needsRetry) {
      engine = new SyncEngine({ baseUrl, dbName, tables, channels: [identity.channel] });
      const began = performance.now();
      await engine.sync();
      catchUpMs = performance.now() - began;
      check(engine.status === 'idle', `Warm sync ended with status ${engine.status}`);
      const warmedCursor = await db._cursors.get(identity.channel);
      check(warmedCursor.lastMutationId === tailCursor.lastMutationId
        && warmedCursor.lastReceivedAt === tailCursor.lastReceivedAt, 'Warm sync skipped the tail cursor');
      check(await db.table('Student').count() === rows + 1 && await db.table('Student').get('student-tail'),
        'Warm replay did not preserve the snapshot and apply the new row');
      check(await db._outbox.count() === 0 && await db._history.get(edit.id), 'Warm sync did not acknowledge the queued edit');
    }

    const observed = await stats(baseUrl);
    check(observed.requests.every((count, index) => count === (plan.mode === 'resume' && index === 1 ? 2 : 1)),
      'A completed chunk was fetched again or a missing chunk was skipped');
    if (needsRetry) {
      check(observed.pushes.length === 1 && observed.pushes[0].length === 1 && observed.pushes[0][0] === edit.id,
        'Warm sync sent the wrong queued edits');
      check(observed.cursors.length === 1 && observed.cursors[0].lastMutationId === cursor.lastMutationId
        && observed.cursors[0].lastReceivedAt === cursor.lastReceivedAt, 'Warm replay used the wrong compound cursor');
    }
    return {
      mode: plan.mode, installMs, interruptedMs, catchUpMs,
      ...(needsRetry ? { errorName } : {}),
      ...(hasQuota ? { quotaBytes, nativeAbort } : {}),
      chunkBodyBytes: observed.chunkBodyBytes,
      manifestBodyBytes: observed.manifestBodyBytes,
      warmBodyBytes: observed.warmBodyBytes,
      chunkRequests: observed.requests,
      peakInFlightChunks: observed.peakInFlightChunks,
      storageBefore: before, storageAfter: after, phases,
    };
  } finally {
    engine?.stop();
    await db.delete();
  }
}

async function runningBrowserVersion() {
  const hints = navigator.userAgentData;
  if (!hints) return null;
  let timer;
  try {
    const details = await Promise.race([
      hints.getHighEntropyValues(['fullVersionList']),
      new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
    ]);
    const brands = details?.fullVersionList ?? [];
    const version = brands.find(({ brand }) => brand === 'Google Chrome')
      ?? brands.find(({ brand }) => brand === 'Chromium');
    return version ? `${version.brand} ${version.version}` : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let result;
try {
  const config = await fetch('/plan').then(response => response.json());
  const samples = [];
  for (const plan of config.plans) samples.push(await runSample(plan, config));
  result = { ok: true, browser: navigator.userAgent, browserVersion: await runningBrowserVersion(), samples };
} catch (error) {
  result = { ok: false, error: error.stack ?? String(error) };
}
await fetch('/result', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result),
});
