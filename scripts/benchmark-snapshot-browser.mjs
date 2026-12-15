import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, availableParallelism, cpus, platform, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { buildSnapshotPack } from '../packages/protocol/dist/index.js';
import { controlStorageQuota } from './snapshot-browser-quota.mjs';

function setting(name, fallback, minimum = 1) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

const rows = setting('MAAYO_BROWSER_ROWS', 3000);
const coldConcurrency = setting('MAAYO_BROWSER_COLD_CONCURRENCY', 1);
if (coldConcurrency > 32) throw new Error('MAAYO_BROWSER_COLD_CONCURRENCY must be at most 32');
const chunkRows = setting('MAAYO_BROWSER_CHUNK_ROWS', 250);
const chunkEncoding = process.env.MAAYO_BROWSER_CHUNK_ENCODING ?? 'identity';
const brotliQuality = 5;
const encoders = new Map([
  ['identity', body => body],
  ['gzip', body => gzipSync(body)],
  ['br', body => brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } })],
]);
const encode = encoders.get(chunkEncoding);
if (!encode) throw new Error('MAAYO_BROWSER_CHUNK_ENCODING must be identity, gzip, or br');
const quotaBytes = setting('MAAYO_BROWSER_QUOTA_BYTES', 0, 0);
const quotaNotes = quotaBytes ? 'Snapshot storage pressure. '.repeat(32) : null;
const samples = quotaBytes ? 1 : setting('MAAYO_BROWSER_SAMPLES', 7);
const stopping = new AbortController();
const pace = (ms) => delay(ms, undefined, { signal: stopping.signal });
const latencyMs = setting('MAAYO_BROWSER_LATENCY_MS', 45, 0);
const kibPerSecond = setting('MAAYO_BROWSER_KIB_PER_SECOND', 256);
const timeoutMs = setting('MAAYO_BROWSER_TIMEOUT_MS', 120_000);
const stalledChunkTimeoutMs = setting('MAAYO_BROWSER_STALLED_CHUNK_TIMEOUT_MS', 0, 0);
const chrome = process.env.MAAYO_CHROME_PATH ?? 'google-chrome';
const sandbox = process.env.MAAYO_CHROME_NO_SANDBOX !== '1';
if (rows <= chunkRows) throw new Error('MAAYO_BROWSER_ROWS must exceed MAAYO_BROWSER_CHUNK_ROWS');

const channel = 'org:benchmark';
const cursor = { lastMutationId: 'snapshot-head', lastReceivedAt: '2026-09-01T00:00:00Z' };
const tailCursor = { lastMutationId: 'tail-head', lastReceivedAt: '2026-09-01T00:00:01Z' };
const identity = {
  tenantId: 'benchmark', channel, projectionKey: 'reader', projectionRevision: 'grants:1',
  schemaVersion: '1', throughCursor: cursor,
};
const entities = Array.from({ length: rows }, (_, index) => ({
  entityType: 'Student',
  entityId: `student-${index}`,
  payload: {
    name: `Student ${index}`, grade: index % 100,
    ...(quotaNotes ? { notes: `Row ${index}: ${quotaNotes}` } : {}),
  },
}));
const tail = {
  id: tailCursor.lastMutationId, channel, entityType: 'Student', entityId: 'student-tail',
  op: 'CREATE', payload: '{"name":"Catch-up student"}', authorIdentityId: 'benchmark',
  deviceId: 'server', clientTs: tailCursor.lastReceivedAt, parentIds: [],
};
const pack = await buildSnapshotPack(identity, { rows: entities, mergeMetadata: [] }, {
  maxRowsPerChunk: chunkRows,
  ttlMs: timeoutMs + 60_000,
  sign: () => 'benchmark-delivery',
});
const manifestBody = Buffer.from(JSON.stringify(pack.manifest));
let identityBytes = 0;
let encodingMs = 0;
const chunks = pack.chunks.map(chunk => {
  const original = Buffer.from(JSON.stringify(chunk));
  identityBytes += original.byteLength;
  const started = performance.now();
  const body = encode(original);
  encodingMs += performance.now() - started;
  return body;
});
const wireBytes = chunks.reduce((total, body) => total + body.byteLength, 0);
const indexByDigest = new Map(pack.chunks.map(({ digest }, index) => [digest, index]));
const plans = quotaBytes ? [{ id: 'quota', mode: 'quota' }] : Array.from({ length: samples }, (_, index) => [
  { id: `cold-${index}`, mode: 'cold' },
  { id: `resume-${index}`, mode: 'resume' },
]).flat();
const states = new Map(plans.map(item => [item.id, {
  ...item, requests: chunks.map(() => 0), chunkBodyBytes: 0, manifestBodyBytes: 0, warmBodyBytes: 0,
  pushes: [], cursors: [], inFlightChunks: 0, peakInFlightChunks: 0,
}]));
const staticFiles = new Map(await Promise.all([
  ['/exercise.js', './snapshot-browser-exercise.mjs'],
  ['/client.js', '../packages/client/dist/index.js'],
  ['/protocol.js', '../packages/protocol/dist/index.js'],
  ['/dexie.js', '../packages/client/node_modules/dexie/dist/dexie.mjs'],
].map(async ([path, file]) => [path, await readFile(new URL(file, import.meta.url))])));
const html = `<!doctype html>
  <title>Maayo snapshot browser benchmark</title>
  <script type="importmap">{"imports":{"@maayo/client":"/client.js","@maayo/protocol":"/protocol.js","dexie":"/dexie.js"}}</script>
  <script type="module" src="/exercise.js"></script>`;

