import type { Cursor, Mutation } from '@maayo/protocol';
import type { Table } from 'dexie';
import {
  assertReplicaGeneration, DEFAULT_POLICY_META_TABLE, excludeLocalHistory, isReplicaEntityTable,
  normalizeRemoteHistoryLimit, ReplicaChangedError, type CursorRow, type HistoryRow,
  type LwwWinnerRow, type MaayoDatabase, type ReplicaGeneration,
} from './database';
import type { ApplyMutationHook, ApplyOutcome, ApplyResult } from './pull';
import { compareInstants } from './instant';
import {
  applyPolicyMutation,
  POLICY_APPLY_OPTIONS,
  type PolicyApplyHook,
  type PolicyMeta,
} from './policies';

export interface MutationPage {
  channel: string;
  mutations: Mutation[];
  cursor: Cursor;
}

export interface ApplyMutationPageOptions {
  /** @internal */
  checkpointMetaTable?: string;
  /** @internal */
  expectedGeneration?: ReplicaGeneration;
  /** @internal */
  projection?: { key: string; revision?: string };
  softDelete?: boolean;
  applyMutation?: ApplyMutationHook;
  onApplied?: (mutation: Mutation, outcome: ApplyOutcome) => void;
  /** Maximum remote mutation rows retained on-device. Default 500. Local
   * history is never evicted. Set `Infinity` for legacy unbounded retention. */
  remoteHistoryLimit?: number;
}

interface EntityState {
  table: Table<Record<string, unknown>, string>;
  row: Record<string, unknown> | undefined;
  changed: boolean;
  deleted: boolean;
  winner?: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>;
  historicalWinner?: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>;
  meta?: PolicyMeta;
  metaTouched: boolean;
}

const entityKey = (entityType: string, entityId: string): string => `${entityType}\u0000${entityId}`;
const policyMetaKey = (entityType: string, entityId: string): string => `${entityType}:${entityId}`;

/**
 * Apply one remote mutation page through a public, atomic seam. Built-in LWW
 * and hooks created by `policyApply()` prefetch once per table, fold each
 * entity in memory, and persist final rows/meta/history/cursor in bulk.
 * Arbitrary custom hooks remain supported and execute inside the same page
 * transaction because their semantics cannot safely be inferred or batched.
 */
export async function applyMutationPage(
  db: MaayoDatabase,
  page: MutationPage,
  options: ApplyMutationPageOptions = {},
): Promise<ApplyResult> {
  const policyOptions = getPolicyOptions(options.applyMutation);
  const metadataTables = [policyOptions?.metaTable, options.checkpointMetaTable];
  const known = new Map<string, Table<Record<string, unknown>, string>>();
  for (const mutation of page.mutations) {
    if (known.has(mutation.entityType) || !isReplicaEntityTable(mutation.entityType, metadataTables)) continue;
    try {
      known.set(mutation.entityType, db.table(mutation.entityType));
    } catch {
      // Unknown entity types are counted as skipped during the fold.
    }
  }

  const transactionTables: Table[] = [db._history, db._cursors, ...known.values()];
  let metaTable: Table<PolicyMeta, string> | undefined;
  if (policyOptions) {
    metaTable = db.table<PolicyMeta, string>(policyOptions.metaTable ?? DEFAULT_POLICY_META_TABLE);
    transactionTables.push(metaTable);
  }

  const observations: Array<[Mutation, ApplyOutcome]> = [];
  let result: ApplyResult = { applied: 0, skipped: 0 };
  await db.transaction('rw', transactionTables, async () => {
    const cursor = await db._cursors.get(page.channel);
    assertReplicaGeneration(cursor, options.expectedGeneration);
    if (cursor?.checkpointRequired) throw new ReplicaChangedError('Replica requires a checkpoint before replay');
    if (options.applyMutation && !policyOptions) {
      result = await applyCustomPage(db, page, options, observations, cursor, metadataTables);
    } else {
      result = await applyFoldedPage(db, page, options, known, policyOptions, metaTable, observations, cursor);
    }
    if (cursor?.checkpointProjectionKey === undefined && options.projection) {
      await db._cursors.update(page.channel, {
        checkpointProjectionKey: options.projection.key,
        checkpointProjectionRevision: options.projection.revision,
      });
    }
  });

  for (const [mutation, outcome] of observations) options.onApplied?.(mutation, outcome);
  return result;
}

function getPolicyOptions(hook: ApplyMutationHook | undefined) {
  return (hook as PolicyApplyHook | undefined)?.[POLICY_APPLY_OPTIONS];
}

