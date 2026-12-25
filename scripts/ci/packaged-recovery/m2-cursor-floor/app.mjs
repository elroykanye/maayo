import { SyncEngine } from '@maayo/client';

const channel = 'org:m2-note-floor';
const principal = 'fixture-note-reader';
const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([principal, channel, 'default'].join('\0')));
const projectionKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
let checkpointInFlight = false;
const engine = new SyncEngine({
  baseUrl: location.origin,
  dbName: 'maayo-recovery-floor',
  channels: [channel],
  tables: { Note: 'id' },
  authHeaders: () => ({ Authorization: 'Bearer local-m2-note-reader' }),
  checkpoint: {
    projectionKey, expectedProjectionRevision: 'identity-v1', supportedSchemaVersion: 'v1',
    replaceEntityTypes: ['Note'],
  },
  onTelemetry(event) {
    if (event.phase === 'checkpoint' && event.status === 'start') checkpointInFlight = true;
    if (event.phase === 'checkpoint' && event.status === 'end') checkpointInFlight = false;
  },
  requestTimeoutMs: 5000,
});
const button = document.querySelector('#sync');
const notice = document.querySelector('#status');

async function snapshot() {
  return {
    rows: await engine.db.table('Note').toArray(),
    cursor: await engine.db._cursors.get(channel),
    status: notice.textContent,
    titles: [...document.querySelectorAll('#notes li')].map(item => item.textContent),
  };
}

async function render() {
  const notes = await engine.db.table('Note').toArray();
  document.querySelector('#notes').replaceChildren(...notes.map(note => {
    const item = document.createElement('li');
    item.textContent = note.title;
    return item;
  }));
}

button.onclick = async () => {
  button.disabled = true;
  notice.textContent = 'Syncing';
  checkpointInFlight = false;
  await engine.syncOnce();
  await render();
  if (engine.status === 'error') {
    notice.textContent = checkpointInFlight ? 'Recovery paused. Saved notes are still available.' : 'Sync paused.';
    button.textContent = 'Retry sync';
  } else {
    notice.textContent = 'Notes are up to date.';
    button.textContent = 'Sync notes';
  }
  button.disabled = false;
};
await render();
window.fixture = { snapshot };
