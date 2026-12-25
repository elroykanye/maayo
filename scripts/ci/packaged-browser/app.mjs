import { SyncEngine, enqueue } from '@maayo/client';
const channel = 'org:m1';
const edition = location.pathname.split('/')[1];
const engine = new SyncEngine({ baseUrl: location.origin, dbName: 'maayo-m1', channels: [channel], tables: { Note: 'id' } });
const notes = engine.db.table('Note');
const form = document.querySelector('form');
const pending = document.querySelector('#pending');
const board = document.querySelector('#notes');
const connection = document.querySelector('#connection');
async function state() {
  return { edition, online: navigator.onLine, pending: await engine.db._outbox.toArray(),
    rows: await notes.toArray(), history: await engine.db._history.toArray() };
}
async function render() {
  const snapshot = await state();
  pending.textContent = String(snapshot.pending.length);
  connection.textContent = snapshot.online ? 'Online' : 'Offline';
  const visible = new Map(snapshot.rows.map(row => [row.id, row.title]));
  for (const row of snapshot.pending) visible.set(row.entityId, JSON.parse(row.payload).title);
  board.replaceChildren(...[...visible.values()].map(title => {
    const item = document.createElement('li');
    item.textContent = title;
    return item;
  }));
}
form.onsubmit = async event => {
  event.preventDefault();
  try {
    const title = form.elements.title.value;
    const id = crypto.randomUUID();
    const payload = { id, title, updatedAt: new Date().toISOString() };
    await engine.db.transaction('rw', notes, engine.db._outbox, async () => {
      await notes.put(payload);
      await enqueue(engine.db, { channel, entityType: 'Note', entityId: id, op: 'CREATE',
        payload, authorIdentityId: 'fixture-user' });
    });
    form.reset();
    await render();
  } catch (error) { window.fixtureError = String(error); }
};
const sync = async () => {
  await engine.syncOnce();
  await render();
  return engine.status;
};
addEventListener('online', () => { if (edition === 'new') sync().catch(error => { window.fixtureError = String(error); }); });
await render();
window.fixture = { state, sync };
