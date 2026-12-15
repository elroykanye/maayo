# Working sets and snapshot packs

Maayo now owns the large-replica bootstrap path. Applications provide authorization, a tenant resolver, and a consistent domain snapshot; Maayo owns chunking, content addresses, cache identity, integrity, delivery, and atomic activation.

## Client working sets

`SyncEngine` keeps legacy `channels` behavior and adds dynamic working sets:

```ts
const engine = new SyncEngine({ baseUrl, dbName, channels: [], tables, checkpoint });
engine.subscribe({
  id: 'visible-school', tenantId, channel: 'org:1/school:7',
  projectionKey, projectionRevision, schemaVersion: '3',
});
engine.prefetch(nextSchool);
engine.activate(nextSchool.id);
engine.pause('visible-school');
engine.unsubscribe('visible-school');       // retain local materialization
await engine.evict('visible-school');       // remove only exclusively owned rows
```

Overlapping working sets may share identical rows. Eviction uses persisted ownership references, so a row remains until its final working set releases it. Conflicting representations of the same entity are rejected rather than leaking one projection into another.

Working-set eviction is persisted for all engines sharing the IndexedDB database. Existing
subscriptions and checkpoint or replay responses started before eviction cannot re-materialize the
channel. Call `subscribe` or `prefetch` explicitly to load it again through the engine. Other
channels continue to sync. If an older replica has incomplete ownership records, eviction clears
the configured replica tables and resets shared cursors so the other channels can rebuild.

## Snapshot packs

Use `SnapshotPackService` with a `SnapshotPackSource` and `SnapshotPackStore`, or implement the narrow `SnapshotPackProvider` interface. `MemorySnapshotPackStore` is intended for one-process deployments; production stores can place immutable chunks in an object store/CDN while keeping manifests in a short-lived cache.

The cache key includes tenant, channel, projection key/revision, schema version, and compound log cursor. Chunks are canonical JSON addressed by SHA-256. A manifest expires and may carry an opaque signed delivery token. Adapters authorize before resolving tenant/projection identity, and the provider validates the token again for every chunk.

In Spring, a refreshed manifest can share unchanged chunks with an earlier, still-valid manifest. Each generation keeps its own delivery grant and expiry. Snapshot requests prune expired grants and release chunks once their final grant expires. HTTP caches revalidate responses at the chunk endpoint, which checks the current projection revision and the delivery grant before returning the chunk or allowing cached bytes to be reused.

Snapshot packs use their own protocol version. Version 2 hashes JSON encoded in UTF-8 with object keys sorted by UTF-16 code unit and numbers serialized in ECMAScript form. Spring and TypeScript use the same cache key, with each identity field URI-encoded and joined by `|`. Upgrade snapshot clients before enabling a version 2 producer. Upgraded clients read both versions. During the rollout, a TypeScript `SnapshotPackService` or `buildSnapshotPack` can emit version 1 with `protocolVersion: 1`. The `/sync/checkpoint` format has a separate version.

Clients call `installSnapshotPackFromHttp()` for the standard HTTP path or `installSnapshotPack()` for a custom transport. Missing chunks are fetched concurrently through a pluggable resumable cache, every digest is verified, and only then is the complete generation installed in the existing IndexedDB transaction. `_outbox` is never part of that transaction; failure leaves the prior replica and cursor intact.

Activation keeps the generation atomic while making its internal work bounded: chunks are verified once, entity writes use chunk-sized `bulkPut` calls, and the cursor is committed last in the same transaction. The installer does not flatten the pack or construct and hash a second monolithic checkpoint. `onPhase` reports post-commit timings for acquisition, verification, planning, deletion, writes, metadata, history, cursor, and commit; observer errors cannot change committed state.

## Compression and chunk sizing

Express and Nest snapshot-chunk endpoints negotiate `br` or `gzip` from `Accept-Encoding`. Compression is applied independently to each immutable chunk, so content addressing, resumability, parallel fetch, integrity verification, and cache reuse remain intact. Browsers transparently decode HTTP content encoding before `response.json()`.

