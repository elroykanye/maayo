import { createHash, randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { maayoRouter } from '@maayo/express';
import { canonicalJson } from '@maayo/protocol';
import { createNotesStore } from './store.mjs';

const personal = 'notes:personal';
const shared = 'notes:shared';
const author = 'demo:writer';
const schemaVersion = 'offline-notes-v1';
const cookieName = 'maayo_notes_session';
const projectionKey = channel => `${author}/${channel}`;
const appFile = path => fileURLToPath(new URL(path, import.meta.url));

const demoNotes = [
  seed('demo-personal-seed', personal, 'Welcome to Field Notes', 'Save a personal note while disconnected, then reconnect to sync it.'),
  seed('demo-shared-seed', shared, 'Field team handover', 'This shared note is available while the server grants read access.'),
];

function seed(id, channel, title, body) {
  return {
    id, channel, entityType: 'Note', entityId: id, op: 'CREATE', authorIdentityId: 'demo:seed',
    deviceId: 'demo-server', clientTs: '2026-01-01T00:00:00.000Z', parentIds: [],
    payload: JSON.stringify({ title, body, channel }),
  };
}

function isDemoMutation(mutation) {
  if (!mutation || typeof mutation !== 'object' || mutation.entityType !== 'Note'
    || !['CREATE', 'UPDATE'].includes(mutation.op) || ![personal, shared].includes(mutation.channel)
    || !['id', 'entityId', 'authorIdentityId', 'deviceId', 'clientTs', 'payload'].every(key =>
      typeof mutation[key] === 'string' && mutation[key].length > 0)
    || !Array.isArray(mutation.parentIds) || mutation.parentIds.some(id => typeof id !== 'string')) return false;
  const date = new Date(mutation.clientTs);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== mutation.clientTs) return false;
  try {
    const payload = JSON.parse(mutation.payload);
    return payload?.channel === mutation.channel && Object.keys(payload).length === 3 && typeof payload.title === 'string'
      && payload.title.trim().length > 0 && payload.title.length <= 120
      && typeof payload.body === 'string' && payload.body.length <= 2000;
  } catch {
    return false;
  }
}

export async function createNotesApp({ databasePath = ':memory:' } = {}) {
  const store = createNotesStore(databasePath);
  try {
    await store.insertOrRead(demoNotes);
  } catch (error) {
    store.close();
    throw error;
  }

  const app = express();
  const token = randomBytes(24).toString('hex');
  const hasSession = request => (request.headers.cookie ?? '').split(';')
    .some(cookie => cookie.trim() === `${cookieName}=${token}`);
  const view = () => ({
    author, schemaVersion, tenantId: 'offline-notes',
    personal: { allowed: true, revision: 'personal:1' },
    shared: store.sharedAccess(),
  });

  const canPull = (request, channel) =>
    hasSession(request) && (channel === personal || (channel === shared && store.sharedAccess().allowed));

  app.disable('x-powered-by');
  app.use((request, response, next) => {
    if (request.headers.host !== `127.0.0.1:${request.socket.localPort}`) return response.sendStatus(403);
    response.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '48kb' }));

  app.get('/', (_request, response) => {
    response.cookie(cookieName, token, { httpOnly: true, sameSite: 'strict' });
    response.sendFile(appFile('public/index.html'));
  });
  const assets = new Map([
    ['/app.js', appFile('public/app.mjs')],
    ['/style.css', appFile('public/style.css')],
    ['/vendor/maayo-client.js', fileURLToPath(import.meta.resolve('@maayo/client'))],
    ['/vendor/maayo-protocol.js', fileURLToPath(import.meta.resolve('@maayo/protocol'))],
    ['/vendor/dexie.js', appFile('node_modules/dexie/dist/dexie.mjs')],
  ]);
  for (const [url, path] of assets) {
    app.get(url, (_request, response) => response.type(url.endsWith('.css') ? 'text/css' : 'text/javascript').sendFile(path));
  }

  app.get('/demo/session', (request, response) => {
    if (!hasSession(request)) return response.sendStatus(403);
    response.json(view());
  });
  app.post('/demo/access', (request, response) => {
    const origin = `http://127.0.0.1:${request.socket.localPort}`;
    if (!hasSession(request) || request.get('Origin') !== origin) return response.sendStatus(403);
    if (typeof request.body?.allowed !== 'boolean') return response.sendStatus(400);
    store.setSharedAccess(request.body.allowed);
    response.json(view());
  });

  app.post('/sync/mutations', (request, response, next) => {
    const mutations = request.body?.mutations;
    if (!Array.isArray(mutations) || mutations.length > 10 || !mutations.every(isDemoMutation)) {
      return response.status(400).json({ error: 'Expected a batch of at most ten note writes.' });
    }
    next();
  });
  app.use('/sync', maayoRouter({
    store,
    authorizer: {
      canPull,
      canPush: (request, channel) => hasSession(request) && channel === personal,
      resolveAuthorIdentityId: request => hasSession(request) ? author : null,
    },
    checkpointProjectionKey: (_request, channel) => projectionKey(channel),
    checkpointProvider: {
      async getCheckpoint({ request, channel, projectionKey: key }) {
        if (!canPull(request, channel)) return null;
        const checkpoint = {
          protocolVersion: 2,
          schemaVersion,
          channel,
          projectionKey: key,
          projectionRevision: channel === personal ? 'personal:1' : store.sharedAccess().revision,
          ...store.checkpoint(channel),
        };
        return {
          ...checkpoint,
          integrity: {
            algorithm: 'sha-256', scope: 'rows-and-merge-metadata',
            checksum: createHash('sha256').update(canonicalJson(checkpoint, 2)).digest('hex'),
          },
        };
      },
    },
  }));
  return { app, close: () => store.close() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const path = resolve(process.env.MAAYO_NOTES_DB ?? appFile('.data/notes.sqlite'));
  const port = Number(process.env.MAAYO_NOTES_PORT ?? 4173);
  await mkdir(dirname(path), { recursive: true });
  const { app, close } = await createNotesApp({ databasePath: path });
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(`Field Notes is available at http://127.0.0.1:${server.address().port}`);
  });
  server.once('error', error => {
    close();
    console.error(error.message);
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(close));
  }
}