function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  const encoded = Buffer.from(JSON.stringify(value));
  response.end(encoded);
  return encoded.length;
}

async function body(request) {
  let text = '';
  request.setEncoding('utf8');
  for await (const part of request) text += part;
  return JSON.parse(text);
}

async function deliverChunk(response, state, index, cut) {
  const chunk = chunks[index];
  await pace(latencyMs);
  if (response.destroyed) return;
  response.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': chunk.length,
    ...(chunkEncoding !== 'identity' ? { 'Content-Encoding': chunkEncoding } : {}),
    'Cache-Control': 'no-store',
  });
  if (cut) response.flushHeaders();
  const stop = cut ? Math.floor(chunk.length / 4) : chunk.length;
  const quantumMs = 25;
  const quantum = Math.max(1, Math.floor(kibPerSecond * 1024 * quantumMs / 1000));
  for (let offset = 0; offset < stop; offset += quantum) {
    // Competing responses share one bandwidth allowance for the sample.
    state.bodyPace = (state.bodyPace ?? Promise.resolve()).then(() => pace(quantumMs));
    await state.bodyPace;
    if (response.destroyed) return;
    const part = chunk.subarray(offset, Math.min(stop, offset + quantum));
    state.chunkBodyBytes += part.length;
    response.write(part);
  }
  if (cut) {
    if (stalledChunkTimeoutMs) return;
    await pace(quantumMs);
    response.destroy();
  } else {
    response.end();
  }
}

const result = Promise.withResolvers();
let setQuota;
let pageRequested = false;
let planRequested = false;
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/') {
      pageRequested = true;
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    } else if (staticFiles.has(url.pathname)) {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(staticFiles.get(url.pathname));
    } else if (url.pathname === '/plan') {
      planRequested = true;
      json(response, { plans, rows, identity, cursor, tailCursor, quotaNotes, stalledChunkTimeoutMs, coldConcurrency });
    } else if (quotaBytes && request.method === 'POST' && url.pathname === '/quota/limit') {
      json(response, await setQuota(quotaBytes));
    } else if (quotaBytes && request.method === 'POST' && url.pathname === '/quota/release') {
      json(response, await setQuota());
    } else if (url.pathname === '/result' && request.method === 'POST') {
      const report = await body(request);
      json(response, { received: true });
      result.resolve(report);
    } else {
      const [, id, ...routeParts] = url.pathname.split('/');
      const state = states.get(id);
      const route = routeParts.join('/');
      if (!state) return json(response, { error: 'Unknown sample' }, 404);
      if (route === 'stats') return json(response, state);
      if (route === 'sync/snapshot-packs/manifest') {
        await pace(latencyMs);
        if (response.destroyed) return;
        state.manifestBodyBytes += manifestBody.length;
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(manifestBody);
      } else if (route.startsWith('sync/snapshot-packs/chunks/')) {
        const index = indexByDigest.get(routeParts.at(-1));
        if (index === undefined) return json(response, { error: 'Unknown chunk' }, 404);
        state.requests[index]++;
        state.inFlightChunks++;
        state.peakInFlightChunks = Math.max(state.peakInFlightChunks, state.inFlightChunks);
        try {
          await deliverChunk(response, state, index, state.mode === 'resume' && index === 1 && state.requests[index] === 1);
        } finally {
          state.inFlightChunks--;
        }
      } else if (route === 'sync/mutations' && request.method === 'POST') {
        const requestBody = await body(request);
        const ids = requestBody.mutations.map(({ id: mutationId }) => mutationId);
        state.pushes.push(ids);
        await pace(latencyMs);
        state.warmBodyBytes += json(response, {
          accepted: ids.map(mutationId => ({ id: mutationId, receivedAt: tailCursor.lastReceivedAt })),
          rejected: [],
        });
      } else if (route === 'sync/changes') {
        const after = { lastMutationId: url.searchParams.get('lastMutationId'), lastReceivedAt: url.searchParams.get('since') };
        state.cursors.push(after);
        if (after.lastMutationId !== cursor.lastMutationId || after.lastReceivedAt !== cursor.lastReceivedAt) {
          return json(response, { error: 'Unexpected replay cursor' }, 400);
        }
        await pace(latencyMs);
        state.warmBodyBytes += json(response, { channel, mutations: [tail], cursor: tailCursor, hasMore: false });
      } else {
        json(response, { error: 'Unknown route' }, 404);
      }
    }
  } catch (error) {
    if (stopping.signal.aborted || response.headersSent) response.destroy();
    else json(response, { error: String(error) }, 500);
  }
});

