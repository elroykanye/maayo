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

Use `SnapshotPackService` with a `SnapshotPackSource` and `SnapshotPackStore`, or implement the narrow `SnapshotPackProvider` interface. `MemorySnapshotPackStore` is intended for one-process deployments. It removes expired entries on the next read or write and retains shared chunks until all packs that reference them have expired. Production stores can place immutable chunks in an object store/CDN while keeping manifests in a short-lived cache.

The cache key includes tenant, channel, projection key/revision, schema version, and compound log cursor.
Concurrent requests on one TypeScript `SnapshotPackService` instance share
one generation attempt when those fields match. Each request still reads its
own source to resolve the current snapshot identity. Chunks are canonical JSON addressed by SHA-256. A manifest expires and may carry an opaque signed delivery token. Adapters authorize before resolving tenant/projection identity, and the provider validates the token again for every chunk.

In Spring, a refreshed manifest can share unchanged chunks with an earlier, still-valid manifest. Each generation keeps its own delivery grant and expiry. Snapshot requests prune expired grants and release chunks once their final grant expires. HTTP caches revalidate responses at the chunk endpoint, which checks the current projection revision and the delivery grant before returning the chunk or allowing cached bytes to be reused.

Snapshot packs use their own protocol version. Version 2 hashes JSON encoded in UTF-8 with object keys sorted by UTF-16 code unit and numbers serialized in ECMAScript form. Spring and TypeScript use the same cache key, with each identity field URI-encoded and joined by `|`. Upgrade snapshot clients before enabling a version 2 producer. Upgraded clients read both versions. During the rollout, a TypeScript `SnapshotPackService` or `buildSnapshotPack` can emit version 1 with `protocolVersion: 1`. The `/sync/checkpoint` format has a separate version.

### Automatic bootstrap and retention recovery

Set `checkpoint.snapshotPack` on `SyncEngine` to use packs for a fresh
replica and when the server reports a cursor outside its retained log. The
engine installs the complete pack, then tails from its compound cursor.

```ts
import { MemorySnapshotChunkCache, SyncEngine } from '@maayo/client';

const engine = new SyncEngine({
  baseUrl: 'https://sync.example.com',
  dbName: authenticatedReplicaName,
  tables: { Student: 'id' },
  channels: ['org:1'],
  authHeaders: () => ({ Authorization: `Bearer ${getToken()}` }),
  checkpoint: {
    projectionKey: 'reader',
    expectedProjectionRevision: 'grants:7',
    supportedSchemaVersion: '3',
    replaceEntityTypes: ['Student'],
    snapshotPack: {
      tenantId: 'tenant-a',
      cache: new MemorySnapshotChunkCache(),
    },
  },
});
engine.start();
```

Working sets supply tenant, projection and schema from their descriptors.
Static channels take `tenantId` from the snapshot pack config, as a string or a
resolver called with the channel. Use a separate `dbName` for each
authenticated account and tenant, and use a new projection revision whenever
the visible data or its schema changes. Configure the manifest and chunk endpoints
before enabling this option. If a pack fails, the cycle reports an error and
can retry with the same cache. The ordinary checkpoint path stays available to
clients using `checkpoint` without `snapshotPack`.

### Direct installation

Use `installSnapshotPackFromHttp()` to control when to install, or
`installSnapshotPack()` for a custom transport. The client verifies the
manifest before requesting chunks and caches only chunks whose content and
size match it. A retry reuses complete chunks and downloads any missing or
unreadable ones. `MemorySnapshotChunkCache` keeps up to 256 chunks by default
and evicts the least recently used chunk when full. Pass a different positive
limit to its constructor if you need a larger retry window. After stopping
sync and waiting for it to settle, call `clear()` to discard cached chunks
when ending a session. If a download fails, the client cancels the other requests
from that attempt. Cache failures do not block a valid pack. The client
installs the complete generation in one IndexedDB transaction. `_outbox`
stays outside that transaction, so a failed activation leaves the prior
replica and cursor intact. Pass an `AbortSignal` to cancel an in-progress
installation. Cancellation during activation rolls back the IndexedDB
transaction while it is still open.

