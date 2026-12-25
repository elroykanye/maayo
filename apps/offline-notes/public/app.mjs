import { enqueue, SyncEngine } from '@maayo/client';
import { liveQuery } from 'dexie';

const channels = { personal: 'notes:personal', shared: 'notes:shared' };
const byId = id => document.getElementById(id);
const form = byId('compose');
const accessChannel = new BroadcastChannel('field-notes-shared-access');
let session;
let board = 'personal';
let editing;
let sharedRevision;
let sharedChecked = false;
let saving = false;
let needsRevalidation = false;
let replica = { notes: [], outbox: [] };
let work = Promise.resolve();

const engine = new SyncEngine({
  baseUrl: location.origin, dbName: 'maayo-field-notes', channels: [],
  tables: { Note: 'id, channel' }, pushBatchSize: 10,
  checkpoint: {
    projectionKey: channel => `${session.author}/${channel}`,
    supportedSchemaVersion: 'offline-notes-v1', replaceEntityTypes: ['Note'],
  },
});

const db = engine.db;
const subscribe = liveQuery(async () => ({
  notes: await db.table('Note').toArray(), outbox: await db._outbox.toArray(),
})).subscribe({
  next(data) { replica = data; render(); },
  error(error) { setStatus(`Could not read local notes. ${error.message}`); },
});

function render() {
  const shared = board === 'shared';
  const online = navigator.onLine;
  byId('connection').textContent = online ? 'Online' : 'Offline';
  const queued = replica.outbox.filter(row => !row.syncedAt && !row.rejectedAt);
  byId('queued').textContent = String(queued.length);
  byId('sync').disabled = !online || !session;
  byId('save').disabled = !session || saving;
  byId('access').disabled = !online || !session;
  byId('access').textContent = session?.shared.allowed === false ? 'Restore access' : 'Revoke access';
  byId('access-detail').textContent = session
    ? (session.shared.allowed ? 'Shared notes are available.' : 'Shared notes are locked.')
    : 'Checking server access…';
  byId('board-heading').textContent = shared ? 'Shared notes' : 'Personal notes';
  byId('board-detail').textContent = shared
    ? 'Notes published by the field team stay on this device while access is granted.'
    : 'Notes saved here are kept on this device while you’re offline.';
  for (const button of document.querySelectorAll('[data-board]')) {
    button.setAttribute('aria-pressed', String(button.dataset.board === board));
  }
  form.hidden = shared;
  const locked = shared && (!session?.shared.allowed || needsRevalidation);
  const notes = locked ? [] : visibleNotes(channels[board]);
  byId('notes').replaceChildren(...notes.map(noteCard));
  const empty = byId('empty');
  empty.hidden = notes.length !== 0;
  empty.textContent = locked ? 'Shared access is locked.' : (session ? 'No notes on this board yet.' : 'Opening the local database…');
}

function visibleNotes(channel) {
  const notes = new Map(replica.notes.filter(note => note.channel === channel).map(note => [note.id, note]));
  for (const row of replica.outbox) {
    if (row.channel !== channel) continue;
    const status = row.rejectedAt ? 'Needs attention' : (row.syncedAt ? 'Acknowledged' : 'Queued');
    notes.set(row.entityId, { ...JSON.parse(row.payload), id: row.entityId, status });
  }
  return [...notes.values()].sort((a, b) => Number(Boolean(b.status)) - Number(Boolean(a.status)) || a.title.localeCompare(b.title));
}

