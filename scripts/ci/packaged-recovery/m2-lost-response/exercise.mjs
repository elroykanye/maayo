import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectChromium } from '../../packaged-browser/chromium-devtools.mjs';
import { observeChromeStartup } from './chrome-startup.mjs';

const upstream = new URL(process.argv[2]);
assert.equal(upstream.hostname, '127.0.0.1');
const output = process.argv[3];
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ...['client.js', 'protocol.js', 'dexie.js'].map(file =>
    ['/' + file, ['../assets/' + file, 'text/javascript']]),
]);
const pushes = [];
const pulls = [];
let committedBeforeLoss;
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const asset = assets.get(url.pathname);
    if (asset) {
      const [file, type] = asset;
      const contents = await readFile(new URL(file, import.meta.url));
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(contents);
      return;
    }
    const isPush = request.method === 'POST' && url.pathname === '/sync/mutations';
    const isPull = request.method === 'GET' && url.pathname === '/sync/changes';
    if (!isPush && !isPull) {
      response.writeHead(404).end();
      return;
    }
    const headers = { Authorization: request.headers.authorization };
    assert.equal(headers.Authorization, 'Bearer local-m2-credit-user');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = isPush ? Buffer.concat(chunks).toString() : undefined;
    if (isPush) headers['Content-Type'] = 'application/json';
    const outcome = await fetch(new URL(request.url, upstream), {
      method: request.method, headers, body, signal: AbortSignal.timeout(4000),
    });
    const text = await outcome.text();
    const reply = JSON.parse(text);
    if (isPush) pushes.push({ body, reply, status: outcome.status });
    if (isPull) pulls.push({ reply, status: outcome.status });

    if (isPush && pushes.length === 1) {
      const independent = await fetch(new URL('/fixture/committed-credit', upstream), {
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(independent.status, 200);
      committedBeforeLoss = await independent.json();
      assert.equal(committedBeforeLoss.applications, 1);
      assert.equal(committedBeforeLoss.balance, 7);
      assert.equal(committedBeforeLoss.mutations, 1);
      assert.deepEqual(reply.accepted, [{ id: committedBeforeLoss.id, receivedAt: committedBeforeLoss.receipt }]);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      response.write(text.slice(0, 8));
      await delay(50);
      response.destroy();
      return;
    }
    response.writeHead(outcome.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(text);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

const profile = await mkdtemp(join(tmpdir(), 'maayo-lost-credit-'));
let browser;
let startup;
let handshakeFailure;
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
  startup = observeChromeStartup(browser);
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

  let product;
  try {
    ({ product } = await startup.handshake(send));
  } catch (error) {
    handshakeFailure = { message: error.message, beforeCleanup: startup.snapshot() };
    throw error;
  }
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => command(method, params, sessionId);
  async function read(expression) {
    const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  async function waitFor(expression) {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await read(expression).catch(() => false)) return;
      await delay(80);
    }
    throw new Error(`Timed out waiting for ${expression}. ${await read('window.fixtureError ?? document.body.innerText')}`);
  }
  const state = () => read('window.fixture.state()');

  await call('Page.enable');
  const navigation = await call('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  assert.equal(navigation.errorText, undefined);
  await waitFor("document.querySelector('#pending')?.textContent === '0'");
  await read("document.querySelector('#queue').click()");
  await waitFor("document.querySelector('#pending').textContent === '1'");
  const queued = await state();
  assert.equal(queued.outbox.length, 1);
  const [{ id, payload }] = queued.outbox;

  assert.equal(await read('window.fixture.sync()'), 'error');
  assert.equal(pushes.length, 1);
  assert.equal(pulls.length, 0);
  const afterLoss = await state();
  assert.deepEqual(afterLoss.outbox, queued.outbox);
  assert.equal(afterLoss.history.length, 0);
  assert.equal(committedBeforeLoss.id, id);
  assert.equal(committedBeforeLoss.payload, payload);
  console.log(product + ': credit was committed before truncating the push reply. Chrome kept the original queued mutation.');

  await call('Page.reload', { ignoreCache: true });
  await waitFor(`window.fixture?.state().then(row => row.instance !== ${JSON.stringify(queued.instance)})`);
  const reloaded = await state();
  assert.notEqual(reloaded.instance, queued.instance);
  assert.deepEqual(reloaded.outbox, queued.outbox);
  assert.equal(await read('window.fixture.sync()'), 'idle');
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].body, pushes[0].body);
  assert.deepEqual(pushes[1].reply, pushes[0].reply);
  assert.ok(pushes.every(push => push.status === 200));
  assert.deepEqual(pushes[1].reply.rejected, []);
  const final = await state();
  assert.equal(final.outbox.length, 0);
  assert.deepEqual(final.history.map(row => [row.id, row.payload, row.receivedAt, row.source]), [
    [id, payload, committedBeforeLoss.receipt, 'local'],
  ]);
  assert.equal(final.cursor.lastMutationId, id);
  assert.equal(final.cursor.lastReceivedAt, committedBeforeLoss.receipt);
  assert.equal(await read("document.querySelector('#pending').textContent"), '0');
  assert.equal(await read('window.fixture.sync()'), 'idle');
  assert.equal(pushes.length, 2);
  assert.equal(pulls.length, 2);
  assert.ok(pulls.every(pull => pull.status === 200));
  await writeFile(output, JSON.stringify({ browser: product, id, receipt: committedBeforeLoss.receipt,
    queued, afterLoss, reloaded, final, pushRequests: pushes, pulls, committedBeforeLoss }, null, 2));
  console.log('The reloaded client retried the identical mutation, recorded the original receipt and cleared the outbox.');
} finally {
  browser?.kill();
  if (startup) {
    await Promise.race([startup.closed, delay(3000, undefined, { ref: false })]);
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGKILL');
      await Promise.race([startup.closed, delay(1000, undefined, { ref: false })]);
    }
  }
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  if (handshakeFailure) {
    const evidence = `${output}.chrome-startup.json`;
    await writeFile(evidence, JSON.stringify({ ...handshakeFailure, afterCleanup: startup.snapshot() }, null, 2));
    console.error(`Chrome startup receipt: ${evidence}`);
  }
}
