import {
  CANONICAL_CHECKPOINT_PROTOCOL_VERSION,
  type BatchMutationsResponse,
  type Mutation,
  type RejectedMutation,
} from '@maayo/protocol';
import {
  isRetiredProjection, openDatabase, ReplicaChangedError, type CursorRow, type MaayoDatabase, type UserTableSchema,
  type MigrationDef, type HistoryRow, type OutboxRow, type ReplicaGeneration,
} from './database';
import { pending, markAccepted, purgeSynced, recordRejection } from './outbox';
import {
  CheckpointRequiredError,
  pull,
  SyncHttpError,
  type ApplyMutationHook,
  type ApplyOutcome,
  type ReplayContinuation,
} from './pull';
import { TabCoordinator } from './leader';
import { fetchWithTimeout } from './transport';
import {
  evictCheckpointChannel,
  installCheckpoint,
  validateCheckpointTables,
  type CheckpointEnvelope,
  type CheckpointInstallOptions,
} from './checkpoint';
import { POLICY_APPLY_OPTIONS, type PolicyApplyHook } from './policies';
import { WorkingSetRegistry, type WorkingSetDescriptor } from './working-set';
import { compareInstants } from './instant';
import { installSnapshotPackFromHttp, type SnapshotPackHttpOptions } from './snapshot-pack';

export type SyncPhase =
  | 'auth'
  | 'push'
  | 'checkpoint'
  | 'checkpoint-transfer'
  | 'checkpoint-decode'
  | 'checkpoint-transaction'
  | 'pull'
  | 'idle';

export interface SyncTelemetryEvent {
  phase: SyncPhase;
  channel?: string;
  status: 'start' | 'end' | 'skip' | 'error';
  rows?: number;
  entities?: number;
  mutations?: number;
  bytes?: number;
  pages?: number;
  budgetMs?: number;
  elapsedMs?: number;
  terminalState?: SyncStatus;
}

export interface CheckpointSyncConfig extends Omit<CheckpointInstallOptions, 'expectedChannel' | 'expectedProjectionKey' | 'signal'> {
  /** Must partition by every auth/projection input that can change visible rows. */
  projectionKey: string | ((channel: string) => string | Promise<string>);
  /** Optional ETag reuse hook; return a known checkpoint validator for this channel/projection. */
  etag?: string | ((channel: string, projectionKey: string) => string | undefined | Promise<string | undefined>);
  /** Prefer snapshot packs over the single-response checkpoint for initial sync and recovery. */
  snapshotPack?: Pick<SnapshotPackHttpOptions, 'concurrency' | 'cache'> & {
    /** Required for static channels. Working sets use their descriptor's tenant. */
    tenantId?: string | ((channel: string) => string | Promise<string>);
  };
  /** Abort the complete push + checkpoint + tail cycle after this budget. */
  hardBudgetMs?: number;
}

