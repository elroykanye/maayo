import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectChromium } from '../../packaged-browser/chromium-devtools.mjs';

const upstream = new URL(process.argv[2]);
assert.equal(upstream.hostname, '127.0.0.1');
const output = process.argv[3];
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ...['client.js', 'protocol.js', 'dexie.js'].map(file =>
    ['/' + file, ['../assets/' + file, 'text/javascript']]),
]);
let phase = 'initial';
const wire = [];
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const asset = assets.get(url.pathname);
    if (asset) {
      const [file, type] = asset;
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
        .end(await readFile(new URL(file, import.meta.url)));
      return;
    }
    if (request.method !== 'GET' || !['/sync/changes', '/sync/checkpoint'].includes(url.pathname)) {
      response.writeHead(404).end();
      return;
    }
    const authorization = request.headers.authorization;
    assert.equal(authorization, 'Bearer local-m2-note-reader');
    const result = await fetch(new URL(request.url, upstream), {
      headers: { Authorization: authorization, 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(4000),
    });
    const data = await result.json();
    const unavailable = phase === 'blocked' && url.pathname === '/sync/checkpoint';
    const status = unavailable ? 503 : result.status;
    wire.push({
      phase, route: url.pathname, query: Object.fromEntries(url.searchParams),
      upstreamStatus: result.status, status, content: data,
    });
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(unavailable ? { message: 'Fixture checkpoint temporarily unavailable' } : data));
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

const profile = await mkdtemp(join(tmpdir(), 'maayo-cursor-floor-'));
let browser;
let exited;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sandboxArgs = process.env.MAAYO_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
  const loopbackArgs = ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:1'];
  browser = spawn(process.env.MAAYO_CHROME_PATH ?? 'google-chrome',
    [...sandboxArgs, ...loopbackArgs, '--headless', '--no-first-run', '--disable-background-networking', '--disable-extensions',
      '--disable-dev-shm-usage', '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  exited = new Promise(resolve => {
    browser.once('exit', resolve);
    browser.once('error', resolve);
  });
  browser.stderr.resume();
  const send = connectChromium(browser);
  async function command(method, params = {}, sessionId) {
    let timer;
    try {
      return await Promise.race([
        send(method, params, sessionId),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(method + ' timed out')), 8000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const { product } = await command('Browser.getVersion');
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => command(method, params, sessionId);
  async function read(expression) {
    const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  async function waitFor(expression) {
    for (let attempt = 0; attempt < 70; attempt++) {
      if (await read(expression).catch(() => false)) return;
      await delay(80);
    }
    throw new Error(`Timed out waiting for ${expression}. ${await read('document.body?.innerText')}`);
  }
  const snapshot = () => read('window.fixture.snapshot()');
  async function clickSync(expected) {
    await read("document.querySelector('#sync').click()");
    await waitFor(`document.querySelector('#status').textContent === ${JSON.stringify(expected)}`);
  }

  await call('Page.enable');
  const navigation = await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  assert.equal(navigation.errorText, undefined);
  await waitFor('Boolean(window.fixture)');
  await clickSync('Notes are up to date.');
  const initial = await snapshot();
  assert.deepEqual(initial.titles, ['First note']);
  assert.equal(initial.cursor.lastMutationId, 'note-01');

  const advanced = await fetch(new URL('/fixture/advance-floor', upstream), { method: 'POST' });
  assert.equal(advanced.status, 200);
  const floor = await advanced.json();
  assert.equal(floor.lastMutationId, 'note-02');

  phase = 'blocked';
  await clickSync('Recovery paused. Saved notes are still available.');
  const blocked = await snapshot();
  assert.deepEqual(blocked.rows, initial.rows);
  assert.deepEqual(blocked.cursor, initial.cursor);
  assert.deepEqual(blocked.titles, initial.titles);
  assert.equal(await read("document.querySelector('#sync').textContent"), 'Retry sync');
  assert.deepEqual(wire.filter(event => event.phase === 'blocked').map(event => [event.route, event.status]), [
    ['/sync/changes', 409], ['/sync/checkpoint', 503],
  ]);
  assert.equal(wire.find(event => event.phase === 'blocked').content.code, 'CHECKPOINT_REQUIRED');

  phase = 'recovered';
  await clickSync('Notes are up to date.');
  const final = await snapshot();
  assert.deepEqual(final.titles, ['First note', 'Recovered note', 'Tail note']);
  assert.equal(final.cursor.lastMutationId, 'note-03');
  assert.equal(final.cursor.lastReceivedAt, floor.lastReceivedAt);
  const recovery = wire.filter(event => event.phase === 'recovered');
  assert.deepEqual(recovery.map(event => [event.route, event.status]), [
    ['/sync/changes', 409], ['/sync/checkpoint', 200], ['/sync/changes', 200],
  ]);
  assert.deepEqual(recovery[0].content.retainedLogFloor, floor);
  assert.deepEqual(recovery[1].content.throughCursor, floor);
  assert.equal(recovery[2].query.since, floor.lastReceivedAt);
  assert.equal(recovery[2].query.lastMutationId, floor.lastMutationId);
  assert.deepEqual(recovery[2].content.mutations.map(row => row.id), ['note-03']);
  await writeFile(output, JSON.stringify({ browser: product, initial, floor, blocked, final, wire }, null, 2));
  console.log(product + ': real cursor-floor 409, visible recovery pause, and checkpoint plus timestamp-tied tail after retry.');
} catch (error) {
  console.error('Replay requests before failure:', JSON.stringify(wire));
  throw error;
} finally {
  browser?.kill();
  if (exited) {
    await Promise.race([exited, delay(3000, undefined, { ref: false })]);
    if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGKILL');
  }
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
