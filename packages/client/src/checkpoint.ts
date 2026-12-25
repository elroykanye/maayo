import { canonicalJson, isCheckpointProtocolVersion, CHECKPOINT_PROTOCOL_VERSION } from '@maayo/protocol';
import type {
  CheckpointEnvelope as ProtocolCheckpointEnvelope,
  CheckpointMaterializedRow,
  CheckpointMergeMetadata,
  CheckpointProtocolVersion,
  Cursor,
  Mutation,
} from '@maayo/protocol';
import type { Table, Transaction } from 'dexie';
import {
  assertNotInternalStore, assertReplicaGeneration, excludeLocalHistory, isReplicaEntityTable,
  isRetiredProjection, normalizeRemoteHistoryLimit, readReplicaGeneration, ReplicaChangedError,
  type CursorRow, type HistoryRow, type LwwWinnerRow, type MaayoDatabase, type ReplicaGeneration,
} from './database';

export { CHECKPOINT_PROTOCOL_VERSION };

export type CheckpointRow = CheckpointMaterializedRow;
export type CheckpointEnvelope = ProtocolCheckpointEnvelope & {
  /** Optional recent audit tail. Authoritative older history remains remote. */
  remoteHistory?: Mutation[];
};

export interface CheckpointInstallOptions {
  /** @internal */
  expectedGeneration?: ReplicaGeneration;
  /** Cancel the install and roll back an unfinished activation. */
  signal?: AbortSignal;
  expectedChannel: string;
  expectedProjectionKey: string;
  expectedProjectionRevision?: string;
  /** Pin the version of regular checkpoint responses. Snapshot packs negotiate separately. */
  supportedProtocolVersion?: CheckpointProtocolVersion;
  supportedSchemaVersion: string;
  /** Entity tables whose prior checkpoint materialization is replaced. */
  replaceEntityTypes: readonly string[];
  /** Consumer-declared policy metadata table. Omit when policies need no metadata. */
  metaTable?: string;
  /** Maximum remote audit entries retained locally. Default 500. */
  remoteHistoryLimit?: number;
}

export interface VerifiedCheckpointHeader {
  protocolVersion: CheckpointProtocolVersion;
  schemaVersion: string;
  channel: string;
  projectionKey: string;
  projectionRevision: string;
  throughCursor: Cursor;
}

export interface VerifiedCheckpointChunk {
  rows: readonly CheckpointRow[];
  mergeMetadata: readonly CheckpointMergeMetadata[];
}

export type VerifiedCheckpointInstallPhase = 'plan' | 'delete' | 'write' | 'metadata' | 'history' | 'cursor' | 'commit';
export interface VerifiedCheckpointInstallMetric {
  phase: VerifiedCheckpointInstallPhase;
  durationMs: number;
}

/** Stable checksum input shared by checkpoint producers and clients. */
export async function computeCheckpointChecksum(value: Omit<CheckpointEnvelope, 'integrity'> | CheckpointEnvelope): Promise<string> {
  const unsigned = 'integrity' in value
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'integrity'))
    : value;
  const bytes = new TextEncoder().encode(canonicalJson(unsigned, value.protocolVersion));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Validate and atomically replace a channel checkpoint. The transaction never
 * includes `_outbox`, so pending, retrying, and quarantined local mutations are
 * preserved byte-for-byte.
 */
export async function installCheckpoint(
  db: MaayoDatabase,
  envelope: CheckpointEnvelope,
  options: CheckpointInstallOptions,
): Promise<void> {
  options.signal?.throwIfAborted();
  const expectedGeneration = options.expectedGeneration ?? await readReplicaGeneration(db, options.expectedChannel);
  await validateCheckpoint(envelope, options);

  await installCheckpointChunksCore(db, envelope, [{
    rows: envelope.rows,
    mergeMetadata: envelope.mergeMetadata,
  }], { ...options, expectedGeneration }, envelope.remoteHistory);
}