export interface SyncConfig {
  /** Your backend base URL, no trailing slash */
  baseUrl: string;
  /** Database name for IndexedDB */
  dbName: string;
  /** Channels this client pulls from */
  channels: string[];
  /** Optional lazy working sets. Legacy static channels remain supported. */
  workingSets?: readonly WorkingSetDescriptor[];
  /** Extra IndexedDB table schemas for user data */
  tables?: UserTableSchema;
  /** Data and schema migrations to run when the local DB version bumps */
  migrations?: MigrationDef[];
  /** Bearer token or other auth header factory — called before each request */
  authHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Push + pull interval in ms, default 10_000 */
  intervalMs?: number;
  /** Abort an individual push or pull after this many milliseconds. Default 30_000. */
  requestTimeoutMs?: number;
  /** Maximum mutations per push request. The engine drains successive batches. Default 100. */
  pushBatchSize?: number;
  /**
   * Called once per server-rejected mutation each time a push reports it (207
   * `rejected` entries). `quarantined` is true when this rejection took the row
   * out of the push loop (retry budget exhausted, or a permanent code) — the
   * moment to surface it to the user. Rejected rows back off exponentially and
   * are inspectable via `rejected()` / revivable via `retryRejected()`.
   */
  onReject?: (rejection: RejectedMutation, mutation: OutboxRow, quarantined: boolean) => void;
  /** Rejections per mutation before it is quarantined. Default 5. */
  maxRejectAttempts?: number;
  /** Rejection codes that quarantine immediately (retrying can never succeed). */
  permanentRejectCodes?: readonly string[];
  /**
   * Apply pulled DELETEs as SOFT tombstones: instead of hard-deleting the row,
   * it is replaced with `{ id, deletedAt: <winning clientTs> }`, gated by the
   * same last-writer-wins comparison as upserts (a stale delete loses to a
   * newer edit; a newer upsert resurrects). Reads must filter `deletedAt`.
   * Default false (legacy hard delete).
   */
  softDelete?: boolean;
  /**
   * Own the merge: called for each pulled mutation INSTEAD of the built-in
   * last-writer-wins apply. Receives the default apply as an escape hatch so a
   * hook can delegate the cases it doesn't care about. See {@link ApplyMutationHook}.
   */
  applyMutation?: ApplyMutationHook;
  /** Observer fired once per pulled mutation with its merge outcome. */
  onApplied?: (mutation: Mutation, outcome: ApplyOutcome) => void;
  /**
   * Optional snapshot clone. When configured, fresh channels try
   * `/sync/checkpoint` first and stale retained cursors recover by installing a
   * checkpoint, then tailing `/sync/changes` from its throughCursor.
   */
  checkpoint?: CheckpointSyncConfig;
  /** Phase timing/count events for benchmark and production observability. */
  onTelemetry?: (event: SyncTelemetryEvent) => void;
  /**
   * Fires when a push or pull fails with 401/403. The engine's fetch bypasses
   * any HTTP-client interceptors the app has, so without this hook an expired
   * or revoked token just flips status to 'error' and retries forever —
   * consumers use it to refresh the token or log the session out.
   */
  onAuthError?: (status: number, phase: 'push' | 'pull') => void;
}

export type SyncStatus = 'idle' | 'syncing' | 'error' | 'offline';

interface PullTarget {
  channel: string;
  descriptor?: WorkingSetDescriptor;
}

interface PreparedTarget {
  cursor: CursorRow | undefined;
  generation: ReplicaGeneration;
  projectionKey?: string;
  projectionRevision?: string;
  tenantId?: string;
  schemaVersion?: string;
}

export class SyncEngine {
  readonly db: MaayoDatabase;
  readonly workingSets: WorkingSetRegistry;
  private _status: SyncStatus = 'idle';
  private _intervalId: ReturnType<typeof setInterval> | null = null;
  private _statusListeners = new Set<(s: SyncStatus) => void>();
  private _coordinator: TabCoordinator;
  private _started = false;
  private _stopped = false;
  private _syncInFlight: Promise<void> | null = null;
  private _syncAbortController: AbortController | null = null;
  private _activeBudgetMs: number | undefined;
  private readonly _evicting = new Set<string>();
  private readonly _workingSetGenerations = new Map<string, Promise<CursorRow | undefined>>();
  private _initializingWorkingSets = true;

