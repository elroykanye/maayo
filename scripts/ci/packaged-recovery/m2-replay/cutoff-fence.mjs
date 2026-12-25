import assert from 'node:assert/strict';

// Fixture-only response fence over one page at a time. This fixture deliberately
// uses a single receipt-time tie and ASCII credit IDs so the ID comparison is exact.
export function fenceTiedPage(page, query, cutoff) {
  assert.equal(page.mutations.length, 1);
  assert.equal(typeof page.hasMore, 'boolean');
  assert.equal(page.cursor.lastReceivedAt, cutoff.lastReceivedAt);
  assert.equal(page.cursor.lastMutationId, page.mutations[0].id);
  assert.match(page.cursor.lastMutationId, /^credit-0[1-4]$/);
  if (query.lastMutationId !== undefined || query.since !== undefined) {
    assert.equal(query.since, cutoff.lastReceivedAt);
    assert.ok(query.lastMutationId < cutoff.lastMutationId, 'Request at or beyond fixture cutoff');
    assert.ok(page.cursor.lastMutationId > query.lastMutationId, 'Fixture cursor did not advance');
  }
  assert.ok(page.cursor.lastMutationId <= cutoff.lastMutationId, 'Upstream page crossed fixture cutoff');
  // An unfenced read must still have a suffix when the fence stops browser replay.
  assert.equal(page.hasMore, true);
  return page.cursor.lastMutationId === cutoff.lastMutationId ? { ...page, hasMore: false } : page;
}