/**
 * Activate chunks whose manifest and content digests were already verified by
 * the snapshot-pack protocol. This avoids rebuilding and hashing a second
 * monolithic checkpoint while retaining one IndexedDB transaction for the
 * complete generation swap.
 */
export async function installVerifiedCheckpointChunks(
  db: MaayoDatabase,
  header: VerifiedCheckpointHeader,
  chunks: readonly VerifiedCheckpointChunk[],
  options: CheckpointInstallOptions,
): Promise<VerifiedCheckpointInstallMetric[]> {
  validateCheckpointHeader(header, options);
  return installCheckpointChunksCore(db, header, chunks, options);
}

async function installCheckpointChunksCore(
  db: MaayoDatabase,
  header: VerifiedCheckpointHeader,
  chunks: readonly VerifiedCheckpointChunk[],
  options: CheckpointInstallOptions,
  remoteHistory?: readonly Mutation[],
): Promise<VerifiedCheckpointInstallMetric[]> {
  const metrics: VerifiedCheckpointInstallMetric[] = [];
  let phaseStarted = nowMs();

  validateCheckpointTables(options.replaceEntityTypes, options.metaTable);
  const replaceEntityTypes = new Set(options.replaceEntityTypes);
  const incomingOwnedRows: string[] = [];
  const incomingEntityTypes = new Set<string>();
  for (const chunk of chunks) {
    for (const metadata of chunk.mergeMetadata) {
      if (!replaceEntityTypes.has(metadata.entityType)) {
        throw new Error(`Checkpoint metadata type is not configured for replacement: ${metadata.entityType}`);
      }
    }
    for (const row of chunk.rows) {
      if (!replaceEntityTypes.has(row.entityType)) {
        throw new Error(`Checkpoint entity type is not configured for replacement: ${row.entityType}`);
      }
      incomingEntityTypes.add(row.entityType);
      incomingOwnedRows.push(checkpointEntityKey(row.entityType, row.entityId));
    }
  }

  const tables = new Map<string, Table<Record<string, unknown>, string>>();
  for (const entityType of new Set([...options.replaceEntityTypes, ...incomingEntityTypes])) {
    try {
      tables.set(entityType, db.table(entityType));
    } catch {
      if (incomingEntityTypes.has(entityType)) {
        throw new Error(`Checkpoint references unknown entity type: ${entityType}`);
      }
    }
  }
  const metaTable = options.metaTable
    ? db.table<Record<string, unknown>, string>(options.metaTable)
    : undefined;
  const transactionTables: Table[] = [db._cursors, db._history, ...tables.values()];
  if (metaTable) transactionTables.push(metaTable);
  metrics.push({ phase: 'plan', durationMs: nowMs() - phaseStarted });

  const commitStarted = nowMs();
  const { signal } = options;
  let activeTransaction: Transaction | undefined;
  let abortedTransaction = false;
  const abort = () => {
    if (!activeTransaction?.active) return;
    try {
      activeTransaction.idbtrans.abort();
      abortedTransaction = true;
    } catch (error) {
      // IndexedDB may have committed before Dexie receives its completion event.
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
    }
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  const activation = db.transaction('rw', transactionTables, async (transaction) => {
    activeTransaction = transaction;
    signal?.throwIfAborted();
    const currentCursor = await db._cursors.get(header.channel);
    assertReplicaGeneration(currentCursor, options.expectedGeneration);
    if (isRetiredProjection(currentCursor, header.projectionKey, header.projectionRevision)) {
      throw new ReplicaChangedError('Checkpoint projection was retired');
    }
    if (currentCursor?.checkpointRequired) {
      validateCheckpointHeader(header, {
        ...options,
        expectedProjectionKey: currentCursor.checkpointProjectionKey ?? options.expectedProjectionKey,
        expectedProjectionRevision: currentCursor.checkpointProjectionRevision,
      });
    }
    const otherCursors = (await db._cursors.toArray()).filter((cursor) => cursor.channel !== header.channel);
    await assertTrackedChannelIsolation(
      currentCursor, otherCursors, replaceEntityTypes, tables, chunks,
    );
    const clearWholeTables = !currentCursor?.checkpointRows && !otherCursors.some(hasMaterializedState);
    const previousOwnedRows = currentCursor?.checkpointRows ?? [];

    phaseStarted = nowMs();
    if (clearWholeTables) {
      for (const [entityType, table] of tables) {
        if (!replaceEntityTypes.has(entityType)) continue;
        await table.clear();
      }
    } else {
      await deleteOwnedRows(
        tables,
        previousOwnedRows,
        replaceEntityTypes,
        new Set(otherCursors.flatMap((cursor) => cursor.checkpointRows ?? [])),
      );
    }
    metrics.push({ phase: 'delete', durationMs: nowMs() - phaseStarted });

    phaseStarted = nowMs();
    for (const chunk of chunks) {
      const rowsByType = new Map<string, Record<string, unknown>[]>();
      for (const row of chunk.rows) {
        const rows = rowsByType.get(row.entityType) ?? [];
        rows.push(normalizeRow(row));
        rowsByType.set(row.entityType, rows);
      }
      for (const [entityType, rows] of rowsByType) {
        const table = tables.get(entityType);
        if (table && rows.length > 0) await table.bulkPut(rows);
      }
    }
    metrics.push({ phase: 'write', durationMs: nowMs() - phaseStarted });

    phaseStarted = nowMs();
    if (metaTable) {
      const otherOwnedRows = new Set(otherCursors.flatMap((cursor) => cursor.checkpointRows ?? []));
      const existingMetaKeys = clearWholeTables
        ? await metadataKeysForTables(db, metaTable, replaceEntityTypes)
        : previousOwnedRows
            .filter((key) => !otherOwnedRows.has(key))
            .map(parseCheckpointEntityKey)
            .filter(([entityType]) => replaceEntityTypes.has(entityType))
            .map(([entityType, entityId]) => `${entityType}:${entityId}`);
      if (existingMetaKeys.length > 0) await metaTable.bulkDelete(existingMetaKeys);
      for (const chunk of chunks) {
        const metadata = chunk.mergeMetadata.map(normalizeMergeMetadata);
        if (metadata.length > 0) await metaTable.bulkPut(metadata);
      }
    }
    metrics.push({ phase: 'metadata', durationMs: nowMs() - phaseStarted });

    phaseStarted = nowMs();
    await replaceRemoteHistory(db, header.channel, remoteHistory, options.remoteHistoryLimit);
    metrics.push({ phase: 'history', durationMs: nowMs() - phaseStarted });
    phaseStarted = nowMs();
    const lwwWinners = metaTable
      ? undefined
      : nextLwwWinners(currentCursor, previousOwnedRows, replaceEntityTypes, chunks);
    const retainedOwnedRows = previousOwnedRows.filter((key) => {
      const [entityType] = parseCheckpointEntityKey(key);
      return !replaceEntityTypes.has(entityType);
    });
    await db._cursors.put({
      channel: header.channel,
      ...header.throughCursor,
      checkpointRows: [...retainedOwnedRows, ...incomingOwnedRows],
      checkpointProjectionKey: header.projectionKey,
      checkpointProjectionRevision: header.projectionRevision,
      retiredCheckpointProjections: currentCursor?.retiredCheckpointProjections,
      checkpointOwnershipComplete: clearWholeTables || currentCursor?.checkpointOwnershipComplete,
      workingSetGeneration: currentCursor?.workingSetGeneration,
      replicaGeneration: currentCursor?.replicaGeneration,
      lwwWinners,
    });
    metrics.push({ phase: 'cursor', durationMs: nowMs() - phaseStarted });
  });
  try {
    await activation;
  } catch (error) {
    if (abortedTransaction) signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  metrics.push({ phase: 'commit', durationMs: nowMs() - commitStarted });
  return metrics;
}

function nowMs(): number {
  return globalThis.performance?.now() ?? Date.now();
}

export function validateCheckpointTables(
  entityTypes: readonly string[],
  metaTable: string | undefined,
  policyMetaTable?: string,
): void {
  if (metaTable !== undefined) assertNotInternalStore(metaTable);
  for (const entityType of entityTypes) {
    if (!isReplicaEntityTable(entityType, [metaTable, policyMetaTable])) {
      throw new Error(`Cannot configure ${entityType} as a replica entity table`);
    }
  }
}

/** Remove a working set or reset a changed authorization projection, preserving the local outbox. */
export async function evictCheckpointChannel(
  db: MaayoDatabase,
  channel: string,
  replaceEntityTypes: readonly string[],
  metaTableName?: string,
  projectionChange?: { key: string; revision?: string; generation: ReplicaGeneration },
): Promise<void> {
  validateCheckpointTables(replaceEntityTypes, metaTableName);
  const tables = new Map<string, Table<Record<string, unknown>, string>>();
  for (const entityType of replaceEntityTypes) tables.set(entityType, db.table(entityType));
  const metaTable = metaTableName
    ? db.table<Record<string, unknown>, string>(metaTableName)
    : undefined;
  const transactionTables: Table[] = [db._cursors, db._history, ...tables.values()];
  if (metaTable) transactionTables.push(metaTable);
  await db.transaction('rw', transactionTables, async () => {
    const cursor = await db._cursors.get(channel);
    if (projectionChange) {
      assertReplicaGeneration(cursor, projectionChange.generation);
      if (isRetiredProjection(cursor, projectionChange.key, projectionChange.revision)) {
        throw new ReplicaChangedError('Checkpoint projection was retired');
      }
    }
    const otherCursors = (await db._cursors.toArray()).filter((item) => item.channel !== channel);
    const remoteHistory = await db._history.filter((row) => row.source === 'remote').toArray();
    const replicaGeneration = crypto.randomUUID();
    const rebuild = projectionChange !== undefined || (cursor !== undefined && !cursor.checkpointOwnershipComplete
      && (hasMaterializedState(cursor) || cursor.checkpointProjectionKey !== undefined))
      || otherCursors.some((row) => !row.checkpointOwnershipComplete
        && (hasMaterializedState(row) || row.checkpointProjectionKey !== undefined));
    if (rebuild) {
      // A shared row can contain a value written by the prior projection. Legacy
      // ownership and bounded history can also miss rows entirely.
      for (const table of tables.values()) await table.clear();
      if (metaTable) {
        const keys = await metadataKeysForTables(db, metaTable, new Set(replaceEntityTypes));
        if (keys.length > 0) await metaTable.bulkDelete(keys);
      }
      await db._history.bulkDelete(remoteHistory.map((row) => row.id));
      await db._cursors.bulkPut(otherCursors.map((row) => ({
        ...row,
        lastMutationId: null,
        lastReceivedAt: null,
        checkpointRows: [],
        checkpointOwnershipComplete: true,
        lwwWinners: undefined,
        replicaGeneration,
      })));
    } else if (cursor) {
      const ownedRows = evictionKeys(cursor, remoteHistory);
      const protectedRows = new Set(otherCursors.flatMap((item) => evictionKeys(item, remoteHistory)));
      await deleteOwnedRows(tables, ownedRows, new Set(replaceEntityTypes), protectedRows);
      if (metaTable) {
        const metaKeys = ownedRows
          .filter((key) => !protectedRows.has(key))
          .map(parseCheckpointEntityKey)
          .filter(([entityType]) => tables.has(entityType))
          .map(([entityType, entityId]) => `${entityType}:${entityId}`);
        if (metaKeys.length > 0) await metaTable.bulkDelete(metaKeys);
      }
      const remoteHistoryIds = remoteHistory
        .filter((row) => row.channel === channel)
        .map((row) => row.id);
      if (remoteHistoryIds.length > 0) await db._history.bulkDelete(remoteHistoryIds);
    }
    const retiredCheckpointProjections = [...(cursor?.retiredCheckpointProjections ?? [])];
    if (projectionChange && cursor?.checkpointProjectionKey !== undefined) {
      retiredCheckpointProjections.push({
        key: cursor.checkpointProjectionKey, revision: cursor.checkpointProjectionRevision,
      });
    }
    await db._cursors.put({
      channel,
      lastMutationId: null,
      lastReceivedAt: null,
      checkpointRows: [],
      checkpointProjectionKey: projectionChange ? projectionChange.key : cursor?.checkpointProjectionKey,
      checkpointProjectionRevision: projectionChange ? projectionChange.revision : cursor?.checkpointProjectionRevision,
      retiredCheckpointProjections,
      checkpointRequired: Boolean(projectionChange || cursor?.checkpointRequired),
      checkpointOwnershipComplete: Boolean(rebuild || cursor?.checkpointOwnershipComplete || !cursor),
      workingSetGeneration: projectionChange ? cursor?.workingSetGeneration : replicaGeneration,
      replicaGeneration,
    });
  });
}

function evictionKeys(cursor: CursorRow, history: readonly HistoryRow[]): string[] {
  const keys = new Set(cursor.checkpointRows);
  // Older clients did not add tail-created rows to checkpointRows.
  for (const key of Object.keys(cursor.lwwWinners ?? {})) {
    const delimiter = key.indexOf('\u0000');
    if (delimiter !== -1) keys.add(checkpointEntityKey(key.slice(0, delimiter), key.slice(delimiter + 1)));
  }
  for (const row of history) {
    if (row.channel === cursor.channel) keys.add(checkpointEntityKey(row.entityType, row.entityId));
  }
  return [...keys];
}

async function validateCheckpoint(
  envelope: CheckpointEnvelope,
  options: CheckpointInstallOptions,
): Promise<void> {
  if (!isValidCheckpointEnvelope(envelope)) throw new Error('Invalid checkpoint envelope');
  validateCheckpointHeader(envelope, options);
  if (envelope.integrity.algorithm !== 'sha-256') throw new Error('Unsupported checkpoint checksum algorithm');
  const actual = await computeCheckpointChecksum(envelope);
  if (!constantTimeEqual(actual, envelope.integrity.checksum.toLowerCase())) {
    throw new Error('Checkpoint checksum mismatch');
  }
}

function validateCheckpointHeader(
  header: VerifiedCheckpointHeader,
  options: CheckpointInstallOptions,
): void {
  if (header.channel !== options.expectedChannel) throw new Error('Checkpoint channel mismatch');
  if (header.projectionKey !== options.expectedProjectionKey) throw new Error('Checkpoint projection key mismatch');
  if (options.expectedProjectionRevision !== undefined
    && header.projectionRevision !== options.expectedProjectionRevision) {
    throw new Error('Checkpoint projection revision mismatch');
  }
  if (!isCheckpointProtocolVersion(header.protocolVersion)
    || (options.supportedProtocolVersion !== undefined && header.protocolVersion !== options.supportedProtocolVersion)) {
    throw new Error('Unsupported checkpoint protocol version');
  }
  if (header.schemaVersion !== options.supportedSchemaVersion) throw new Error('Unsupported checkpoint schema version');
  if (!isCursor(header.throughCursor)) throw new Error('Invalid checkpoint cursor');
}

function normalizeRow(row: CheckpointRow): Record<string, unknown> {
  return { ...row.payload, id: row.entityId };
}

async function metadataKeysForTables(
  db: MaayoDatabase,
  table: Table<Record<string, unknown>, string>,
  entityTypes: ReadonlySet<string>,
): Promise<string[]> {
  const replaced = [...entityTypes].map((name) => `${name}:`);
  const protectedPrefixes = db.tables
    .map(({ name }) => name)
    .filter((name) => !entityTypes.has(name) && isReplicaEntityTable(name, [table.name]))
    .map((name) => `${name}:`);
  const keys = await table.toCollection().primaryKeys();
  return keys.filter((key) => typeof key === 'string'
    && replaced.some((prefix) => key.startsWith(prefix))
    && !protectedPrefixes.some((prefix) => key.startsWith(prefix)));
}

function normalizeMergeMetadata(item: CheckpointMergeMetadata): Record<string, unknown> {
  return {
    ...item.value,
    key: `${item.entityType}:${item.entityId}`,
  };
}

function checkpointEntityKey(entityType: string, entityId: string): string {
  return JSON.stringify([entityType, entityId]);
}

function parseCheckpointEntityKey(key: string): [string, string] {
  const value = JSON.parse(key) as unknown;
  if (!Array.isArray(value) || value.length !== 2
    || typeof value[0] !== 'string' || typeof value[1] !== 'string') {
    throw new Error('Invalid stored checkpoint ownership key');
  }
  return [value[0], value[1]];
}

function hasMaterializedState(cursor: CursorRow): boolean {
  return Boolean(cursor.checkpointRows?.length || cursor.lastMutationId || cursor.lastReceivedAt);
}

async function assertTrackedChannelIsolation(
  currentCursor: CursorRow | undefined,
  otherCursors: CursorRow[],
  replaceEntityTypes: Set<string>,
  tables: Map<string, Table<Record<string, unknown>, string>>,
  chunks: readonly VerifiedCheckpointChunk[],
): Promise<void> {
  const untracked = otherCursors.find((cursor) =>
    hasMaterializedState(cursor) && cursor.checkpointRows === undefined);
  if (untracked) {
    throw new Error(
      `Cannot safely install checkpoint beside untracked channel ${untracked.channel}; use a separate database or re-clone channels`,
    );
  }
  if (currentCursor && hasMaterializedState(currentCursor)
    && currentCursor.checkpointRows === undefined && otherCursors.some(hasMaterializedState)) {
    throw new Error('Cannot safely replace an untracked channel in a shared checkpoint database');
  }

  const otherOwners = new Map<string, string>();
  for (const cursor of otherCursors) {
    for (const key of cursor.checkpointRows ?? []) {
      const [entityType] = parseCheckpointEntityKey(key);
      if (replaceEntityTypes.has(entityType)) otherOwners.set(key, cursor.channel);
    }
  }
  for (const chunk of chunks) {
    for (const incoming of chunk.rows) {
      const key = checkpointEntityKey(incoming.entityType, incoming.entityId);
      const owner = otherOwners.get(key);
      if (owner) {
        const existing = await tables.get(incoming.entityType)?.get(incoming.entityId);
        if (canonicalJson(existing, 2) !== canonicalJson(normalizeRow(incoming), 2)) {
          throw new Error(`Checkpoint row ${incoming.entityType}/${incoming.entityId} conflicts with channel ${owner}`);
        }
      }
    }
  }
}

async function deleteOwnedRows(
  tables: Map<string, Table<Record<string, unknown>, string>>,
  ownedRows: string[],
  replaceEntityTypes: Set<string>,
  protectedRows: Set<string>,
): Promise<void> {
  const idsByType = new Map<string, string[]>();
  for (const key of ownedRows) {
    if (protectedRows.has(key)) continue;
    const [entityType, entityId] = parseCheckpointEntityKey(key);
    if (!replaceEntityTypes.has(entityType)) continue;
    const ids = idsByType.get(entityType) ?? [];
    ids.push(entityId);
    idsByType.set(entityType, ids);
  }
  for (const [entityType, ids] of idsByType) {
    const table = tables.get(entityType);
    if (table && ids.length > 0) await table.bulkDelete(ids);
  }
}

function nextLwwWinners(
  currentCursor: CursorRow | undefined,
  previousOwnedRows: string[],
  replaceEntityTypes: Set<string>,
  chunks: readonly VerifiedCheckpointChunk[],
): Record<string, LwwWinnerRow> {
  const winners = { ...(currentCursor?.lwwWinners ?? {}) };
  for (const key of previousOwnedRows) {
    const [entityType, entityId] = parseCheckpointEntityKey(key);
    if (replaceEntityTypes.has(entityType)) delete winners[`${entityType}\u0000${entityId}`];
  }
  for (const chunk of chunks) {
    for (const metadata of chunk.mergeMetadata) {
      const value = metadata.value;
      if (value['policy'] !== 'LWW'
        || typeof value['clientTs'] !== 'string'
        || typeof value['deviceId'] !== 'string'
        || typeof value['mutationId'] !== 'string') continue;
      winners[`${metadata.entityType}\u0000${metadata.entityId}`] = {
        clientTs: value['clientTs'],
        deviceId: value['deviceId'],
        mutationId: value['mutationId'],
      };
    }
  }
  return winners;
}

async function replaceRemoteHistory(
  db: MaayoDatabase,
  channel: string,
  remoteHistory: readonly Mutation[] | undefined,
  requestedLimit: number | undefined,
): Promise<void> {
  const all = await db._history.toArray();
  const remoteIds = all
    .filter((row) => row.source === 'remote' && row.channel === channel)
    .map((row) => row.id);
  if (remoteIds.length > 0) await db._history.bulkDelete(remoteIds);
  const limit = normalizeRemoteHistoryLimit(requestedLimit);
  if (limit === 0) return;
  const mutations = excludeLocalHistory(remoteHistory ?? [], all).slice(-limit);
  const receivedAt = new Date().toISOString();
  const rows: HistoryRow[] = mutations.map((mutation) => ({ ...mutation, channel, receivedAt, source: 'remote' }));
  if (rows.length > 0) await db._history.bulkPut(rows);
}

function constantTimeEqual(first: string, second: string): boolean {
  if (first.length !== second.length) return false;
  let mismatch = 0;
  for (let index = 0; index < first.length; index += 1) {
    mismatch |= first.charCodeAt(index) ^ second.charCodeAt(index);
  }
  return mismatch === 0;
}

function isValidCheckpointEnvelope(value: unknown): value is CheckpointEnvelope {
  if (!isRecord(value)) return false;
  if (!isCheckpointProtocolVersion(value.protocolVersion)) return false;
  if (!isNonEmptyString(value.schemaVersion)
    || !isNonEmptyString(value.channel)
    || !isNonEmptyString(value.projectionKey)
    || !isNonEmptyString(value.projectionRevision)) return false;
  if (!isCursor(value.throughCursor)) return false;
  if (!Array.isArray(value.rows) || !value.rows.every(isCheckpointRow)) return false;
  if (!Array.isArray(value.mergeMetadata) || !value.mergeMetadata.every(isCheckpointMetadata)) return false;
  if (!isRecord(value.integrity)
    || value.integrity['algorithm'] !== 'sha-256'
    || value.integrity['scope'] !== 'rows-and-merge-metadata'
    || !isNonEmptyString(value.integrity['checksum'])) return false;
  return hasUniqueEntityKeys(value.rows) && hasUniqueEntityKeys(value.mergeMetadata);
}

function hasUniqueEntityKeys(rows: Array<{ entityType: string; entityId: string }>): boolean {
  const keys = new Set<string>();
  for (const row of rows) {
    const key = checkpointEntityKey(row.entityType, row.entityId);
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

function isCheckpointRow(value: unknown): value is CheckpointMaterializedRow {
  return isRecord(value)
    && isNonEmptyString(value['entityType'])
    && isNonEmptyString(value['entityId'])
    && isJsonObject(value['payload']);
}

function isCheckpointMetadata(value: unknown): value is CheckpointMergeMetadata {
  return isRecord(value)
    && isNonEmptyString(value['entityType'])
    && isNonEmptyString(value['entityId'])
    && isJsonObject(value['value']);
}

function isCursor(value: unknown): value is Cursor {
  if (!isRecord(value)) return false;
  const id = value['lastMutationId'];
  const receivedAt = value['lastReceivedAt'];
  if (id === null && receivedAt === null) return true;
  return isNonEmptyString(id)
    && isNonEmptyString(receivedAt)
    && !Number.isNaN(Date.parse(receivedAt));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