  constructor(private readonly config: SyncConfig) {
    if (config.checkpoint) {
      const policy = (config.applyMutation as PolicyApplyHook | undefined)?.[POLICY_APPLY_OPTIONS];
      validateCheckpointTables(config.checkpoint.replaceEntityTypes, config.checkpoint.metaTable, policy?.metaTable);
    }
    this.db = openDatabase(config.dbName, config.tables, config.migrations);
    this._coordinator = new TabCoordinator(config.dbName);
    this.workingSets = new WorkingSetRegistry({
      evict: async (descriptor) => {
        const checkpoint = this.config.checkpoint;
        if (!checkpoint) throw new Error('Working-set eviction requires checkpoint configuration');
        if (this.workingSets.all().some(({ descriptor: other }) =>
          other.id !== descriptor.id && other.channel === descriptor.channel)) {
          throw new Error(`Cannot evict channel ${descriptor.channel} while another working set references it`);
        }
        this._evicting.add(descriptor.channel);
        try {
          await evictCheckpointChannel(
            this.db,
            descriptor.channel,
            checkpoint.replaceEntityTypes,
            checkpoint.metaTable,
          );
        } finally {
          this._evicting.delete(descriptor.channel);
        }
      },
      onSubscribe: (descriptor) => {
        if (this._initializingWorkingSets) return;
        const cursor = this.db._cursors.get(descriptor.channel);
        // Observe lookup errors even when the next sync is deferred.
        void cursor.catch(() => undefined);
        this._workingSetGenerations.set(descriptor.id, cursor);
      },
      onChange: (entries) => {
        for (const id of this._workingSetGenerations.keys()) {
          if (!entries.some(({ descriptor }) => descriptor.id === id)) this._workingSetGenerations.delete(id);
        }
        if (this._started) void this.sync();
      },
    });
    for (const descriptor of config.workingSets ?? []) this.subscribe(descriptor);
    this._initializingWorkingSets = false;
  }

  subscribe(descriptor: WorkingSetDescriptor): void {
    this.assertCompatibleWorkingSet(descriptor);
    this.workingSets.subscribe(descriptor);
  }

  prefetch(descriptor: WorkingSetDescriptor): void {
    this.assertCompatibleWorkingSet(descriptor);
    this.workingSets.prefetch(descriptor);
  }

  activate(id: string): void { this.workingSets.activate(id); }
  pause(id: string): void { this.workingSets.pause(id); }
  unsubscribe(id: string): void { this.workingSets.unsubscribe(id); }
  evict(id: string): Promise<void> { return this.workingSets.evict(id); }

  get status(): SyncStatus {
    return this._status;
  }

  onStatusChange(fn: (s: SyncStatus) => void): () => void {
    this._statusListeners.add(fn);
    return () => this._statusListeners.delete(fn);
  }

  start(): void {
    if (this._started) return;
    if (this._stopped) this._coordinator = new TabCoordinator(this.config.dbName);
    this._stopped = false;
    this._started = true;
    // Follower tabs receive status from the leader via BroadcastChannel
    this._coordinator.onStatus((s) => {
      if (!this._coordinator.isLeader) this._setStatus(s as SyncStatus);
    });
    void this._startAsync();
  }

  private async _startAsync(): Promise<void> {
    await this._coordinator.waitForLeadership();
    if (!this._started || !this._coordinator.isLeader) return;
    void this.sync();
    this._intervalId = setInterval(() => void this.sync(), this.config.intervalMs ?? 10_000);
  }

  stop(): void {
    this._stopped = true;
    this._started = false;
    if (this._intervalId !== null) {
      clearInterval(this._intervalId);
      this._intervalId = null;
    }
    this._syncAbortController?.abort(new DOMException('Sync stopped', 'AbortError'));
    this._coordinator.release();
  }

  /**
   * Resolves once no sync() call is in flight — immediately if none is. `stop()` aborts the
   * active HTTP exchange, including response-body parsing, but does not synchronously join the
   * promise. A consumer that will close or delete `db` after stopping must await this method so
   * the aborted cycle has fully unwound before the database changes underneath it.
   */
  async waitForIdle(): Promise<void> {
    if (!this._syncInFlight) return;
    try {
      await this._syncInFlight;
    } catch {
      // sync() already logs its own errors; this is just a "wait until settled" join.
    }
  }

  /** Returns all recorded mutations for a record, oldest first. */
  async history(entityType: string, entityId: string): Promise<HistoryRow[]> {
    const rows = await this.db._history
      .where('[entityType+entityId]')
      .equals([entityType, entityId])
      .toArray();
    return rows.sort((a, b) => compareInstants(a.clientTs, b.clientTs));
  }

