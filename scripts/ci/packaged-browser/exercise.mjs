import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectChromium } from './chromium-devtools.mjs';

const [upstream, output] = process.argv.slice(2);
const packedAssets = process.env.MAAYO_BROWSER_PACKED_ASSETS;
const rollback = process.env.MAAYO_BROWSER_ROLLBACK === '1';
const abortUpgrade = process.env.MAAYO_BROWSER_ABORT_UPGRADE === '1';
assert.ok(!(rollback && abortUpgrade), 'Choose rollback or startup fallback');
const sourceEdition = rollback ? 'new' : 'old';
const targetEdition = rollback || abortUpgrade ? 'old' : 'new';
const upstreamUrl = new URL(upstream);
assert.equal(upstreamUrl.hostname, '127.0.0.1');
const pushes = [];
const pulls = [];
const shellRequests = new Map();
const flags = ['--headless', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-extensions', '--disable-dev-shm-usage',
  '--disable-gpu', '--remote-debugging-pipe'];
if (process.env.MAAYO_CHROME_NO_SANDBOX === '1') flags.push('--no-sandbox');

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    if (pathname.startsWith('/sync/')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const result = await fetch(new URL(request.url, upstreamUrl), {
        method: request.method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body,
        signal: AbortSignal.timeout(5000),
      });
      const data = await result.text();
      if (pathname === '/sync/mutations') {
        pushes.push({ request: JSON.parse(body), status: result.status, reply: JSON.parse(data) });
      }
      if (pathname === '/sync/changes') pulls.push(result.status);
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type') });
      response.end(data);
      return;
    }

    const edition = pathname.match(/^\/(old|new)\/(bootstrap\.mjs|app\.mjs|client\.js|protocol\.js|dexie\.js)?$/);
    if (!edition && pathname !== '/sw.mjs') {
      response.writeHead(404).end();
      return;
    }
    const script = edition?.[2];
    const file = edition
      ? (script?.endsWith('.mjs') ? script : script ? `assets/${edition[1]}/${script}` : 'shell.html')
      : 'sw.mjs';
    const asset = packedAssets && edition?.[1] === 'new' && script?.endsWith('.js')
      ? join(packedAssets, script)
      : new URL(file, import.meta.url);
    const content = await readFile(asset);
    shellRequests.set(pathname, (shellRequests.get(pathname) ?? 0) + 1);
    response.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript' });
    response.end(content);
  } catch (error) {
    console.error(error);
    response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
  }
});
const profile = await mkdtemp(join(tmpdir(), 'maayo-m1-'));
let browser;
let exited;
let browserErrors = '';
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = spawn(process.env.MAAYO_CHROME_PATH ?? 'google-chrome',
    [...flags, `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  exited = new Promise(resolve => {
    browser.once('exit', resolve);
    browser.once('error', error => { browserErrors = error.message; resolve(); });
  });
  browser.stderr.setEncoding('utf8').on('data', chunk => { browserErrors = (browserErrors + chunk).slice(-2500); });
  const send = connectChromium(browser);
  async function command(method, params, sessionId) {
    let timer;
    try {
      return await Promise.race([
        send(method, params, sessionId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Chromium timeout on ${method}. ${browserErrors}`)), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const { product } = await command('Browser.getVersion', {});
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params = {}) => command(method, params, sessionId);
  const evaluate = async expression => {
    const value = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (value.exceptionDetails) {
      throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
    }
    return value.result.value;
  };
  async function waitFor(expression, label) {
    const deadline = Date.now() + 8000;
    let error;
    do {
      try {
        if (await evaluate(expression)) return;
      } catch (failure) {
        error = failure;
      }
      await delay(80);
    } while (Date.now() < deadline);
    throw new Error(`${label}. ${error?.message ?? await evaluate('window.fixtureError ?? document.body?.innerText')}`);
  }

  const network = offline => call('Network.emulateNetworkConditions',
    { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const navigate = async path => {
    const { errorText } = await call('Page.navigate', { url: origin + path });
    assert.equal(errorText, undefined);
  };
  const visibleNotes = () =>
    evaluate("Array.from(document.querySelectorAll('#notes li'), item => item.textContent).sort()");
  const expectUi = async () => assert.deepEqual(await visibleNotes(), ['Offline-alpha', 'Offline-beta']);

  await call('Page.enable');
  await call('Network.enable');
  await navigate('/old/');
  await waitFor("location.pathname === '/old/' && window.fixture", 'Published browser client did not load');
  await evaluate("navigator.serviceWorker.register('/sw.mjs', { type: 'module' })");
  await waitFor('Boolean(navigator.serviceWorker.controller)', 'Offline app shell did not become available');
  for (const path of ['/', '/bootstrap.mjs', '/app.mjs', '/client.js', '/protocol.js', '/dexie.js']) {
    assert.equal(shellRequests.get('/new' + path), 1);
  }
  const staged = [...shellRequests];
  await network(true);
  await waitFor('!navigator.onLine', 'Browser did not go offline');
  if (rollback) {
    await navigate('/new/');
    await waitFor("location.pathname === '/new/' && window.fixture && !navigator.onLine",
      'Packed candidate did not open offline before the rollback test');
  }

  async function queue(title, count) {
    await evaluate(`(() => {
      const form = document.querySelector('form');
      form.elements.title.value = ${JSON.stringify(title)};
      form.requestSubmit();
    })()`);
    await waitFor(`document.querySelector('#pending').textContent === '${count}'`, 'Offline queue did not update');
  }

  await queue('Offline-alpha', 1);
  await queue('Offline-beta', 2);
  await expectUi();
  const before = await evaluate('window.fixture.state()');
  assert.equal(before.edition, sourceEdition);
  assert.equal(before.pending.length, 2);
  assert.equal(before.rows.length, 2);
  assert.equal(new Set(before.pending.map(row => row.id)).size, 2);
  console.log(`${product}: queued two unique edits offline in the ${rollback ? 'packed candidate' : 'published client'}`);

  let fallback;
  if (abortUpgrade) {
    await navigate('/new/?fixture-refuse-upgrade=1');
    await waitFor("location.pathname === '/old/' && location.search === '?upgrade=paused' && window.fixture && !navigator.onLine",
      'Cached previous edition did not restore the outbox UI after candidate startup failed');
    const restored = await evaluate('window.fixture.state()');
    const message = await evaluate("document.querySelector('#upgrade-status').textContent");
    assert.equal(message, 'Upgrade paused. Your queued edits are still available.');
    assert.deepEqual(restored, before);
    assert.deepEqual([...shellRequests], staged);
    assert.equal(pushes.length, 0);
    assert.equal(pulls.length, 0);
    await expectUi();
    fallback = {
      message, before, restored, visible: await visibleNotes(),
      beforeReconnect: { pushes: pushes.length, pulls: pulls.length },
    };
    console.log('After a failed candidate boot, Chrome returned to the cached previous shell and showed both queued edits offline.');
  }

  if (!abortUpgrade) {
    await navigate(`/${targetEdition}/`);
    await waitFor(`location.pathname === '/${targetEdition}/' && window.fixture && !navigator.onLine`,
      'Target edition did not load offline');
  }
  const switched = await evaluate('window.fixture.state()');
  assert.equal(switched.edition, targetEdition);
  assert.equal(switched.online, false);
  assert.deepEqual(switched.pending, before.pending);
  assert.deepEqual(switched.rows, before.rows);
  assert.deepEqual([...shellRequests], staged);
  assert.equal(pushes.length, 0);
  assert.equal(pulls.length, 0);
  await expectUi();
  console.log(`${targetEdition === 'old' ? 'Published client' : 'Candidate'} showed both pending edits from the same IndexedDB while still offline`);

  await network(false);
  if (targetEdition === 'old') {
    await waitFor('navigator.onLine', 'Published client did not reconnect');
    assert.equal(await evaluate('window.fixture.sync()'), 'idle');
  }
  await waitFor("navigator.onLine && document.querySelector('#connection').textContent === 'Online' && document.querySelector('#pending').textContent === '0'",
    'Reconnect did not drain the outbox');
  await expectUi();
  const synced = await evaluate('window.fixture.state()');
  assert.equal(synced.pending.length, 0);
  assert.deepEqual(synced.rows, before.rows);
  assert.equal(await evaluate('window.fixtureError'), undefined);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].status, 200);
  assert.deepEqual(pushes[0].reply.rejected, []);
  assert.deepEqual(pushes[0].request.mutations.map(row => row.id).sort(), before.pending.map(row => row.id).sort());
  assert.equal(pushes[0].reply.accepted.length, 2);
  assert.ok(pulls.length > 0);
  assert.ok(pulls.every(status => status === 200));

  const mutations = {};
  for (const { id, receivedAt } of pushes[0].reply.accepted) {
    const row = before.pending.find(entry => entry.id === id);
    const entry = synced.history.find(history => history.id === id);
    assert.ok(row);
    assert.ok(entry);
    assert.equal(entry.receivedAt, receivedAt);
    assert.equal(entry.payload, row.payload);
    mutations[id] = { payload: row.payload, receipt: receivedAt };
  }
  assert.equal(Object.keys(mutations).length, 2);
  assert.equal(await evaluate('window.fixture.sync()'), 'idle');
  assert.equal(pushes.length, 1);
  const afterSecondSync = await evaluate('window.fixture.state()');
  assert.equal(afterSecondSync.pending.length, 0);
  if (fallback) {
    assert.equal(afterSecondSync.edition, 'old');
    fallback.afterSecondSync = { edition: afterSecondSync.edition, pending: afterSecondSync.pending.length };
  }
  await expectUi();
  await writeFile(output, JSON.stringify({ browser: product, sourceEdition, targetEdition, pushes: pushes.length, pulls: pulls.length, mutations, fallback }, null, 2));
  console.log('Both entries materialized with their server receipts. A second sync sent no mutations.');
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