Activation keeps the generation atomic while making its internal work bounded: each acquired chunk is verified once before activation, entity writes use chunk-sized `bulkPut` calls, and the cursor is committed last in the same transaction. The installer does not flatten the pack or construct and hash a second monolithic checkpoint. `onPhase` reports post-commit timings for acquisition, verification, planning, deletion, writes, metadata, history, cursor, and commit; observer errors cannot change committed state. Acquisition includes per-chunk verification. The verification phase reports the manifest and complete-pack checks.

## Compression and chunk sizing

Express and Nest snapshot-chunk endpoints negotiate `br` or `gzip` from `Accept-Encoding`.
Their checkpoint and chunk responses use Brotli quality 5 to reduce on-demand
compression cost. The browser benchmark uses the same quality. Compression is applied independently to each immutable chunk, so content addressing, resumability, parallel fetch, integrity verification, and cache reuse remain intact. Browsers transparently decode HTTP content encoding before `response.json()`.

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

1. Upgrade the consuming client and protocol to `0.4.0` before enabling Spring's version 2 packs.
   Use the `0.4.0` Spring, Express or Nest adapter for the tested rollout. The TypeScript
   producer can continue serving version 1 packs while clients are upgraded.
2. Keep existing `/sync/checkpoint` configuration during rollout; replay-only and checkpoint clients remain supported.
3. Add the snapshot source/store and tenant/projection resolvers server-side.
4. Move screens from static `channels` to dynamic working-set calls one route or viewport at a time.
5. Enable pack bootstrap with `checkpoint.snapshotPack` or call `installSnapshotPackFromHttp` directly. Remove application-owned checkpoint wrappers after all supported clients understand packs.

`metaTable` users no longer duplicate LWW winners in cursor records. Installations without `metaTable` retain the legacy cursor winner representation.

## Failure and security rules

- Never share manifests across tenant or projection cache keys.
- Delivery tokens must be short-lived and validated with tenant, channel, projection, generation, and expiry.
- Treat chunk JSON as untrusted until the complete manifest verifies.
- Preserve the previous generation on missing, expired, corrupt, aborted, or unauthorized transfers.
- Keep outbound mutations in `_outbox`; generation activation and eviction do not include that table.

Run `pnpm benchmark:snapshot-packs`. Set `MAAYO_SNAPSHOT_SIZES`, `MAAYO_SNAPSHOT_SAMPLES`, and `MAAYO_SNAPSHOT_CHUNK_ROWS` for bounded evidence runs. Each tier reports pack generation as `buildMs` and installation with per-sample timings, p50/p95/p99, and phase timings. It also reports raw and compressed payload sizes, runtime, storage, network settings, and correctness checks. Run large tiers separately so each completed result is preserved.

## Browser recovery benchmark

Run with Node 22+ and a local Chromium installation. The runner starts a temporary
browser profile and a loopback HTTP server.

```sh
pnpm build:client
pnpm benchmark:snapshot-browser > snapshot-browser.json
```

The default run measures seven cold installs and seven interrupted downloads
of 3,000 rows, with 250 rows per chunk. Each interrupted sample drops part of
the second response, resumes with the same cache, and then performs an ordinary
push and pull. The checks cover every installed row, the previous replica and
cursor after interruption, the pending edit, chunk reuse, and the next replay
cursor.

`installSnapshotPackFromHttp` defaults to a 30-second timeout per manifest or
chunk request, including reading the response body. Set `requestTimeoutMs`
to allow more time on slower connections. After a timeout, the previous replica
stays active and a new attempt can reuse verified chunks through the supplied cache.