  /**
   * Clears pull cursors so the next sync replays each channel's history from
   * the beginning — a local "re-clone" from the mutation log. Use it to heal a
   * device whose materialised rows may have diverged (e.g. after changing
   * merge semantics). Safe whenever the merge is idempotent and
   * order-independent — the built-in LWW and the policy module both are.
   * Local unsynced outbox rows are untouched.
   */
  async resetCursors(channels?: string[]): Promise<void> {
    await this.db.transaction('rw', this.db._cursors, async () => {
      const rows = channels ? await this.db._cursors.bulkGet(channels) : await this.db._cursors.toArray();
      for (const row of rows) {
        if (!row) continue;
        if (row.checkpointRows !== undefined || row.checkpointProjectionKey !== undefined) {
          await this.db._cursors.update(row.channel, {
            lastMutationId: null,
            lastReceivedAt: null,
            lwwWinners: row.checkpointRows === undefined ? undefined : row.lwwWinners,
          });
        } else {
          await this.db._cursors.delete(row.channel);
        }
      }
    });
  }

  /**
   * Runs one lifecycle-managed push+pull cycle. After `stop()`, calls are fenced until `start()`
   * explicitly restarts the engine. Concurrent callers share the same in-flight run.
   */
  async sync(): Promise<void> {
    if (this._stopped) return;
    return this._syncOnce();
  }

  /**
   * Runs an explicit one-shot push+pull cycle even while the managed engine is stopped. Consumers
   * must keep the database open until this promise settles (or call `waitForIdle()` before closing
   * it). Concurrent one-shot and managed callers still share the same in-flight run.
   */
  async syncOnce(): Promise<void> {
    return this._syncOnce();
  }

  private async _syncOnce(): Promise<void> {
    if (this._syncInFlight) return this._syncInFlight;
    const controller = new AbortController();
    const hardBudgetMs = normalizeHardBudget(this.config.checkpoint?.hardBudgetMs);
    this._activeBudgetMs = hardBudgetMs;
    const budgetTimer = hardBudgetMs === undefined ? undefined : setTimeout(() => {
      controller.abort(new DOMException(`Sync hard budget exceeded after ${hardBudgetMs}ms`, 'TimeoutError'));
    }, hardBudgetMs);
    this._syncAbortController = controller;
    this._syncInFlight = Promise.resolve().then(() => this._runSync(controller.signal)).finally(() => {
      if (budgetTimer !== undefined) clearTimeout(budgetTimer);
      this._syncInFlight = null;
      if (this._syncAbortController === controller) this._syncAbortController = null;
      this._activeBudgetMs = undefined;
    });
    return this._syncInFlight;
  }

