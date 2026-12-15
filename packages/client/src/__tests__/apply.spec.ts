import { describe, it, expect, beforeEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { openDatabase } from '../database';
import type { MaayoDatabase } from '../database';
import { pull, type ApplyMutationHook, type PullOptions } from '../pull';
import { policyApply } from '../policies';

let db: MaayoDatabase;

function makeMutation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mut-1',
    channel: 'org:1',
    entityType: 'student',
    entityId: 'stu-abc',
    op: 'CREATE' as const,
    payload: JSON.stringify({ name: 'Ada' }),
    authorIdentityId: 'user-1',
    deviceId: 'dev-1',
    clientTs: '2026-01-01T00:00:00.000Z',
    parentIds: [],
    ...overrides,
  };
}

beforeEach(() => {
  db = openDatabase(`test-apply-${Math.random()}`, { student: 'id, name' });
});

async function callPull(mutations: ReturnType<typeof makeMutation>[], opts: Partial<PullOptions> = {}) {
  (globalThis as Record<string, unknown>).fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      channel: 'org:1',
      mutations,
      hasMore: false,
      cursor: { lastReceivedAt: new Date().toISOString() },
    }),
  } as Response);
  return pull(db, { baseUrl: 'http://test', channel: 'org:1', ...opts });
}

