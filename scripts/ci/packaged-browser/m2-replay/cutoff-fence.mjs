import assert from 'node:assert/strict';

// Fixture-only response fence over one page at a time. This fixture deliberately
// uses a single timestamp and the explicit sequence seeded in PostgreSQL C collation.
export const receiptIds = ['\uE000', '\u{10000}', '\u{10001}', '\u{10002}'];
export function fenceTiedPage(page, query, cutoff) {
  assert.equal(page.mutations.length, 1);
  assert.equal(typeof page.hasMore, 'boolean');
  assert.equal(page.cursor.lastReceivedAt, cutoff.lastReceivedAt);
  assert.equal(page.cursor.lastMutationId, page.mutations[0].id);
  const currentIndex = receiptIds.indexOf(page.cursor.lastMutationId);
  const cutoffIndex = receiptIds.indexOf(cutoff.lastMutationId);
  assert.ok(currentIndex >= 0);
  if (query.lastMutationId !== undefined || query.since !== undefined) {
    assert.equal(query.since, cutoff.lastReceivedAt);
    const previousIndex = receiptIds.indexOf(query.lastMutationId);
    assert.ok(previousIndex >= 0 && previousIndex < cutoffIndex, 'Request at or beyond fixture cutoff');
    assert.equal(currentIndex, previousIndex + 1, 'Fixture cursor did not advance');
  }
  assert.ok(currentIndex <= cutoffIndex, 'Upstream page crossed fixture cutoff');
  // An unfenced read must still have a suffix when the fence stops browser replay.
  assert.equal(page.hasMore, true);
  return page.cursor.lastMutationId === cutoff.lastMutationId ? { ...page, hasMore: false } : page;
}
