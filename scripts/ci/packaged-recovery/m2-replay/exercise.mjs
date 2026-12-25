import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectChromium } from '../../packaged-browser/chromium-devtools.mjs';
import { fenceTiedPage, receiptIds } from './cutoff-fence.mjs';

const upstream = new URL(process.argv[2]);
assert.equal(upstream.hostname, '127.0.0.1');
const output = process.argv[3];
const cutoff = Object.freeze({ lastMutationId: process.argv[4], lastReceivedAt: process.argv[5] });
assert.equal(cutoff.lastMutationId, receiptIds[2]);
assert.ok(cutoff.lastReceivedAt);
const pages = [];
let phase = 'interrupted';

const shell = new Map([
  ['/resume/', ['index.html', 'text/html']],
  ['/fresh/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ...['client.js', 'protocol.js', 'dexie.js'].map(file =>
    ['/' + file, ['../assets/' + file, 'text/javascript']]),
]);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const asset = shell.get(url.pathname);
    if (asset) {
      const [source, type] = asset;
      const file = await readFile(new URL(source, import.meta.url));
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(file);
      return;
    }
    if (request.method !== 'GET' || url.pathname !== '/sync/changes') {
      response.writeHead(404).end();
      return;
    }
    const headers = { Authorization: request.headers.authorization };
    assert.equal(headers.Authorization, 'Bearer local-m2-reader');
    const result = await fetch(new URL(request.url, upstream), { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(result.status, 200);
    const query = Object.fromEntries(url.searchParams);
    const upstreamPage = await result.json();
    const body = fenceTiedPage(upstreamPage, query, cutoff);
    const data = JSON.stringify(body);
    const drop = phase === 'interrupted' && pages.length === 1;
    pages.push({
      phase,
      query,
      status: result.status,
      ids: body.mutations?.map(mutation => mutation.id),
      cursor: body.cursor,
      hasMore: body.hasMore,
      upstreamHasMore: upstreamPage.hasMore,
      dropped: drop,
    });
    if (drop) {
      assert.equal(result.status, 200);
      // Flush part of the response before disconnecting. Chrome can transparently
      // retry an idempotent GET when the socket closes before any bytes arrive.
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'Cache-Control': 'no-store',
      });
      response.write(data.slice(0, 8));
      await delay(50);
      response.destroy();
      return;
    }
    response.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(data);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