describe('deterministic LWW tie-break', () => {
  const ts = '2026-03-01T00:00:00.000Z';

  function writeFrom(deviceId: string, id: string, name: string) {
    return makeMutation({
      id,
      deviceId,
      op: 'UPDATE' as const,
      clientTs: ts,
      payload: JSON.stringify({ name, updatedAt: ts }),
    });
  }

  it('equal timestamps converge to the SAME winner in both arrival orders', async () => {
    const fromA = writeFrom('dev-A', 'mut-a', 'FromA');
    const fromB = writeFrom('dev-B', 'mut-b', 'FromB');

    // Replica 1 receives A then B…
    await callPull([fromA, fromB]);
    const row1 = await db.table('student').get('stu-abc');

    // …replica 2 receives B then A.
    const db2 = openDatabase(`test-apply-${Math.random()}`, { student: 'id, name' });
    const saved = db;
    db = db2;
    await callPull([fromB, fromA]);
    const row2 = await db2.table('student').get('stu-abc');
    db = saved;

    // The OLD `existingTs >= incomingTs` rule made this first-arrival-wins:
    // row1 'FromB', row2 'FromA' — two replicas, two states. The (deviceId, id)
    // tie-break lands both on dev-B's write.
    expect(row1.name).toBe('FromB');
    expect(row2.name).toBe('FromB');
  });

  it('a strictly newer timestamp still wins outright (no history lookup needed)', async () => {
    await callPull([
      makeMutation({ id: 'm-old', payload: JSON.stringify({ name: 'Old', updatedAt: '2026-01-01T00:00:00.000Z' }) }),
      makeMutation({ id: 'm-new', op: 'UPDATE', clientTs: '2026-02-01T00:00:00.000Z', payload: JSON.stringify({ name: 'New', updatedAt: '2026-02-01T00:00:00.000Z' }) }),
    ]);
    expect((await db.table('student').get('stu-abc')).name).toBe('New');
  });

  it.each([
    ['2026-09-01T00:00:00Z', '2026-09-01T00:00:00.001Z'],
    ['2026-09-01T00:00:00Z', '2026-09-01t00:00:00.001z'],
    ['2026-09-01T01:00:00+01:00', '2026-09-01T00:00:00.000000001Z'],
    ['2026-09-01T00:00:00Z', '2026-09-01T19:00:00.001+19:00'],
    ['2026-08-31T18:59:59.999999999-05:00', '2026-09-01T00:00:00Z'],
  ])('orders replay by the represented instant (%s before %s)', async (earlier, later) => {
    await callPull([makeMutation({ id: 'z-earlier', clientTs: earlier, payload: '{"name":"Earlier"}' })]);
    await callPull([makeMutation({ id: 'a-later', clientTs: later, payload: '{"name":"Later"}' })]);
    expect((await db.table('student').get('stu-abc')).name).toBe('Later');
  });

  it.each([false, true])('keeps the materialized winner ahead of historical candidates (custom hook: %s)', async (custom) => {
    const opts: Partial<PullOptions> = custom ? { applyMutation: (_db, _mutation, apply) => apply() } : {};
    await callPull([makeMutation({
      id: 'first',
      clientTs: '2026-11-01T00:00:00.000Z',
      payload: JSON.stringify({ name: 'First', updatedAt: '2026-08-01T00:00:00.000Z' }),
    })], opts);
    await callPull([makeMutation({
      id: 'second', op: 'UPDATE',
      clientTs: '2026-09-01T00:00:00.000Z', payload: JSON.stringify({ name: 'Second' }),
    })], opts);
    expect((await db.table('student').get('stu-abc')).name).toBe('Second');

    await callPull([makeMutation({
      id: 'third', op: 'UPDATE',
      clientTs: '2026-10-01T00:00:00.000Z', payload: JSON.stringify({ name: 'Third' }),
    })], opts);
    expect((await db.table('student').get('stu-abc')).name).toBe('Third');
  });

  it.each([false, true])('materializes a local echo after acknowledgement (custom hook: %s)', async (custom) => {
    const echo = makeMutation({ id: 'acknowledged' });
    await db.table('student').put({ id: echo.entityId, name: 'Local draft' });
    await db._history.put({ ...echo, receivedAt: '2026-09-02T00:00:00.000Z', source: 'local' });

    const opts: Partial<PullOptions> = custom ? { applyMutation: (_db, _mutation, apply) => apply() } : {};
    await callPull([echo], opts);

    expect((await db.table('student').get(echo.entityId)).name).toBe('Ada');
  });

  it.each([false, true])('materializes an acknowledged create without an optimistic row (custom hook: %s)', async (custom) => {
    const echo = makeMutation({ id: 'acknowledged-create' });
    const receivedAt = '2026-09-02T00:00:00.000Z';
    await db._history.put({ ...echo, receivedAt, source: 'local' });
    expect(await db.table('student').get(echo.entityId)).toBeUndefined();

    const opts: Partial<PullOptions> = custom ? { applyMutation: (_db, _mutation, apply) => apply() } : {};
    await callPull([echo], opts);

    expect((await db.table('student').get(echo.entityId))?.name).toBe('Ada');
    expect(await db._history.get(echo.id)).toMatchObject({ receivedAt, source: 'local' });
  });

  it.each([false, true])('keeps a historical hard delete ahead of an older acknowledged create (custom hook: %s)', async (custom) => {
    const echo = makeMutation({ id: 'older-create' });
    const deleted = makeMutation({ id: 'hard-delete', op: 'DELETE', clientTs: '2026-02-01T00:00:00.000Z', payload: '{}' });
    const receivedAt = '2026-09-02T00:00:00.000Z';
    await db._history.bulkPut([
      { ...echo, receivedAt, source: 'local' },
      { ...deleted, receivedAt, source: 'remote' },
    ]);

    const opts: Partial<PullOptions> = custom ? { applyMutation: (_db, _mutation, apply) => apply() } : {};
    const replay = await callPull([echo], opts);

    expect(replay.result).toEqual({ applied: 0, skipped: 1 });
    expect(await db.table('student').get(echo.entityId)).toBeUndefined();
  });

  it('a row without history identity loses the tie to a real mutation', async () => {
    // Local row written outside the mutation flow (legacy/bootstrap) — same ts.
    await db.table('student').put({ id: 'stu-abc', name: 'Legacy', updatedAt: ts });
    await callPull([writeFrom('dev-A', 'mut-real', 'Real')]);
    expect((await db.table('student').get('stu-abc')).name).toBe('Real');
  });
});

describe('legacy entity payload replay', () => {
  const delegate: ApplyMutationHook = (_database, _mutation, applyDefault) => applyDefault();
  const modes = [
    { name: 'default merge', applyMutation: undefined },
    { name: 'delegated merge', applyMutation: delegate },
    { name: 'policy merge', applyMutation: policyApply({ policyFor: () => 'LWW' }) },
  ];

  it.each(modes)('skips old non-entity payloads and keeps valid changes in $name', async ({ applyMutation }) => {
    const dbName = crypto.randomUUID();
    db = openDatabase(dbName, { student: 'id, name', _syncmeta: 'key' });
    try {
      const changes = [
        makeMutation({ id: 'legacy-list', entityId: 'old-list', payload: JSON.stringify([]) }),
        makeMutation({ id: 'legacy-null', entityId: 'old-null', payload: JSON.stringify(null) }),
        makeMutation({ id: 'normal-record', entityId: 'new-student' }),
      ];
      const onApplied = vi.fn();

      const { result, cursor } = await callPull(changes, { applyMutation, onApplied });

      expect(result).toEqual({ applied: 1, skipped: 2 });
      expect(await db.table('student').toArray()).toMatchObject([{ id: 'new-student', name: 'Ada' }]);
      expect((await db._history.toArray()).map(({ id }) => id)).toEqual(['normal-record']);
      expect(await db._cursors.get('org:1')).toMatchObject(cursor);
      expect(onApplied.mock.calls.map(([, outcome]) => outcome)).toEqual(['skipped', 'skipped', 'applied']);
    } finally {
      await db.delete();
    }
  });

  it.each(modes)('keeps payload-free deletion supported in $name', async ({ applyMutation }) => {
    db = openDatabase(crypto.randomUUID(), { student: 'id, name', _syncmeta: 'key' });
    try {
      const deletion = makeMutation({ op: 'DELETE', payload: JSON.stringify(null) });
      const { result } = await callPull([deletion], { applyMutation, softDelete: true });
      expect(result).toEqual({ applied: 1, skipped: 0 });
      expect(await db.table('student').get(deletion.entityId)).toMatchObject({ deletedAt: deletion.clientTs });
    } finally {
      await db.delete();
    }
  });
});

