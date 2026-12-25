import {
  isSnapshotPackManifest,
  verifySnapshotPackManifest,
  verifySnapshotPackChunk,
  verifySnapshotPackContents,
  type SnapshotPackChunk,
  type SnapshotPackChunkReference,
  type SnapshotPackManifest,
} from '@maayo/protocol';
import { readReplicaGeneration, type MaayoDatabase } from './database';
import { fetchWithTimeout } from './transport';
import { SyncHttpError } from './pull';
import {
  CHECKPOINT_PROTOCOL_VERSION,
  installVerifiedCheckpointChunks,
  type CheckpointInstallOptions,
} from './checkpoint';

export interface SnapshotChunkCache {
  get(digest: string): Promise<SnapshotPackChunk | undefined>;
  put(chunk: SnapshotPackChunk): Promise<void>;
}

export class MemorySnapshotChunkCache implements SnapshotChunkCache {
  private readonly chunks = new Map<string, SnapshotPackChunk>();

  constructor(private readonly maxChunks = 256) {
    if (!Number.isSafeInteger(maxChunks) || maxChunks < 1) {
      throw new Error('Snapshot chunk cache capacity must be a positive integer');
    }
  }

  async get(digest: string): Promise<SnapshotPackChunk | undefined> {
    const chunk = this.chunks.get(digest);
    if (!chunk) return;
    this.chunks.delete(digest);
    this.chunks.set(digest, chunk);
    return chunk;
  }

  async put(chunk: SnapshotPackChunk): Promise<void> {
    this.chunks.delete(chunk.digest);
    this.chunks.set(chunk.digest, chunk);
    if (this.chunks.size <= this.maxChunks) return;

    const oldest = this.chunks.keys().next();
    if (!oldest.done) this.chunks.delete(oldest.value);
  }

  clear(): void {
    this.chunks.clear();
  }
}

export interface SnapshotPackInstallOptions extends CheckpointInstallOptions {
  concurrency?: number;
  cache?: SnapshotChunkCache;
  now?: Date;
  /** Post-commit timing observer. Observer failures never affect activation. */
  onPhase?: (event: SnapshotPackInstallPhaseEvent) => void;
}

export type SnapshotPackInstallPhase =
  | 'acquire' | 'verify' | 'plan' | 'delete' | 'write' | 'metadata' | 'history' | 'cursor' | 'commit';
export interface SnapshotPackInstallPhaseEvent {
  phase: SnapshotPackInstallPhase;
  durationMs: number;
  chunks: number;
  rows: number;
}

export type SnapshotChunkFetcher = (
  reference: SnapshotPackChunkReference,
  index: number,
  signal?: AbortSignal,
) => Promise<SnapshotPackChunk>;

export interface SnapshotPackHttpOptions extends SnapshotPackInstallOptions {
  baseUrl: string;
  tenantId: string;
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  fetch?: typeof globalThis.fetch;
  /** Deadline for each manifest or chunk response, including its body. Defaults to 30 seconds. */
  requestTimeoutMs?: number;
}

class SnapshotPackHttpError extends SyncHttpError {
  constructor(resource: 'manifest' | 'chunk', response: Response) {
    super('pull', response.status, response.statusText);
    this.name = 'SnapshotPackHttpError';
    this.message = `Snapshot ${resource} request failed: ${response.status}`;
  }
}

/** Download a projection-bound manifest and its missing chunks, then atomically activate it. */
export async function installSnapshotPackFromHttp(
  db: MaayoDatabase,
  options: SnapshotPackHttpOptions,
): Promise<SnapshotPackManifest> {
  const expectedGeneration = options.expectedGeneration ?? await readReplicaGeneration(db, options.expectedChannel);
  const fetcher = options.fetch ?? globalThis.fetch;
  const headers = typeof options.headers === 'function' ? await options.headers() : (options.headers ?? {});
  const manifestUrl = new URL(`${options.baseUrl.replace(/\/$/, '')}/sync/snapshot-packs/manifest`);
  manifestUrl.searchParams.set('channel', options.expectedChannel);
  const body = await fetchWithTimeout<unknown>(manifestUrl, { headers, signal: options.signal }, async (response) => {
    if (!response.ok) throw new SnapshotPackHttpError('manifest', response);
    return response.json();
  }, options.requestTimeoutMs, fetcher);
  if (!isSnapshotPackManifest(body)) throw new Error('Invalid snapshot pack manifest');
  const manifest = structuredClone(body);
  if (manifest.identity.tenantId !== options.tenantId) throw new Error('Snapshot pack tenant mismatch');
  await installSnapshotPack(db, manifest, async (reference, _index, signal) => {
    const chunkUrl = new URL(`${options.baseUrl.replace(/\/$/, '')}/sync/snapshot-packs/chunks/${reference.digest}`);
    chunkUrl.searchParams.set('channel', options.expectedChannel);
    if (!manifest.deliveryToken) throw new Error('Snapshot pack manifest has no delivery token');
    chunkUrl.searchParams.set('token', manifest.deliveryToken);
    return fetchWithTimeout<SnapshotPackChunk>(chunkUrl, { headers, signal }, async (response) => {
      if (!response.ok) throw new SnapshotPackHttpError('chunk', response);
      return response.json();
    }, options.requestTimeoutMs, fetcher);
  }, { ...options, expectedGeneration }, options.signal);
  return manifest;
}