const profile = await mkdtemp(join(tmpdir(), 'maayo-m2-'));
let browser;
let exited;
let diagnostics = '';
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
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
  browser.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
  const send = connectChromium(browser);
  async function command(method, params = {}, sessionId) {
    let timer;
    try {
      return await Promise.race([
        send(method, params, sessionId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Chrome timed out on ${method}. ${diagnostics}`)), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const { product } = await command('Browser.getVersion');
  async function openPage(path) {
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => command(method, params, sessionId);
    async function read(expression) {
      const { result, exceptionDetails } = await call('Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
    async function awaitInstance(oldInstance = null) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const instance = await read('window.fixture?.snapshot().then(value => value.instance)').catch(() => null);
        if (instance && instance !== oldInstance) return instance;
        await delay(100);
      }
      throw new Error(`Browser app did not initialize at ${path}`);
    }
    await call('Page.enable');
    const { errorText } = await call('Page.navigate', { url: origin + path });
    assert.equal(errorText, undefined);
    await awaitInstance();
    return { call, read, awaitInstance };
  }

  const resume = await openPage('/resume/');
  const started = await resume.read('window.fixture.snapshot()');
  assert.equal(started.cursor, null);
  assert.equal(started.account, null);
  assert.equal(started.outbox.length, 1);

  const ids = receiptIds.slice(0, 3);
  assert.ok(!(ids[1] > ids[0]), 'Fixture must disagree with JavaScript ID ordering');
  const titles = "Array.from(document.querySelectorAll('output'), element => element.textContent)";
  assert.equal(await resume.read('window.fixture.sync()'), 'error');
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map(page => [page.status, page.ids, page.hasMore, page.dropped]),
    [[200, [ids[0]], true, false], [200, [ids[1]], true, true]]);
  const partial = await resume.read('window.fixture.snapshot()');
  assert.equal(partial.account.balance, 7);
  assert.deepEqual(partial.account.applied, [ids[0]]);
  assert.deepEqual(partial.history.map(row => row.id), [ids[0]]);
  assert.deepEqual(partial.outbox, started.outbox);
  assert.deepEqual(await resume.read(titles), ['7', '1']);
  const persistedCursor = {
    lastMutationId: partial.cursor.lastMutationId,
    lastReceivedAt: partial.cursor.lastReceivedAt,
  };
  assert.deepEqual(persistedCursor, pages[0].cursor);
  console.log(`${product}: first page committed. The next successful upstream page was dropped before browser delivery.`);

  phase = 'resumed';
  await resume.call('Page.reload', { ignoreCache: true });
  await resume.awaitInstance(partial.instance);
  const { instance, ...reloadedState } = await resume.read('window.fixture.snapshot()');
  const { instance: priorInstance, ...partialState } = partial;
  assert.notEqual(instance, priorInstance);
  assert.deepEqual(reloadedState, partialState);
  assert.deepEqual(await resume.read(titles), ['7', '1']);
  assert.equal(pages.length, 2);
  const resumedStatus = await resume.read('window.fixture.sync()');
  if (resumedStatus !== 'idle') {
    await writeFile(output + '.resume-error.json', JSON.stringify({
      persistedCursor, pages, partial: partialState,
      afterRejectedPage: await resume.read('window.fixture.snapshot()'), status: resumedStatus,
    }, null, 2));
  }
  assert.equal(resumedStatus, 'idle', 'Client rejected the valid tied page after reload');
  const resumed = await resume.read('window.fixture.snapshot()');
  assert.deepEqual(pages.slice(2).map(page => [page.ids, page.hasMore]), [[[ids[1]], true], [[ids[2]], false]]);
  const resumeRequest = pages[2].query;
  assert.equal(resumeRequest.lastMutationId, persistedCursor.lastMutationId);
  assert.equal(resumeRequest.since, persistedCursor.lastReceivedAt);
  assert.deepEqual(resumed.account.applied, ids);
  assert.equal(resumed.account.balance, 21);

  phase = 'fresh';
  const fresh = await openPage('/fresh/');
  assert.equal((await fresh.read('window.fixture.snapshot()')).cursor, null);
  assert.equal(await fresh.read('window.fixture.sync()'), 'idle');
  const { instance: freshInstance, ...freshState } = await fresh.read('window.fixture.snapshot()');
  const { instance: resumedInstance, ...resumedState } = resumed;
  assert.notEqual(freshInstance, resumedInstance);
  assert.deepEqual(freshState, resumedState);
  assert.deepEqual(await resume.read(titles), ['21', '3']);
  assert.deepEqual(await fresh.read(titles), ['21', '3']);
  assert.equal(pages[4].query.since, undefined);
  assert.equal(pages[4].query.lastMutationId, undefined);
  assert.deepEqual(pages.slice(4).map(page => [page.ids, page.hasMore]), [
    [[ids[0]], true], [[ids[1]], true], [[ids[2]], false],
  ]);
  assert.equal(new Set(pages.map(page => page.cursor.lastReceivedAt)).size, 1);
  for (const terminal of [pages[3], pages[6]]) {
    assert.deepEqual(terminal.cursor, cutoff);
    assert.equal(terminal.upstreamHasMore, true);
    assert.equal(terminal.hasMore, false);
  }
  assert.deepEqual(resumedState.outbox, started.outbox);
  assert.deepEqual(new Set(resumedState.history.map(row => row.id)), new Set(ids));
  assert.deepEqual(new Set(freshState.history.map(row => row.id)), new Set(ids));
  await writeFile(output, JSON.stringify({
    browser: product, fixtureCutoff: cutoff, persistedCursor, resumed: resumedState, fresh: freshState, pages,
  }, null, 2));
  console.log('Resumed and fresh replicas agree on all three applications, the 21-unit balance, audit payloads and final cursor.');
} catch (error) {
  console.error('Replay requests before failure:', JSON.stringify(pages));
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