For Spring or a reverse proxy, enable HTTP compression for `application/json`; prefer Brotli or Zstandard where the deployed stack supports them and retain gzip as the compatibility fallback. Do not base64-wrap compressed chunks inside JSON: it adds expansion and duplicates functionality already provided by HTTP.

The benchmark measures independently compressed wire objects with gzip level 6, Brotli quality 5, and Zstandard level 3. `MAAYO_SNAPSHOT_CHUNK_ROWS` controls the row boundary. Smaller chunks reduce individual write and retry units but increase requests, manifest size, and compression overhead.

The design follows these primary sources:

- IndexedDB transactions are atomic but expected to be short-lived: <https://www.w3.org/TR/IndexedDB/>
- Zstandard frames are independently decompressible and support bounded streaming memory: <https://www.rfc-editor.org/rfc/rfc8878.html>
- Web streams provide incremental processing and backpressure: <https://streams.spec.whatwg.org/>
- Browser compression streams standardize Brotli, gzip, and deflate-family codecs: <https://compression.spec.whatwg.org/>
- Dexie recommends chunked `bulkPut` inside a transaction for scalable atomic imports: <https://dexie.org/docs/ExportImport/dexie-export-import>
- FastCDC improves cross-generation deduplication when insertions would shift fixed chunk boundaries: <https://www.usenix.org/system/files/conference/atc16/atc16-paper-xia.pdf>
- SQLite/OPFS provides a transactional alternative for an optional large-dataset backend: <https://sqlite.org/wasm/doc/tip/persistence.md>

FastCDC and SQLite/OPFS are not silently enabled by this release. FastCDC needs a versioned chunking contract, and SQLite/OPFS needs an explicit backend selection and migration path. Both remain compatible with the existing `SnapshotPackStore` and client cache abstractions.

## Server setup

- Express: configure `snapshotPackProvider`, `snapshotPackTenant`, and `snapshotPackProjectionKey` on `maayoRouter()`.
- Nest: provide the same three options to `MaayoModule`.
- Spring: provide `CheckpointProvider` and `SnapshotTenantResolver`, then set a secret of at least 32 characters in `maayo.snapshot-signing-key`. Optional settings are `maayo.snapshot-chunk-rows` and `maayo.snapshot-ttl`.

Endpoints are `GET /sync/snapshot-packs/manifest?channel=...` and `GET /sync/snapshot-packs/chunks/{digest}?channel=...&token=...`.

## Migration

1. Upgrade protocol to `0.3.3`, client to `0.3.5`, Express/Nest to `0.3.3`, or Spring to `0.3.3`.
2. Keep existing `/sync/checkpoint` configuration during rollout; replay-only and checkpoint clients remain supported.
3. Add the snapshot source/store and tenant/projection resolvers server-side.
4. Move screens from static `channels` to dynamic working-set calls one route or viewport at a time.
5. Enable pack bootstrap with `installSnapshotPackFromHttp`; remove application-owned checkpoint wrappers after all supported clients understand packs.

`metaTable` users no longer duplicate LWW winners in cursor records. Installations without `metaTable` retain the legacy cursor winner representation.

## Failure and security rules

- Never share manifests across tenant or projection cache keys.
- Delivery tokens must be short-lived and validated with tenant, channel, projection, generation, and expiry.
- Treat chunk JSON as untrusted until the complete manifest verifies.
- Preserve the previous generation on missing, expired, corrupt, aborted, or unauthorized transfers.
- Keep outbound mutations in `_outbox`; generation activation and eviction do not include that table.

Run `pnpm benchmark:snapshot-packs`. Set `MAAYO_SNAPSHOT_SIZES`, `MAAYO_SNAPSHOT_SAMPLES`, and `MAAYO_SNAPSHOT_CHUNK_ROWS` for bounded evidence runs. The report includes every sample, p50/p95/p99, per-phase timings, raw and compressed payload sizes, runtime/storage/network descriptors, and correctness/integrity/outbox checks. Run large tiers separately so each completed result is preserved.