export async function installSnapshotPack(
  db: MaayoDatabase,
  input: SnapshotPackManifest,
  fetchChunk: SnapshotChunkFetcher,
  options: SnapshotPackInstallOptions,
  signal: AbortSignal | undefined = options.signal,
): Promise<void> {
  signal?.throwIfAborted();
  // Transport and cache callbacks may retain their inputs across asynchronous work.
  const manifest = structuredClone(input);
  const expectedGeneration = options.expectedGeneration ?? await readReplicaGeneration(db, options.expectedChannel);
  const events: SnapshotPackInstallPhaseEvent[] = [];
  const started = nowMs();
  await verifySnapshotPackManifest(manifest, options.now);
  const manifestVerificationMs = nowMs() - started;
  assertExpectedIdentity(manifest, options);

  const fetching = nowMs();
  const chunks = await acquireChunks(
    manifest,
    fetchChunk,
    options.cache,
    normalizeConcurrency(options.concurrency),
    signal,
  );
  events.push(phaseEvent('acquire', nowMs() - fetching, chunks));
  signal?.throwIfAborted();
  const checkingContents = nowMs();
  verifySnapshotPackContents(manifest, chunks, options.now);
  events.push(phaseEvent('verify', manifestVerificationMs + nowMs() - checkingContents, chunks));
  const activationMetrics = await installVerifiedCheckpointChunks(db, {
    protocolVersion: CHECKPOINT_PROTOCOL_VERSION,
    schemaVersion: manifest.identity.schemaVersion,
    channel: manifest.identity.channel,
    projectionKey: manifest.identity.projectionKey,
    projectionRevision: manifest.identity.projectionRevision,
    throughCursor: manifest.identity.throughCursor,
  }, chunks, { ...options, signal, expectedGeneration, supportedProtocolVersion: CHECKPOINT_PROTOCOL_VERSION });
  for (const metric of activationMetrics) {
    events.push(phaseEvent(metric.phase, metric.durationMs, chunks));
  }
  if (options.onPhase) {
    for (const event of events) {
      try { options.onPhase(event); } catch { /* telemetry cannot change committed state */ }
    }
  }
}

function phaseEvent(
  phase: SnapshotPackInstallPhase,
  durationMs: number,
  chunks: readonly SnapshotPackChunk[],
): SnapshotPackInstallPhaseEvent {
  return {
    phase,
    durationMs,
    chunks: chunks.length,
    rows: chunks.reduce((total, chunk) => total + chunk.rows.length, 0),
  };
}

function nowMs(): number {
  return globalThis.performance?.now() ?? Date.now();
}

async function acquireChunks(
  manifest: SnapshotPackManifest,
  fetchChunk: SnapshotChunkFetcher,
  cache: SnapshotChunkCache | undefined,
  concurrency: number,
  signal?: AbortSignal,
): Promise<SnapshotPackChunk[]> {
  const controller = new AbortController();
  const download = controller.signal;
  const abortDownload = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortDownload();
  else signal?.addEventListener('abort', abortDownload, { once: true });

  const result = new Array<SnapshotPackChunk>(manifest.chunks.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < manifest.chunks.length) {
      download.throwIfAborted();
      const index = nextIndex++;
      const reference = manifest.chunks[index];
      const cached = cache ? await readVerifiedCache(cache, manifest, index) : undefined;
      download.throwIfAborted();
      if (cached) {
        result[index] = cached;
        continue;
      }

      const chunk = structuredClone(await fetchChunk(structuredClone(reference), index, download));
      download.throwIfAborted();
      await verifySnapshotPackChunk(manifest, chunk, index);
      download.throwIfAborted();
      result[index] = chunk;
      if (cache) {
        try {
          await cache.put(structuredClone(chunk));
        } catch {
          // A full or unavailable cache does not prevent activation.
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, manifest.chunks.length) }, worker));
    return result;
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    signal?.removeEventListener('abort', abortDownload);
  }
}

async function readVerifiedCache(
  cache: SnapshotChunkCache,
  manifest: SnapshotPackManifest,
  index: number,
): Promise<SnapshotPackChunk | undefined> {
  try {
    const cached = await cache.get(manifest.chunks[index].digest);
    if (!cached) return;
    const chunk = structuredClone(cached);
    await verifySnapshotPackChunk(manifest, chunk, index);
    return chunk;
  } catch {
    // Missing or unreadable content can be downloaded again from the current manifest.
    return undefined;
  }
}

function assertExpectedIdentity(manifest: SnapshotPackManifest, options: SnapshotPackInstallOptions): void {
  if (manifest.identity.channel !== options.expectedChannel) throw new Error('Snapshot pack channel mismatch');
  if (manifest.identity.projectionKey !== options.expectedProjectionKey) {
    throw new Error('Snapshot pack projection key mismatch');
  }
  if (options.expectedProjectionRevision !== undefined
    && manifest.identity.projectionRevision !== options.expectedProjectionRevision) {
    throw new Error('Snapshot pack projection revision mismatch');
  }
  if (manifest.identity.schemaVersion !== options.supportedSchemaVersion) {
    throw new Error('Unsupported snapshot pack schema version');
  }
}

function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined) return 4;
  if (!Number.isSafeInteger(value) || value < 1 || value > 32) {
    throw new Error('Snapshot pack concurrency must be an integer from 1 to 32');
  }
  return value;
}