function summarize(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const percentile = p => Math.round(ordered[Math.ceil(ordered.length * p) - 1] * 100) / 100;
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

const profile = await mkdtemp(join(tmpdir(), 'maayo-snapshot-browser-'));
let browser;
let exited;
let timer;
const interrupt = () => result.reject(new Error('Browser benchmark interrupted'));
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let browserErrors = '';
  timer = setTimeout(() => {
    const chunkRequests = [...states.values()].reduce((total, state) =>
      total + state.requests.reduce((count, requests) => count + requests, 0), 0);
    result.reject(new Error(
      `Browser benchmark timed out after ${timeoutMs} ms (page requested: ${pageRequested}, plan requested: ${planRequested}, chunk requests: ${chunkRequests}): ${browserErrors}`,
    ));
  }, timeoutMs);
  const args = ['--headless', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    `--user-data-dir=${profile}`];
  if (!sandbox) args.push('--no-sandbox');
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (quotaBytes) args.push('--remote-debugging-pipe');
  browser = spawn(chrome, [...args, origin], {
    env: { ...process.env, TMPDIR: profile, TEMP: profile, TMP: profile },
    stdio: quotaBytes ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
  });
  if (quotaBytes) setQuota = controlStorageQuota(browser, origin);
  browser.stderr.setEncoding('utf8');
  browser.stderr.on('data', chunk => { browserErrors = (browserErrors + chunk).slice(-2500); });
  exited = new Promise(resolve => {
    browser.once('exit', (code) => {
      result.reject(new Error(`Chromium exited before the benchmark completed (${code}): ${browserErrors}`));
      resolve();
    });
    browser.once('error', error => {
      result.reject(error);
      resolve();
    });
  });
  const report = await result.promise;
  if (!report.ok) throw new Error(report.error);
  const cold = report.samples.filter(item => item.mode === 'cold');
  const resumed = report.samples.filter(item => item.mode === 'resume');
  const [quota] = report.samples.filter(item => item.mode === 'quota');
  if (quotaBytes ? report.samples.length !== 1 || !quota : cold.length !== samples || resumed.length !== samples) {
    throw new Error('Incomplete browser benchmark result');
  }
  if (cold.some(({ chunkBodyBytes }) => chunkBodyBytes !== wireBytes)) {
    throw new Error('Cold download byte count does not match the complete encoded snapshot');
  }
  const retryBytes = wireBytes + Math.floor(chunks[1].byteLength / 4);
  if (resumed.some(({ chunkBodyBytes }) => chunkBodyBytes !== retryBytes)) {
    throw new Error('Retry byte count does not match the complete snapshot plus the interrupted prefix');
  }
  console.log(JSON.stringify({
    profile: { browserVersion: report.browserVersion, userAgent: report.browser, platform: platform(), arch: arch(), cpu: cpus()[0]?.model,
      threads: availableParallelism(), memoryBytes: totalmem(), node: process.version, rows, chunkRows, chunkEncoding, samples, latencyMs, kibPerSecond, coldConcurrency, retryConcurrency: 1, timeoutMs, sandbox,
      ...(quotaBytes ? { quotaBytes } : {}),
      ...(stalledChunkTimeoutMs ? { stalledChunkTimeoutMs } : {}),
      ...(chunkEncoding === 'br' ? { brotliQuality } : {}) },
    snapshotChunkBytes: { identity: identityBytes, wire: wireBytes },
    chunkEncodingMs: Number(encodingMs.toFixed(2)),
    milliseconds: quota ? {
      quotaFailure: quota.interruptedMs,
      retry: quota.installMs,
      warmCatchUp: quota.catchUpMs,
    } : {
      cold: summarize(cold.map(item => item.installMs)),
      interruptedAttempt: summarize(resumed.map(item => item.interruptedMs)),
      retry: summarize(resumed.map(item => item.installMs)),
      warmCatchUp: summarize(resumed.map(item => item.catchUpMs)),
    },
    samples: report.samples,
  }, null, 2));
} finally {
  clearTimeout(timer);
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  stopping.abort();
  server.close();
  server.closeAllConnections();
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    browser.kill();
    const forceExit = setTimeout(() => browser.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(forceExit);
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
