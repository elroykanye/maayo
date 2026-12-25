import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectChromium } from '../../../scripts/chromium-devtools.mjs';
import { createNotesApp } from '../server.mjs';

const { app, close } = await createNotesApp();
const profile = await mkdtemp(join(tmpdir(), 'maayo-field-notes-'));
const server = app.listen(0, '127.0.0.1');
let browser;
let exited;
let browserErrors = '';
try {
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const args = ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--disable-breakpad', '--disable-dev-shm-usage', '--disable-gpu',
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--window-size=1365,900'];
  if (process.env.MAAYO_CHROME_NO_SANDBOX === '1') args.push('--no-sandbox');
  browser = spawn(process.env.MAAYO_CHROME_PATH ?? 'google-chrome', [...args, 'about:blank'], {
    env: { ...process.env, TMPDIR: profile, TMP: profile, TEMP: profile },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });
  exited = new Promise(resolve => {
    browser.once('exit', resolve);
    browser.once('error', error => { browserErrors = error.message; resolve(); });
  });
  browser.stderr.setEncoding('utf8').on('data', text => { browserErrors = (browserErrors + text).slice(-2500); });
  const send = connectChromium(browser);

  async function command(method, params, sessionId, timeoutMs = 10_000) {
    let timer;
    try {
      return await Promise.race([
        send(method, params, sessionId),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Chromium timed out on ${method}. ${browserErrors}`)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function createPage(initialTargetId) {
    const targetId = initialTargetId ?? (await command('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => command(method, params, sessionId);
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      }
      return response.result.value;
    };
    async function waitFor(expression, message) {
      const until = Date.now() + 10_000;
      let lastError;
      do {
        try {
          if (await evaluate(expression)) return;
        } catch (error) {
          lastError = error;
        }
        await delay(75);
      } while (Date.now() < until);
      throw new Error(`${message}. ${lastError?.message ?? await evaluate('document.body?.innerText') ?? browserErrors}`);
    }
    await call('Page.enable');
    await call('Network.enable');
    await call('Page.navigate', { url: origin });
    return { call, evaluate, waitFor };
  }

  const { product } = await command('Browser.getVersion', {}, undefined, 45_000);
  const { targetInfos } = await command('Target.getTargets');
  const initial = targetInfos.find(target => target.type === 'page' && target.url === 'about:blank');
  const page = await createPage(initial?.targetId);
  await page.waitFor("document.querySelector('#notes').innerText.includes('Welcome to Field Notes')", 'Personal checkpoint did not load');
  await page.evaluate("document.querySelector('[data-board=shared]').click()");
  await page.waitFor("document.querySelector('#notes').innerText.includes('Field team handover')", 'Shared checkpoint did not load');
  await page.evaluate("document.querySelector('[data-board=personal]').click()");

  const toggleNetwork = offline => page.call('Network.emulateNetworkConditions',
    { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await toggleNetwork(true);
  await page.waitFor('!navigator.onLine', 'Chromium did not go offline');
  await page.evaluate(`
    document.querySelector('#title').value = 'Trail report';
    document.querySelector('#body').value = 'Draft from the field';
    document.querySelector('#compose').requestSubmit();
  `);
  await page.waitFor("document.querySelector('#queued').textContent === '1' && document.querySelector('#notes').innerText.includes('Trail report')",
    'Offline create was not queued');
  // The outbox live query can render the new note before the composer finishes saving.
  await page.waitFor("!document.querySelector('#save').disabled", 'Composer did not finish the offline create');
  await page.evaluate(`
    document.querySelector('button[aria-label="Edit Trail report"]').click();
    if (document.querySelector('#compose-heading').textContent !== 'Edit note') {
      throw new Error('Composer did not enter edit mode');
    }
    document.querySelector('#body').value = 'Updated while offline';
    document.querySelector('#compose').requestSubmit();
  `);
  await page.waitFor("document.querySelector('#queued').textContent === '2' && document.querySelector('#notes').innerText.includes('Updated while offline')",
    'Offline update was not queued');

  const sessionPage = await fetch(origin);
  const cookie = sessionPage.headers.get('set-cookie').split(';', 1)[0];
  await sessionPage.arrayBuffer();
  const fetchBoard = board => fetch(`${origin}/sync/changes?channel=${encodeURIComponent('notes:' + board)}`, { headers: { cookie } });
  const before = await (await fetchBoard('personal')).json();
  assert.equal(before.mutations.length, 1, 'Server received a write while Chromium was offline');

  await toggleNetwork(false);
  await page.waitFor("navigator.onLine && document.querySelector('#queued').textContent === '0' && document.querySelector('#notes').innerText.includes('Updated while offline')",
    'Reconnect did not materialize the acknowledged edit');
  const after = await (await fetchBoard('personal')).json();
  assert.deepEqual(after.mutations.slice(1).map(mutation => [mutation.op, JSON.parse(mutation.payload).body]),
    [['CREATE', 'Draft from the field'], ['UPDATE', 'Updated while offline']]);

  const second = await createPage();
  await second.waitFor("document.querySelector('#notes').innerText.includes('Updated while offline')", 'Second tab did not see the persisted edit');
  await second.evaluate("document.querySelector('[data-board=shared]').click()");
  await second.waitFor("document.querySelector('#notes').innerText.includes('Field team handover')", 'Second tab did not load shared notes');

  await page.evaluate("document.querySelector('#access').click()");
  await page.waitFor("document.querySelector('#access').textContent === 'Restore access'", 'Shared access did not change');
  await second.waitFor("document.querySelector('#empty').textContent === 'Shared access is locked.' && document.querySelector('#notes').childElementCount === 0",
    'Second tab still displays shared notes after revocation');
  await second.waitFor(`(async () => {
    const { openDatabase } = await import('/vendor/maayo-client.js');
    const db = openDatabase('maayo-field-notes', { Note: 'id, channel' });
    return await db.table('Note').where('channel').equals('notes:shared').count() === 0
      && await db.table('Note').where('channel').equals('notes:personal').count() === 2;
  })()`, 'Shared rows remained in IndexedDB or personal notes were removed');
  const denied = await fetchBoard('shared');
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();

  await page.evaluate("document.querySelector('#access').click()");
  await second.waitFor("document.querySelector('#notes').innerText.includes('Field team handover')", 'Re-grant did not rebuild shared notes');
  await second.evaluate("document.querySelector('[data-board=personal]').click()");
  await second.waitFor("document.querySelector('#notes').innerText.includes('Updated while offline')", 'Re-grant changed the personal board');

  if (process.env.MAAYO_NOTES_SCREENSHOT) {
    const { data } = await second.call('Page.captureScreenshot', { format: 'png' });
    await writeFile(process.env.MAAYO_NOTES_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  await second.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await second.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Mobile layout overflows');
  console.log(`${product} confirmed offline create and edit, reconnect, shared eviction in two tabs, and re-grant.`);
} finally {
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    browser.kill();
    const force = setTimeout(() => browser.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(force);
  }
  const stopped = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await stopped;
  close();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