async function applyFoldedPage(
  db: MaayoDatabase,
  page: MutationPage,
  options: ApplyMutationPageOptions,
  tables: Map<string, Table<Record<string, unknown>, string>>,
  policyOptions: ReturnType<typeof getPolicyOptions>,
  metaTable: Table<PolicyMeta, string> | undefined,
  observations: Array<[Mutation, ApplyOutcome]>,
  existingCursor: CursorRow | undefined,
): Promise<ApplyResult> {
  const lwwWinners: Record<string, LwwWinnerRow> = { ...(existingCursor?.lwwWinners ?? {}) };
  const states = new Map<string, EntityState>();
  for (const [entityType, table] of tables) {
    const ids = [...new Set(page.mutations
      .filter((mutation) => mutation.entityType === entityType)
      .map((mutation) => mutation.entityId))];
    const rows = await table.bulkGet(ids);
    ids.forEach((id, index) => {
      const key = entityKey(entityType, id);
      const storedWinner = lwwWinners[key];
      states.set(key, {
        table,
        row: rows[index] as Record<string, unknown> | undefined,
        changed: false,
        deleted: false,
        metaTouched: false,
        winner: storedWinner ? fromStoredWinner(storedWinner) : undefined,
      });
    });
  }

  if (metaTable) {
    const entries = [...states.keys()].map((key) => {
      const [entityType, entityId] = key.split('\u0000');
      return policyMetaKey(entityType, entityId);
    });
    const metas = await metaTable.bulkGet(entries);
    [...states.values()].forEach((state, index) => { state.meta = metas[index]; });
  } else {
    // Audit history can include acknowledgements that did not materialize
    // a row. Only consult it for legacy rows without a recorded winner.
    const pairs = [...states.keys()].filter((key) => !lwwWinners[key]).map((key) => key.split('\u0000'));
    if (pairs.length > 0) {
      const history = await db._history.where('[entityType+entityId]').anyOf(pairs).toArray();
      for (const row of history) {
        if (row.channel && row.channel !== page.channel) continue;
        const state = states.get(entityKey(row.entityType, row.entityId));
        if (!state || (!state.row && row.source === 'local')) continue;
        if (!state.historicalWinner || compareMutation(row, state.historicalWinner) > 0) {
          state.historicalWinner = row;
        }
      }
    }
  }

  const historyRows: HistoryRow[] = [];
  const receivedAt = new Date().toISOString();
  let applied = 0;
  let skipped = 0;

  for (const mutation of page.mutations) {
    const state = states.get(entityKey(mutation.entityType, mutation.entityId));
    let outcome: ApplyOutcome = 'skipped';
    if (state) {
      outcome = policyOptions
        ? foldPolicy(state, mutation, policyOptions.policyFor(mutation.entityType), policyOptions.systemAuthorId ?? 'system')
        : foldLww(state, mutation, options.softDelete === true);
    }
    observations.push([mutation, outcome]);
    if (outcome === 'skipped') {
      skipped += 1;
      continue;
    }
    applied += 1;
    historyRows.push(toHistoryRow(mutation, receivedAt, page.channel));
  }

  for (const [, table] of tables) {
    const owned = [...states.values()].filter((state) => state.table === table && state.changed);
    const puts = owned.filter((state) => !state.deleted && state.row).map((state) => state.row!);
    const deletes = page.mutations
      .filter((mutation) => {
        const state = states.get(entityKey(mutation.entityType, mutation.entityId));
        return state?.table === table && state.changed && state.deleted;
      })
      .map((mutation) => mutation.entityId)
      .filter((id, index, ids) => ids.indexOf(id) === index);
    if (puts.length > 0) await table.bulkPut(puts);
    if (deletes.length > 0) await table.bulkDelete(deletes);
  }
  if (metaTable) {
    const metas = [...states.values()]
      .filter((state) => state.metaTouched && state.meta)
      .map((state) => state.meta!);
    if (metas.length > 0) await metaTable.bulkPut(metas);
  }
  if (!policyOptions) {
    for (const [key, state] of states) {
      if (state.winner) lwwWinners[key] = toStoredWinner(state.winner);
    }
  }
  await persistRemoteHistory(db, page.channel, historyRows, options.remoteHistoryLimit);
  await db._cursors.put({
    ...updatedCursor(existingCursor, page, historyRows),
    lwwWinners: policyOptions ? existingCursor?.lwwWinners : lwwWinners,
  });
  return { applied, skipped };
}

