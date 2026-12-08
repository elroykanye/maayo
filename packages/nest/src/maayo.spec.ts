import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type Mutation } from '@maayo/protocol';
import { MutationsController } from './mutations.controller';
import { ChangesController } from './changes.controller';
import type { MaayoStore, SavedMutation } from './interfaces';
import type { MaayoModuleOptions } from './maayo.options';

const mutation = (id: string, channel = 'org:abc'): Mutation => ({
  id,
  channel,
  entityType: 'Student',
  entityId: 'uuid-1',
  op: 'CREATE',
  payload: '{}',
  authorIdentityId: 'user-1',
  deviceId: 'device-1',
  clientTs: new Date().toISOString(),
  parentIds: [],
});

const saved = (m: Mutation): SavedMutation => ({ mutation: m, receivedAt: new Date() });

function makeStore(overrides: Partial<MaayoStore> = {}): MaayoStore {
  return {
    insertOrRead: vi.fn().mockImplementation((ms: Mutation[]) => Promise.resolve(ms.map(saved))),
    findChanges: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

function makeOptions(store: MaayoStore, extra: Partial<MaayoModuleOptions> = {}): MaayoModuleOptions {
  return { store, ...extra } as MaayoModuleOptions;
}

describe('MutationsController', () => {
  it('accepts and saves a valid mutation', async () => {
    const store = makeStore();
    const ctrl = new MutationsController(makeOptions(store));
    const m = mutation('01ABCDEFGHJKMNPQRSTVWXYZ01');

    const result = await ctrl.push({ mutations: [m] }, null);

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].id).toBe(m.id);
    expect(result.rejected).toHaveLength(0);
    expect(store.insertOrRead).toHaveBeenCalledWith([m]);
  });

  it('rejects a mutation with blank id', async () => {
    const ctrl = new MutationsController(makeOptions(makeStore()));
    const result = await ctrl.push({ mutations: [mutation('')] }, null);

    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toBe('id is required');
    expect(result.accepted).toHaveLength(0);
  });

  it('rejects the reserved system author before persistence', async () => {
    const store = makeStore();
    const ctrl = new MutationsController(makeOptions(store));
    const m = { ...mutation('01ABCDEFGHJKMNPQRSTVWXYZ02'), authorIdentityId: 'system' };

    const result = await ctrl.push({ mutations: [m] }, null);

    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toEqual([
      expect.objectContaining({ id: m.id, code: 'reserved_author' }),
    ]);
    expect(store.insertOrRead).not.toHaveBeenCalled();
  });

  it('rejects when authorizer denies push', async () => {
    const store = makeStore();
    const ctrl = new MutationsController(
      makeOptions(store, {
        authorizer: { canPush: () => false, canPull: () => true },
      }),
    );
    const m = mutation('01ABCDEFGHJKMNPQRSTVWXYZ01');

    const result = await ctrl.push({ mutations: [m] }, null);

    expect(result.rejected[0].reason).toContain('unauthorized');
    expect(store.insertOrRead).not.toHaveBeenCalled();
  });

  it('saves a duplicate id only once within one request', async () => {
    const store = makeStore();
    const ctrl = new MutationsController(makeOptions(store));
    const m = mutation('01ABCDEFGHJKMNPQRSTVWXYZ10');

    const result = await ctrl.push({ mutations: [m, m] }, null);

    expect(store.insertOrRead).toHaveBeenCalledWith([m]);
    expect(result.accepted).toHaveLength(1);
  });

  it('does not hide an unrelated persistence failure', async () => {
    const failure = new Error('database offline');
    const store = makeStore({ insertOrRead: vi.fn().mockRejectedValue(failure) });
    const ctrl = new MutationsController(makeOptions(store));

    await expect(ctrl.push({
      mutations: [mutation('01ABCDEFGHJKMNPQRSTVWXYZ13')],
    }, null)).rejects.toBe(failure);
  });


});

describe('ChangesController', () => {
  let store: MaayoStore;
  let ctrl: ChangesController;

  beforeEach(() => {
    store = makeStore();
    ctrl = new ChangesController(makeOptions(store));
  });

  it('returns empty page when store has no changes', async () => {
    const result = await ctrl.pull('org:abc');

    expect(result.channel).toBe('org:abc');
    expect(result.mutations).toHaveLength(0);
    expect(result.hasMore).toBe(false);
    expect(result.cursor).toEqual({ lastMutationId: null, lastReceivedAt: null });
  });

  it('passes the compound cursor and limit+1 to store for pagination probe', async () => {
    const findChangesByCursor = vi.fn().mockResolvedValue([]);
    store = makeStore({ findChangesByCursor });
    ctrl = new ChangesController(makeOptions(store));
    await ctrl.pull(
      'org:abc',
      '2026-01-01T00:00:00Z',
      '01ABCDEFGHJKMNPQRSTVWXYZ99',
      '10',
    );

    expect(findChangesByCursor).toHaveBeenCalledWith(
      'org:abc',
      new Date('2026-01-01T00:00:00Z'),
      '01ABCDEFGHJKMNPQRSTVWXYZ99',
      11,
    );
  });

  it('sets hasMore and slices when store returns limit+1 rows', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => saved(mutation(`id-${i}`)));
    store = makeStore({ findChanges: vi.fn().mockResolvedValue(rows) });
    ctrl = new ChangesController(makeOptions(store, { defaultLimit: 5 }));

    const result = await ctrl.pull('org:abc', undefined, undefined, '5');

    expect(result.hasMore).toBe(true);
    expect(result.mutations).toHaveLength(5);
  });

  it('builds cursor from last row', async () => {
    const m = mutation('01ABCDEFGHJKMNPQRSTVWXYZ01');
    const ts = new Date('2026-05-01T12:00:00Z');
    store = makeStore({ findChanges: vi.fn().mockResolvedValue([{ mutation: m, receivedAt: ts }]) });
    ctrl = new ChangesController(makeOptions(store));

    const result = await ctrl.pull('org:abc');

    expect(result.cursor.lastMutationId).toBe(m.id);
    expect(result.cursor.lastReceivedAt).toBe(ts.toISOString());
  });

  it('throws ForbiddenException when authorizer denies pull', async () => {
    ctrl = new ChangesController(
      makeOptions(store, {
        authorizer: { canPush: () => true, canPull: () => false },
      }),
    );

    await expect(ctrl.pull('org:abc')).rejects.toThrow('unauthorized');
  });
});
