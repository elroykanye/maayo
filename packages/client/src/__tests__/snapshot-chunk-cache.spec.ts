import { describe, expect, it } from 'vitest';
import { MemorySnapshotChunkCache } from '../index';

const chunk = (digest: string) => ({ digest, rows: [], mergeMetadata: [] });

describe('MemorySnapshotChunkCache', () => {
  it('keeps the most recently used chunks when the cache reaches its limit', async () => {
    const cache = new MemorySnapshotChunkCache(2);
    await cache.put(chunk('first'));
    await cache.put(chunk('second'));
    expect(await cache.get('first')).toEqual(chunk('first'));

    await cache.put(chunk('third'));

    expect(await cache.get('second')).toBeUndefined();
    expect(await cache.get('first')).toEqual(chunk('first'));
    expect(await cache.get('third')).toEqual(chunk('third'));

    await cache.put(chunk('first'));
    await cache.put(chunk('fourth'));

    expect(await cache.get('third')).toBeUndefined();
    expect(await cache.get('first')).toEqual(chunk('first'));
    expect(await cache.get('fourth')).toEqual(chunk('fourth'));
  });

  it('bounds the default cache across many snapshot generations', async () => {
    const cache = new MemorySnapshotChunkCache();
    for (let index = 0; index < 257; index++) await cache.put(chunk(String(index)));

    expect(await cache.get('0')).toBeUndefined();
    expect(await cache.get('1')).toBeDefined();
    expect(await cache.get('256')).toBeDefined();
  });

  it('can clear an existing cache before using it again', async () => {
    const cache = new MemorySnapshotChunkCache();
    await cache.put(chunk('old'));
    cache.clear();
    expect(await cache.get('old')).toBeUndefined();
    await cache.put(chunk('new'));
    expect(await cache.get('new')).toEqual(chunk('new'));
  });

  it.each([0, -1, 0.5, Infinity])('rejects invalid capacity %s', (capacity) => {
    expect(() => new MemorySnapshotChunkCache(capacity)).toThrow(/positive integer/);
  });
});