function foldPolicy(
  state: EntityState,
  mutation: Mutation,
  policy: Parameters<typeof applyPolicyMutation>[4],
  systemAuthor: string,
): ApplyOutcome {
  let payload: Record<string, unknown>;
  try {
    payload = mutation.payload ? JSON.parse(mutation.payload) as Record<string, unknown> : {};
  } catch {
    return 'skipped';
  }
  if (mutation.op === 'PATCH' && mutation.authorIdentityId === systemAuthor) {
    state.row = { ...(state.row ?? {}), ...payload, id: mutation.entityId };
    state.changed = true;
    state.deleted = false;
    return 'applied';
  }
  const decision = applyPolicyMutation(state.row, state.meta, mutation, payload, policy);
  state.meta = decision.meta;
  state.metaTouched = true;
  if (decision.action === 'put' && decision.row) {
    state.row = decision.row;
    state.changed = true;
    state.deleted = false;
    return 'applied';
  }
  return 'skipped';
}

function foldLww(state: EntityState, mutation: Mutation, softDelete: boolean): ApplyOutcome {
  const knownWinner = state.winner ?? state.historicalWinner;
  if (mutation.op === 'DELETE' && !softDelete) {
    if (state.row && losesToExisting(state.row, mutation.clientTs, mutation, state.winner, state.historicalWinner)) {
      return 'skipped';
    }
    if (!state.row && knownWinner && compareMutation(mutation, knownWinner) <= 0) {
      return 'skipped';
    }
    state.row = undefined;
    state.changed = true;
    state.deleted = true;
    state.winner = mutation;
    return 'applied';
  }

  let payload: Record<string, unknown> = {};
  if (mutation.op !== 'DELETE') payload = JSON.parse(mutation.payload) as Record<string, unknown>;
  if (state.row) {
    const incomingTs = mutation.op === 'DELETE'
      ? mutation.clientTs
      : String(payload['updatedAt'] ?? mutation.clientTs);
    if (losesToExisting(state.row, incomingTs, mutation, state.winner, state.historicalWinner)) return 'skipped';
  } else if (knownWinner && compareMutation(mutation, knownWinner) <= 0) {
    return 'skipped';
  }

  state.row = mutation.op === 'DELETE'
    ? { id: mutation.entityId, deletedAt: mutation.clientTs }
    : { ...payload, id: mutation.entityId };
  state.changed = true;
  state.deleted = false;
  state.winner = mutation;
  return 'applied';
}

function losesToExisting(
  row: Record<string, unknown>,
  incomingTs: string,
  mutation: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>,
  winner: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> | undefined,
  historicalWinner: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> | undefined,
): boolean {
  const existingTs = String(row['updatedAt'] ?? row['deletedAt'] ?? winner?.clientTs ?? '');
  const timeOrder = compareInstants(incomingTs, existingTs);
  if (timeOrder < 0) return true;
  const tieBreaker = winner ?? historicalWinner;
  return timeOrder === 0 && Boolean(tieBreaker && compareMutation(mutation, tieBreaker) <= 0);
}

async function applyCustomPage(
  db: MaayoDatabase,
  page: MutationPage,
  options: ApplyMutationPageOptions,
  observations: Array<[Mutation, ApplyOutcome]>,
  existingCursor: CursorRow | undefined,
  metadataTables: readonly (string | undefined)[],
): Promise<ApplyResult> {
  const lwwWinners: Record<string, LwwWinnerRow> = { ...(existingCursor?.lwwWinners ?? {}) };
  let applied = 0;
  let skipped = 0;
  const historyRows: HistoryRow[] = [];
  const receivedAt = new Date().toISOString();
  for (const mutation of page.mutations) {
    if (!isReplicaEntityTable(mutation.entityType, metadataTables)) {
      observations.push([mutation, 'skipped']);
      skipped += 1;
      continue;
    }
    const key = entityKey(mutation.entityType, mutation.entityId);
    const stored = lwwWinners[key];
    let winner = stored ? fromStoredWinner(stored) : undefined;
    const outcome = await options.applyMutation!(db, mutation, async () => {
      const delegated = await applyDefaultOne(db, page.channel, mutation, options.softDelete === true, winner);
      if (delegated === 'applied') winner = mutation;
      return delegated;
    });
    observations.push([mutation, outcome]);
    if (outcome === 'skipped') skipped += 1;
    else {
      applied += 1;
      historyRows.push(toHistoryRow(mutation, receivedAt, page.channel));
    }
    if (winner) lwwWinners[key] = toStoredWinner(winner);
  }
  await persistRemoteHistory(db, page.channel, historyRows, options.remoteHistoryLimit);
  await db._cursors.put({ ...updatedCursor(existingCursor, page, historyRows), lwwWinners });
  return { applied, skipped };
}

function updatedCursor(
  existing: CursorRow | undefined,
  page: MutationPage,
  applied: HistoryRow[],
): CursorRow {
  const cursor = page.mutations.length === 0 && !page.cursor.lastMutationId && existing
    ? { lastMutationId: existing.lastMutationId, lastReceivedAt: existing.lastReceivedAt }
    : page.cursor;
  return {
    ...existing,
    channel: page.channel,
    ...cursor,
    ...(existing?.checkpointRows && {
      checkpointRows: [...new Set([
        ...existing.checkpointRows,
        ...applied.map(({ entityType, entityId }) => JSON.stringify([entityType, entityId])),
      ])],
    }),
  };
}

