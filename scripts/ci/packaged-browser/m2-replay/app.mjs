import { SyncEngine } from '@maayo/client';

const channel = 'org:m2-credits';
const replica = location.pathname.split('/')[1];
const instance = crypto.randomUUID();
const engine = new SyncEngine({
  baseUrl: location.origin,
  dbName: `maayo-m2-${replica}`,
  channels: [channel],
  tables: { Account: 'id' },
  authHeaders: () => ({ Authorization: 'Bearer local-m2-reader' }),
  requestTimeoutMs: 5000,
  async applyMutation(db, mutation, defaultApply) {
    if (mutation.entityType !== 'Account') return defaultApply();
    const accounts = db.table('Account');
    const row = await accounts.get(mutation.entityId)
      ?? { id: mutation.entityId, balance: 0, applied: [] };
    await accounts.put({
      ...row,
      balance: row.balance + JSON.parse(mutation.payload).credit,
      applied: [...row.applied, mutation.id],
    });
    return 'applied';
  },
});

async function snapshot() {
  return {
    instance,
    account: await engine.db.table('Account').get('fixture-account') ?? null,
    cursor: await engine.db._cursors.get(channel) ?? null,
    history: (await engine.db._history.toArray()).map(({ receivedAt, ...row }) => row),
    outbox: await engine.db._outbox.toArray(),
  };
}

async function render() {
  const { account } = await snapshot();
  document.querySelector('#balance').textContent = account?.balance ?? 0;
  document.querySelector('#applied').textContent = account?.applied.length ?? 0;
}

// Keep one deferred write outside the intentionally read-only replay traffic.
const deferredId = 'fixture-deferred-credit';
if (!await engine.db._outbox.get(deferredId)) {
  await engine.db._outbox.add({
    id: deferredId, channel, entityType: 'Account', entityId: 'deferred-account', op: 'CREATE',
    payload: '{"credit":5}', authorIdentityId: 'fixture-writer', deviceId: 'fixture-device',
    clientTs: '2026-12-18T10:00:00Z', nextAttemptAt: '2099-01-01T00:00:00Z', parentIds: [],
  });
}
await render();
window.fixture = {
  snapshot,
  async sync() {
    await engine.syncOnce();
    await render();
    return engine.status;
  },
};