  private async _runSync(signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      if (this.config.checkpoint) {
        const targets = this._pullTargets();
        for (const target of targets) {
          signal.throwIfAborted();
          try {
            await this._prepareTarget(target);
          } catch (error) {
            if (!(error instanceof ReplicaChangedError)) throw error;
          }
        }
      }
      signal.throwIfAborted();
      if (!navigator.onLine) { this._setStatus('offline'); return; }
      this._setStatus('syncing');
      await this._push(signal);
      await this._pullAll(signal);
      await purgeSynced(this.db);
      this._setStatus('idle');
    } catch (err) {
      if (isStopCancellation(err, signal)) {
        this._setStatus('idle');
        return;
      }
      console.error('[maayo] sync error', err);
      if (err instanceof SyncHttpError && (err.status === 401 || err.status === 403) && this.config.onAuthError) {
        try {
          this.config.onAuthError(err.status, err.phase);
        } catch (hookErr) {
          console.error('[maayo] onAuthError callback failed', hookErr);
        }
      }
      this._setStatus('error');
    }
  }

  private async _push(signal: AbortSignal): Promise<void> {
    const requestedBatchSize = this.config.pushBatchSize ?? 100;
    const normalizedBatchSize = Math.floor(requestedBatchSize);
    const batchSize = Number.isFinite(requestedBatchSize) && normalizedBatchSize >= 1
      ? normalizedBatchSize
      : 100;
    while (true) {
      const rows = await pending(this.db, batchSize);
      if (rows.length === 0) return;

      const headers = await this._headers();
      const start = performance.now();
      this._emitTelemetry({ phase: 'push', status: 'start', mutations: rows.length });
      const data = await fetchWithTimeout(`${this.config.baseUrl}/sync/mutations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ mutations: rows }),
        signal,
      }, async (resp) => {
        if (!resp.ok) throw new SyncHttpError('push', resp.status, resp.statusText);
        return resp.json() as Promise<BatchMutationsResponse>;
      }, this.config.requestTimeoutMs);
      this._emitTelemetry({
        phase: 'push',
        status: 'end',
        mutations: rows.length,
        elapsedMs: performance.now() - start,
      });
      const requestedIds = new Set(rows.map((row) => row.id));
      const acceptedIds = data.accepted.map((accepted) => accepted.id);
      const rejectedItems = data.rejected ?? [];
      const foreignIds = [...acceptedIds, ...rejectedItems.map((rejection) => rejection.id)]
        .filter((id) => !requestedIds.has(id));
      if (foreignIds.length > 0) {
        throw new Error(`Push response referenced mutation outside current request: ${[...new Set(foreignIds)].join(', ')}`);
      }
      const acceptedIdSet = new Set(acceptedIds);
      const contradictoryIds = rejectedItems
        .map((rejection) => rejection.id)
        .filter((id) => acceptedIdSet.has(id));
      if (contradictoryIds.length > 0) {
        throw new Error(`Push response both accepted and rejected mutation: ${[...new Set(contradictoryIds)].join(', ')}`);
      }

      const handledIds = new Set<string>();
      if (data.accepted.length > 0) {
        acceptedIds.forEach((id) => handledIds.add(id));
        await markAccepted(this.db, data.accepted);
      }
      // A 207 body can reject individual mutations. Ignoring them (the old
      // behaviour) re-POSTed every rejected row on every cycle forever, invisibly.
      // Each rejection now backs off exponentially and quarantines once its retry
      // budget is spent (or immediately for permanent codes) — see outbox.ts.
      for (const rejection of rejectedItems) {
        handledIds.add(rejection.id);
        const recorded = await recordRejection(this.db, rejection, {
          maxAttempts: this.config.maxRejectAttempts,
          permanentCodes: this.config.permanentRejectCodes,
        });
        if (recorded && this.config.onReject) {
          try {
            this.config.onReject(rejection, recorded.row, recorded.quarantined);
          } catch (err) {
            console.error('[maayo] onReject callback failed', err);
          }
        }
      }
      if (!rows.some((row) => handledIds.has(row.id))) {
        throw new Error('Push response did not accept or reject any requested mutation');
      }
    }
  }

  private _pullTargets(): PullTarget[] {
    const dynamic = [...this.workingSets.active(), ...this.workingSets.prefetchable()];
    const targetMap = new Map<string, PullTarget>();
    for (const target of [
      ...this.config.channels.map((channel) => ({ channel, descriptor: undefined })),
      ...dynamic.map((descriptor) => ({ channel: descriptor.channel, descriptor })),
    ]) targetMap.set(target.channel, target);
    return [...targetMap.values()].filter(({ channel }) => !this._evicting.has(channel));
  }

  /** Pages are sequential per channel. Join every channel before releasing the cycle. */
  private async _pullAll(signal: AbortSignal): Promise<void> {
    const headers = await this._headers();
    const targets = this._pullTargets();
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await this._pullTarget(target, headers, signal);
        } catch (error) {
          if (!(error instanceof ReplicaChangedError)) throw error;
        }
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  private async _pullTarget(target: PullTarget, headers: Record<string, string>, signal: AbortSignal): Promise<void> {
    const { channel, descriptor } = target;
    const prepared = await this._prepareTarget(target);
    if (!prepared) return;
    await this._installCheckpointIfUseful(channel, headers, signal, 'fresh', prepared);
    const continuation: ReplayContinuation = { visitedIds: new Set() };
    let hasMore = true;
    let recovered = false;
    while (hasMore && !this._evicting.has(channel)) {
      try {
        const result = await this._pullOnePage(channel, headers, signal, prepared, continuation);
        hasMore = result.hasMore;
      } catch (error) {
        if (!(error instanceof CheckpointRequiredError) || error.channel !== channel
          || !this.config.checkpoint || recovered || this._evicting.has(channel)) throw error;
        recovered = true;
        await this._installCheckpointIfUseful(channel, headers, signal, 'required', prepared);
        continuation.visitedIds.clear();
      }
    }
    if (descriptor && this.workingSets.prefetchable().some((item) => item.id === descriptor.id)) {
      this.workingSets.pause(descriptor.id);
    }
  }

  private async _pullOnePage(
    channel: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    prepared: PreparedTarget,
    continuation: ReplayContinuation,
  ): ReturnType<typeof pull> {
    const start = performance.now();
    this._emitTelemetry({ phase: 'pull', channel, status: 'start' });
    try {
      const result = await pull(this.db, {
        baseUrl: this.config.baseUrl,
        channel,
        headers,
        requestTimeoutMs: this.config.requestTimeoutMs,
        signal,
        softDelete: this.config.softDelete,
        applyMutation: this.config.applyMutation,
        checkpointMetaTable: this.config.checkpoint?.metaTable,
        continuation,
        onApplied: this.config.onApplied,
        expectedGeneration: prepared.generation,
        projection: prepared.projectionKey === undefined ? undefined : {
          key: prepared.projectionKey, revision: prepared.projectionRevision,
        },
        remoteHistoryLimit: this.config.checkpoint?.remoteHistoryLimit,
      });
      this._emitTelemetry({
        phase: 'pull',
        channel,
        status: 'end',
        mutations: result.result.applied + result.result.skipped,
        entities: result.entities,
        pages: 1,
        elapsedMs: performance.now() - start,
      });
      return result;
    } catch (error) {
      if (isStopCancellation(error, signal)) throw error;
      this._emitTelemetry({
        phase: 'pull',
        channel,
        status: 'error',
        elapsedMs: performance.now() - start,
      });
      throw error;
    }
  }

  private async _installCheckpointIfUseful(
    channel: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    reason: 'fresh' | 'required',
    prepared: PreparedTarget,
  ): Promise<void> {
    const config = this.config.checkpoint;
    if (!config) return;
    const { cursor, generation, projectionKey, projectionRevision } = prepared;
    if (projectionKey === undefined) return;
    if (reason === 'fresh' && cursor?.lastMutationId && !cursor.checkpointRequired) {
      this._emitTelemetry({ phase: 'checkpoint', channel, status: 'skip' });
      return;
    }

    if (config.snapshotPack) {
      const start = performance.now();
      this._emitTelemetry({ phase: 'checkpoint', channel, status: 'start' });
      const configuredTenant = config.snapshotPack.tenantId;
      const tenantId = prepared.tenantId
        ?? (typeof configuredTenant === 'function' ? await configuredTenant(channel) : configuredTenant);
      if (!tenantId?.trim()) throw new Error(`Snapshot pack tenant is required for channel ${channel}`);
      signal.throwIfAborted();
      const snapshotHeaders = Object.fromEntries(
        Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'if-none-match'),
      );
      const manifest = await installSnapshotPackFromHttp(this.db, {
        ...config,
        baseUrl: this.config.baseUrl,
        tenantId,
        supportedSchemaVersion: prepared.schemaVersion ?? config.supportedSchemaVersion,
        expectedChannel: channel,
        expectedProjectionKey: projectionKey,
        expectedProjectionRevision: projectionRevision,
        expectedGeneration: generation,
        concurrency: config.snapshotPack.concurrency,
        cache: config.snapshotPack.cache,
        requestTimeoutMs: this.config.requestTimeoutMs,
        headers: snapshotHeaders,
        signal,
      });
      signal.throwIfAborted();
      this._emitTelemetry({
        phase: 'checkpoint', channel, status: 'end',
        rows: manifest.chunks.reduce((total, chunk) => total + chunk.rowCount, 0),
        elapsedMs: performance.now() - start,
      });
      return;
    }

    const requiresBody = reason === 'required' || Boolean(cursor?.checkpointRequired);
    const url = new URL(`${this.config.baseUrl}/sync/checkpoint`);
    url.searchParams.set('channel', channel);
    url.searchParams.set('checkpointVersion', String(config.supportedProtocolVersion ?? CANONICAL_CHECKPOINT_PROTOCOL_VERSION));
    const etag = requiresBody
      ? undefined
      : await this._checkpointEtag(channel, projectionKey, config);
    const start = performance.now();
    this._emitTelemetry({ phase: 'checkpoint', channel, status: 'start' });
    const checkpointHeaders = new Headers({
      Accept: 'application/json',
      'Accept-Encoding': 'br, gzip',
      ...(etag ? { 'If-None-Match': etag } : {}),
      ...headers,
    });
    if (requiresBody) checkpointHeaders.delete('If-None-Match');
    const envelope = await fetchWithTimeout(url, {
      headers: checkpointHeaders,
      signal,
    }, async (response) => {
      if (response.status === 304) {
        if (requiresBody) {
          throw new SyncHttpError('pull', 304, 'forced checkpoint recovery requires a response body');
        }
        return null;
      }
      if (response.status === 404 && !requiresBody) return null;
      if (!response.ok) throw new SyncHttpError('pull', response.status, response.statusText);
      const transferStart = performance.now();
      const bytes = new Uint8Array(await response.arrayBuffer());
      this._emitTelemetry({
        phase: 'checkpoint-transfer',
        channel,
        status: 'end',
        bytes: bytes.byteLength,
        elapsedMs: performance.now() - transferStart,
      });
      const decodeStart = performance.now();
      const body = JSON.parse(new TextDecoder().decode(bytes)) as CheckpointEnvelope;
      const entities = new Set(body.rows.map((row) => `${row.entityType}\u0000${row.entityId}`)).size;
      this._emitTelemetry({
        phase: 'checkpoint-decode',
        channel,
        status: 'end',
        rows: body.rows.length,
        entities,
        elapsedMs: performance.now() - decodeStart,
      });
      return body;
    }, this.config.requestTimeoutMs);
    if (!envelope) {
      this._emitTelemetry({ phase: 'checkpoint', channel, status: 'skip' });
      return;
    }

    signal.throwIfAborted();
    const transactionStart = performance.now();
    await installCheckpoint(this.db, envelope, {
      ...config,
      signal,
      expectedChannel: channel,
      expectedProjectionKey: projectionKey,
      expectedProjectionRevision: projectionRevision,
      expectedGeneration: generation,
    });
    signal.throwIfAborted();
    this._emitTelemetry({
      phase: 'checkpoint-transaction',
      channel,
      status: 'end',
      rows: envelope.rows.length,
      entities: new Set(envelope.rows.map((row) => `${row.entityType}\u0000${row.entityId}`)).size,
      elapsedMs: performance.now() - transactionStart,
    });
    this._emitTelemetry({
      phase: 'checkpoint',
      channel,
      status: 'end',
      rows: envelope.rows.length,
      entities: new Set(envelope.rows.map((row) => `${row.entityType}\u0000${row.entityId}`)).size,
      elapsedMs: performance.now() - start,
    });
  }

  private assertCompatibleWorkingSet(descriptor: WorkingSetDescriptor): void {
    if (this._evicting.has(descriptor.channel)) {
      throw new Error(`Working set channel ${descriptor.channel} is being evicted`);
    }
    if (this.config.channels.includes(descriptor.channel)) {
      throw new Error(`Working set channel ${descriptor.channel} is already configured as a legacy static channel`);
    }
    const conflict = this.workingSets.all().find((entry) =>
      entry.descriptor.id !== descriptor.id
      && entry.descriptor.channel === descriptor.channel
      && (entry.descriptor.tenantId !== descriptor.tenantId
        || entry.descriptor.projectionKey !== descriptor.projectionKey
        || entry.descriptor.projectionRevision !== descriptor.projectionRevision
        || (this.config.checkpoint?.snapshotPack !== undefined
          && entry.descriptor.schemaVersion !== descriptor.schemaVersion)));
    if (conflict) throw new Error(`Working set channel ${descriptor.channel} has a conflicting projection identity`);
  }

  private async _prepareTarget({ channel, descriptor }: PullTarget): Promise<PreparedTarget | undefined> {
    const subscription = descriptor && await this._workingSetGenerations.get(descriptor.id);
    let cursor = await this.db._cursors.get(channel);
    const workingSetGeneration = subscription?.workingSetGeneration;
    if (cursor?.workingSetGeneration !== workingSetGeneration) return undefined;
    const generation = { workingSetGeneration, replicaGeneration: cursor?.replicaGeneration };
    const config = this.config.checkpoint;
    if (!config) return { cursor, generation };
    const projectionKey = descriptor?.projectionKey ?? await this._checkpointProjectionKey(channel, config);
    const projectionRevision = descriptor?.projectionRevision ?? config.expectedProjectionRevision;
    if (isRetiredProjection(cursor, projectionKey, projectionRevision)) return undefined;
    const projectionChanged = cursor?.checkpointProjectionKey !== undefined
      && (cursor.checkpointProjectionKey !== projectionKey
        || (projectionRevision !== undefined && cursor.checkpointProjectionRevision !== projectionRevision));
    if (projectionChanged) {
      await evictCheckpointChannel(this.db, channel, config.replaceEntityTypes, config.metaTable, {
        key: projectionKey, revision: projectionRevision, generation,
      });
      cursor = await this.db._cursors.get(channel);
      if (cursor?.workingSetGeneration !== workingSetGeneration
        || cursor?.checkpointProjectionKey !== projectionKey
        || cursor?.checkpointProjectionRevision !== projectionRevision) return undefined;
      generation.replicaGeneration = cursor.replicaGeneration;
    }
    return {
      cursor, generation, projectionKey, projectionRevision,
      tenantId: descriptor?.tenantId,
      schemaVersion: descriptor?.schemaVersion,
    };
  }

  private async _checkpointProjectionKey(channel: string, config: CheckpointSyncConfig): Promise<string> {
    const value = typeof config.projectionKey === 'function'
      ? await config.projectionKey(channel)
      : config.projectionKey;
    if (!value.trim()) throw new Error(`Checkpoint projection key is blank for channel ${channel}`);
    return value;
  }

  private async _checkpointEtag(
    channel: string,
    projectionKey: string,
    config: CheckpointSyncConfig,
  ): Promise<string | undefined> {
    if (!config.etag) return undefined;
    return typeof config.etag === 'function'
      ? config.etag(channel, projectionKey)
      : config.etag;
  }

  private async _headers(): Promise<Record<string, string>> {
    if (!this.config.authHeaders) return {};
    const start = performance.now();
    this._emitTelemetry({ phase: 'auth', status: 'start' });
    const headers = await this.config.authHeaders();
    this._emitTelemetry({ phase: 'auth', status: 'end', elapsedMs: performance.now() - start });
    return headers;
  }

  private _setStatus(s: SyncStatus): void {
    this._status = s;
    this._statusListeners.forEach((fn) => fn(s));
    if (this._coordinator.isLeader) this._coordinator.broadcastStatus(s);
    if (s === 'idle' || s === 'offline' || s === 'error') {
      this._emitTelemetry({
        phase: 'idle',
        status: 'end',
        terminalState: s,
        budgetMs: this._activeBudgetMs,
      });
    }
  }

  private _emitTelemetry(event: SyncTelemetryEvent): void {
    if (!this.config.onTelemetry) return;
    try {
      this.config.onTelemetry(event);
    } catch (err) {
      console.error('[maayo] onTelemetry callback failed', err);
    }
  }
}

function isStopCancellation(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted || !isAbortError(signal.reason) || signal.reason.message !== 'Sync stopped') {
    return false;
  }
  return error === signal.reason || isAbortError(error);
}

function isAbortError(value: unknown): value is { name: string; message: string } {
  return typeof value === 'object'
    && value !== null
    && (value as { name?: unknown }).name === 'AbortError'
    && typeof (value as { message?: unknown }).message === 'string';
}

function normalizeHardBudget(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('checkpoint.hardBudgetMs must be a positive finite number');
  }
  return Math.floor(value);
}