async function applyDefaultOne(
  db: MaayoDatabase,
  channel: string,
  mutation: Mutation,
  softDelete: boolean,
  winner: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> | undefined,
): Promise<ApplyOutcome> {
  let table: Table<Record<string, unknown>, string>;
  try { table = db.table(mutation.entityType); } catch { return 'skipped'; }
  const existing = await table.get(mutation.entityId);
  const historicalWinner = winner ? undefined : await findHistoricalWinner(db, channel, mutation, existing !== undefined);
  const knownWinner = winner ?? historicalWinner;
  if (mutation.op === 'DELETE' && !softDelete) {
    if (existing && losesToExisting(existing, mutation.clientTs, mutation, winner, historicalWinner)) return 'skipped';
    if (!existing && knownWinner && compareMutation(mutation, knownWinner) <= 0) return 'skipped';
    await table.delete(mutation.entityId);
    return 'applied';
  }
  const payload = mutation.op === 'DELETE' ? {} : JSON.parse(mutation.payload) as Record<string, unknown>;
  if (existing) {
    const incomingTs = mutation.op === 'DELETE' ? mutation.clientTs : String(payload['updatedAt'] ?? mutation.clientTs);
    if (losesToExisting(existing, incomingTs, mutation, winner, historicalWinner)) return 'skipped';
  } else if (knownWinner && compareMutation(mutation, knownWinner) <= 0) {
    return 'skipped';
  }
  await table.put(mutation.op === 'DELETE'
    ? { id: mutation.entityId, deletedAt: mutation.clientTs }
    : { ...payload, id: mutation.entityId });
  return 'applied';
}

async function findHistoricalWinner(
  db: MaayoDatabase,
  channel: string,
  mutation: Mutation,
  hasMaterializedRow: boolean,
): Promise<Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> | undefined> {
  let winner: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> | undefined;
  const history = await db._history
    .where('[entityType+entityId]')
    .equals([mutation.entityType, mutation.entityId])
    .toArray();
  for (const row of history) {
    if (row.channel && row.channel !== channel) continue;
    if (!hasMaterializedRow && row.source === 'local') continue;
    if (!winner || compareMutation(row, winner) > 0) winner = row;
  }
  return winner;
}

function toHistoryRow(mutation: Mutation, receivedAt: string, channel: string): HistoryRow {
  return { ...mutation, channel, receivedAt, source: 'remote' };
}

async function persistRemoteHistory(
  db: MaayoDatabase,
  channel: string,
  incoming: HistoryRow[],
  requestedLimit: number | undefined,
): Promise<void> {
  const limit = normalizeRemoteHistoryLimit(requestedLimit);
  if (limit === Infinity) {
    if (incoming.length > 0) {
      const existing = await db._history.bulkGet(incoming.map((row) => row.id));
      const remote = excludeLocalHistory(incoming, existing);
      if (remote.length > 0) await db._history.bulkPut(remote);
    }
    return;
  }
  const recorded = await db._history.toArray();
  const remote = excludeLocalHistory(incoming, recorded);
  const incomingIds = new Set(remote.map((row) => row.id));
  const existing = recorded.filter((row) =>
    row.source === 'remote'
    && row.channel === channel
    && !incomingIds.has(row.id));
  const combined = [...existing, ...remote];
  const kept = limit === 0 ? [] : combined.slice(-limit);
  const keptIds = new Set(kept.map((row) => row.id));
  const deleteIds = combined.filter((row) => !keptIds.has(row.id)).map((row) => row.id);
  const incomingKept = remote.filter((row) => keptIds.has(row.id));
  if (deleteIds.length > 0) await db._history.bulkDelete(deleteIds);
  if (incomingKept.length > 0) await db._history.bulkPut(incomingKept);
}

function fromStoredWinner(winner: LwwWinnerRow): Pick<Mutation, 'clientTs' | 'deviceId' | 'id'> {
  return { clientTs: winner.clientTs, deviceId: winner.deviceId, id: winner.mutationId };
}

function toStoredWinner(winner: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>): LwwWinnerRow {
  return { clientTs: winner.clientTs, deviceId: winner.deviceId, mutationId: winner.id };
}

function compareMutation(
  a: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>,
  b: Pick<Mutation, 'clientTs' | 'deviceId' | 'id'>,
): number {
  const timeOrder = compareInstants(a.clientTs, b.clientTs);
  if (timeOrder !== 0) return timeOrder;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}
