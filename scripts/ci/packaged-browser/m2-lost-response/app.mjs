import { SyncEngine, enqueue } from '@maayo/client';

const channel = 'org:m2-lost-credit';
const instance = crypto.randomUUID();
const engine = new SyncEngine({
  baseUrl: location.origin,
  dbName: 'maayo-m2-lost-credit',
  channels: [channel],
  authHeaders: () => ({ Authorization: 'Bearer local-m2-credit-user' }),
  requestTimeoutMs: 5000,
});

async function state() {
  return {
    instance,
    outbox: await engine.db._outbox.toArray(),
    history: await engine.db._history.toArray(),
    cursor: await engine.db._cursors.get(channel),
    status: engine.status,
  };
}

async function render() {
  const snapshot = await state();
  document.querySelector('#pending').textContent = snapshot.outbox.length;
  document.querySelector('#status').textContent = snapshot.status;
}

document.querySelector('#queue').onclick = async () => {
  try {
    await enqueue(engine.db, {
      channel, entityType: 'Credit', entityId: 'account-1', op: 'UPDATE',
      payload: { credit: 7 }, authorIdentityId: 'fixture-credit-user',
    });
    await render();
  } catch (error) {
    window.fixtureError = String(error);
  }
};

window.fixture = {
  state,
  async sync() {
    await engine.syncOnce();
    await render();
    return engine.status;
  },
};
await render();