function noteCard(note) {
  const article = document.createElement('article');
  article.className = 'note';
  article.dataset.noteId = note.id;
  const title = document.createElement('h3');
  title.textContent = note.title;
  const body = document.createElement('p');
  body.textContent = note.body;
  const footer = document.createElement('footer');
  const status = document.createElement('span');
  status.className = 'note-status';
  status.textContent = note.status ?? 'Synced';
  footer.append(status);
  if (note.channel === channels.personal) {
    const edit = document.createElement('button');
    edit.className = 'button subtle';
    edit.type = 'button';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit ${note.title}`);
    edit.addEventListener('click', () => {
      editing = note.id;
      byId('title').value = note.title;
      byId('body').value = note.body;
      byId('compose-heading').textContent = 'Edit note';
      byId('cancel').hidden = false;
      byId('title').focus();
    });
    footer.append(edit);
  }
  article.append(title, body, footer);
  return article;
}

function setStatus(message) {
  byId('status').textContent = message;
}

function schedule(run) {
  // Keep each tab's work ordered. The browser lock also serializes grant
  // reconciliation and manual sync across tabs sharing this IndexedDB database.
  work = work.then(() => navigator.locks
    ? navigator.locks.request('maayo-field-notes-sync', run)
    : run()).catch(error => setStatus(error.message));
  return work;
}

function descriptor(name, revision) {
  const channel = channels[name];
  return { id: name, channel, projectionRevision: revision, tenantId: session.tenantId,
    projectionKey: `${session.author}/${channel}`, schemaVersion: session.schemaVersion };
}

async function reconcile(next) {
  const first = !session;
  session = next;
  needsRevalidation = false;
  render();
  if (first) engine.subscribe(descriptor('personal', next.personal.revision));
  if (sharedRevision && (!next.shared.allowed || sharedRevision !== next.shared.revision)) {
    await engine.evict('shared');
    sharedRevision = undefined;
  }
  if (next.shared.allowed && !sharedRevision) {
    engine.subscribe(descriptor('shared', next.shared.revision));
    sharedRevision = next.shared.revision;
  } else if (!next.shared.allowed && !sharedChecked) {
    // A newly opened tab can see a database created under a previous grant.
    // Register its descriptor for eviction and complete eviction before syncing.
    engine.subscribe(descriptor('shared', next.shared.revision));
    await engine.evict('shared');
  }
  sharedChecked = true;
}

async function sync() {
  render();
  if (!navigator.onLine) {
    setStatus('Offline. Personal edits are saved on this device.');
    return;
  }
  setStatus('Syncing notes…');
  const response = await fetch('/demo/session');
  if (response.status === 403) throw new Error('Reload the page to start a new local session.');
  if (!response.ok) throw new Error('Could not check server access.');
  await reconcile(await response.json());
  await engine.syncOnce();
  if (engine.status !== 'idle') throw new Error('Sync paused. Try again when the server is reachable.');
  setStatus('All available notes are up to date.');
}

function resetComposer() {
  editing = undefined;
  form.reset();
  byId('compose-heading').textContent = 'New note';
  byId('cancel').hidden = true;
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const title = byId('title').value.trim();
  const body = byId('body').value.trim();
  const id = editing ?? crypto.randomUUID();
  const op = editing ? 'UPDATE' : 'CREATE';
  if (!title) return byId('title').focus();
  if (!session || saving) return;
  saving = true;
  render();
  void schedule(async () => {
    try {
      await enqueue(db, {
        channel: channels.personal, entityType: 'Note', entityId: id, op, authorIdentityId: session.author,
        payload: { title, body, channel: channels.personal },
      });
      resetComposer();
    } finally {
      saving = false;
      render();
    }
    await sync();
  });
});

for (const button of document.querySelectorAll('[data-board]')) {
  button.addEventListener('click', () => { board = button.dataset.board; render(); });
}
byId('cancel').addEventListener('click', resetComposer);
byId('sync').addEventListener('click', () => void schedule(sync));
byId('access').addEventListener('click', () => void schedule(async () => {
  const response = await fetch('/demo/access', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowed: !session.shared.allowed }),
  });
  if (!response.ok) throw new Error('Could not change shared access.');
  const next = await response.json();
  accessChannel.postMessage('refresh');
  await reconcile(next);
  await sync();
}));
accessChannel.addEventListener('message', () => void schedule(sync));
window.addEventListener('online', () => void schedule(sync));
window.addEventListener('offline', () => { render(); setStatus('Offline. Personal edits are saved on this device.'); });
window.addEventListener('pageshow', event => { if (event.persisted) void schedule(sync); });
window.addEventListener('pagehide', event => {
  if (event.persisted) {
    needsRevalidation = true;
    render();
    return;
  }
  subscribe.unsubscribe();
  accessChannel.close();
  engine.stop();
});
render();
void schedule(sync);