describe('softDelete mode', () => {
  it('DELETE writes a gated tombstone instead of hard-deleting', async () => {
    await callPull([makeMutation({ payload: JSON.stringify({ name: 'Doomed', updatedAt: '2026-01-01T00:00:00.000Z' }) })]);
    await callPull(
      [makeMutation({ id: 'mut-del', op: 'DELETE' as const, clientTs: '2026-02-01T00:00:00.000Z', payload: '{}' })],
      { softDelete: true },
    );
    const row = await db.table('student').get('stu-abc');
    expect(row).toBeDefined();
    expect(row.deletedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(row.name).toBeUndefined(); // deterministic tombstone: { id, deletedAt } only
  });

  it('a STALE delete loses to a newer local row (hard delete applied it unconditionally)', async () => {
    await callPull([makeMutation({ payload: JSON.stringify({ name: 'Survivor', updatedAt: '2026-03-01T00:00:00.000Z' }) })]);
    const { result } = await callPull(
      [makeMutation({ id: 'mut-staledel', op: 'DELETE' as const, clientTs: '2026-01-01T00:00:00.000Z', payload: '{}' })],
      { softDelete: true },
    );
    expect(result.skipped).toBe(1);
    expect((await db.table('student').get('stu-abc')).name).toBe('Survivor');
  });

  it('a newer upsert resurrects a tombstoned row', async () => {
    await callPull(
      [makeMutation({ id: 'mut-del2', op: 'DELETE' as const, clientTs: '2026-01-15T00:00:00.000Z', payload: '{}' })],
      { softDelete: true },
    );
    await callPull(
      [makeMutation({ id: 'mut-revive', op: 'UPDATE' as const, clientTs: '2026-02-01T00:00:00.000Z', payload: JSON.stringify({ name: 'Back', updatedAt: '2026-02-01T00:00:00.000Z' }) })],
      { softDelete: true },
    );
    const row = await db.table('student').get('stu-abc');
    expect(row.name).toBe('Back');
    expect(row.deletedAt).toBeUndefined();
  });
});

describe('applyMutation hook', () => {
  it('owns the merge and can delegate to the default apply', async () => {
    const seen: string[] = [];
    await callPull(
      [
        makeMutation({ id: 'm-1', entityId: 'stu-1', payload: JSON.stringify({ name: 'Normal' }) }),
        makeMutation({ id: 'm-2', entityId: 'stu-2', payload: JSON.stringify({ name: 'Custom' }) }),
      ],
      {
        applyMutation: async (database, mutation, defaultApply) => {
          seen.push(mutation.id);
          if (mutation.entityId === 'stu-2') {
            // Consumer-owned merge: write something the default never would.
            await database.table('student').put({ id: mutation.entityId, name: 'HOOKED' });
            return 'applied';
          }
          return defaultApply();
        },
      },
    );
    expect(seen).toEqual(['m-1', 'm-2']);
    expect((await db.table('student').get('stu-1')).name).toBe('Normal');
    expect((await db.table('student').get('stu-2')).name).toBe('HOOKED');
  });

  it('history records hook-applied mutations, and skipped ones stay out', async () => {
    await callPull(
      [
        makeMutation({ id: 'm-app', entityId: 'stu-a' }),
        makeMutation({ id: 'm-skip', entityId: 'stu-b' }),
      ],
      { applyMutation: async (_db, m, defaultApply) => (m.entityId === 'stu-b' ? 'skipped' : defaultApply()) },
    );
    expect(await db._history.get('m-app')).toBeDefined();
    expect(await db._history.get('m-skip')).toBeUndefined();
  });
});