| Environment variable | Default |
| --- | --- |
| `MAAYO_CHROME_PATH` | `google-chrome` on PATH |
| `MAAYO_BROWSER_ROWS` | `3000` |
| `MAAYO_BROWSER_CHUNK_ROWS` | `250` |
| `MAAYO_BROWSER_COLD_CONCURRENCY` | `1`. Maximum parallel chunk requests for cold installs, from 1 to 32 |
| `MAAYO_BROWSER_CHUNK_ENCODING` | `identity`. Set to `gzip` or `br` to test real HTTP content decoding |
| `MAAYO_BROWSER_SAMPLES` | `7` |
| `MAAYO_BROWSER_LATENCY_MS` | `45` before each sync response |
| `MAAYO_BROWSER_KIB_PER_SECOND` | `256` for chunk response bodies |
| `MAAYO_BROWSER_TIMEOUT_MS` | `120000` for the browser run |
| `MAAYO_BROWSER_STALLED_CHUNK_TIMEOUT_MS` | `0`. Set to a positive request timeout to leave the second response open and verify that the client times out and resumes |
| `MAAYO_BROWSER_QUOTA_BYTES` | `0`. Set to a positive byte count for one storage-pressure run |

To check recovery from a real IndexedDB space limit in Chromium, run:

```sh
MAAYO_BROWSER_QUOTA_BYTES=131072 pnpm benchmark:snapshot-browser > snapshot-quota.json
```

This mode adds a notes field to each fixture row and sets the quota for the benchmark origin
before opening the database. It requires the native IndexedDB transaction to abort with
`QuotaExceededError` after downloading every chunk. The report also records the error exposed
by the client. It verifies that the prior row, cursor, and pending edit survive, then removes
the limit, retries with the same in-memory chunk cache, and verifies warm push and pull.
Quota mode reports a single sample using Chromium's private DevTools pipe.

The report includes individual timings, nearest-rank p50/p95/p99, response-body
bytes written by the server, phase timings, and Chromium's origin storage and
approximate JS heap estimates. The byte counts exclude HTTP headers. The benchmark uses loopback with a simulated response delay and one shared
chunk-body bandwidth cap per sample. Parallel cold requests share the same cap.
The report includes peak observed requests in flight. Interrupted and quota
samples use one transfer at a time so their retry checks stay deterministic. The runner prepares encoded chunks before
the browser download and reports the encoding time separately as
`chunkEncodingMs`. `snapshotChunkBytes` compares one complete snapshot's
uncompressed and encoded chunk bodies. To compare encodings, keep the row
count, chunk size, sample count, delay, and bandwidth fixed.
Containers without a usable Chromium sandbox can opt in to
`MAAYO_CHROME_NO_SANDBOX=1` in an isolated test environment.

## Spring and browser interoperability

With Node 22+, Java 17, and Chromium installed, run from the repository root:

```sh
pnpm build:client
./packages/spring/gradlew -p packages/spring browserInteropTest
```

The test starts Spring Boot and H2 on loopback. The built browser client installs
a signed two-chunk v2 pack into IndexedDB, then pushes a queued edit and replays
four pages. The first new mutation shares the snapshot's receipt timestamp
and is ordered by its mutation ID. The snapshot's merge metadata keeps that
older edit from overwriting the installed row. The next update advances the
client timestamp by one millisecond and replaces the corresponding snapshot row.

The same test then archives the snapshot's covered mutations in H2 and starts
a fresh browser replica with a cursor before the retained floor. Spring returns
`409 CHECKPOINT_REQUIRED`. When its first replacement checkpoint is temporarily
unavailable, the client keeps the previous replica, cursor, and push receipt.
The next sync requests an unconditional v2 checkpoint, tails from its compound
cursor, and keeps the original receipt without resending the acknowledged edit.

Set `MAAYO_CHROME_PATH` if Chromium is installed under a different name. The
Spring CI job runs this task separately from the ordinary Spring suite.
