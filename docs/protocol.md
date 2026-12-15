# Protocol Specification

Maayo requires exactly two HTTP endpoints — plus one optional one (`GET /sync/schema`) for policy-aware clients. Implement these on any backend to become a Maayo server.

## POST /sync/mutations

Push a batch of local mutations to the server.

### Request

```http
POST /sync/mutations
Content-Type: application/json
Authorization: Bearer <token>
```

```json
{
  "mutations": [
    {
      "id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "channel": "org:abc/school:xyz",
      "entityType": "Student",
      "entityId": "550e8400-e29b-41d4-a716-446655440000",
      "op": "CREATE",
      "payload": "{\"id\":\"550e8400-...\",\"name\":\"Ada Lovelace\",\"updatedAt\":\"2026-01-15T09:00:00Z\"}",
      "authorIdentityId": "user-123",
      "deviceId": "7f4a8c2e-...",
      "clientTs": "2026-01-15T09:00:00.123Z",
      "parentIds": []
    }
  ]
}
```

### Mutation fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string (ULID) | Idempotency key — 26 Crockford base-32 chars |
| `channel` | string | Target channel, e.g. `org:abc/school:xyz` |
| `entityType` | string | PascalCase table name, e.g. `Student` |
| `entityId` | string (UUID) | Primary key of the affected record |
| `op` | `CREATE \| UPDATE \| DELETE \| PATCH` | Operation type |
| `payload` | string | JSON-serialised entity snapshot |
| `authorIdentityId` | string | Identity ID of the author |
| `deviceId` | string | Stable per-browser UUID |
| `clientTs` | string (ISO-8601) | Client-side timestamp |
| `parentIds` | string[] | Causal dependencies — ids of the mutations this write observed (`[]` = no ancestry claimed). Servers must persist and echo it. See below. |

### Operation semantics

- `CREATE` / `UPDATE` — `payload` is a whole-row snapshot.
- `PATCH` — `payload` carries ONLY the changed fields (+ `id`). Under
  `FIELD_LWW` this is what lets two devices' concurrent edits to different
  fields both survive; under plain LWW it behaves like `UPDATE`.
- `DELETE` — `entityId` names the row. Its `payload` may be omitted, empty, or contain
  JSON `null`. If omitted, the server stores `{}`.

Servers check writes before persistence. CREATE, UPDATE, and PATCH payloads must
decode to JSON objects. Mutation IDs may be up to 26 characters. Channel, entity
type, entity ID, author ID, and device ID may be up to 255 characters, matching the
built-in Spring schema. A batch needs a `mutations` array and every entry needs
a string ID. Otherwise the server returns `400` without saving any rows. Within
a readable batch, an invalid row gets `invalid_mutation` or `invalid_payload`.
The other rows are still eligible to save. The client retains invalid rows in
quarantine so they can be inspected and handled without automatic retries.

### Causality (`parentIds`)

`parentIds` are the ids of the mutations the writing device had OBSERVED for
this entity when it wrote. Conventions used by policy-aware merges:

- upserts cite the entity's current head mutation id;
- `OR_SET` DELETEs cite the observed ADD-TAG ids — the remove kills exactly
  those adds, so a concurrent unobserved re-add survives (add-wins);
- `MANUAL` treats a write whose parents don't include the current winner as
  CONCURRENT with it (a conflict when the values differ).

Legacy clients can send `[]` or omit `parentIds`. The server treats either as an
empty parent list, and policy merges use deterministic fallbacks.

### Server-authored mutations

A server may append its own mutations to the change log (materialised-state
fan-out, e.g. conflict notifications) with `authorIdentityId: "system"`.
Policy-aware clients apply them verbatim, outside per-policy gating. Servers
should REJECT pushed mutations claiming this author.

### Response `200 OK`

```json
{
  "accepted": [
    { "id": "01ARZ3NDEKTSV4RRFFQ69G5FAV", "receivedAt": "2026-01-15T09:00:00.500Z" }
  ],
  "rejected": [
    { "id": "01ARZ3NDEKTSV4RRFFQ69G5FB0", "reason": "slug already taken", "code": "SLUG_TAKEN" }
  ]
}
```

Every distinct mutation ID in the request must appear in exactly one of `accepted` or `rejected`.
If an ID occurs more than once, the first occurrence controls validation and authorization; later
occurrences are ignored. Response IDs must belong to the submitted batch, and an ID may not appear
in both arrays.

A rejection carries a human-readable `reason` (safe to surface in a UI) and an
optional machine-readable `code`. Codes let the client distinguish PERMANENT
rejections — retrying can never succeed, e.g. a uniqueness conflict — from
transient ones: list them in `SyncConfig.permanentRejectCodes` and the row is
quarantined immediately instead of burning its retry budget.

### Server contract

- **Idempotent**: return the original server receipt timestamp for a repeated mutation.
- **Atomic insert-or-read**: implement `insertOrRead(mutations)` in the store or repository.
  Enforce a database uniqueness constraint on the mutation ID, insert without overwriting a
  winner, and return the committed row for each input ID. Keep unrelated writes moving on a
  duplicate. Propagate unrelated database errors.
- **Upgrade**: replace the old `existsById()` and `saveAll()` push integration with the new method.
  A process-local lock cannot coordinate separate server instances. The built-in Spring JPA
  repository supplies the new method.
- **Scope**: a stored ID with a different channel or author returns `mutation_id_conflict`
  without exposing its receipt timestamp.
- **Validate**: reject mutations with a blank `id`.
- **Authorise**: optionally check the caller is allowed to push to `channel`.
- **Bind authorship**: authenticated adapters must verify `authorIdentityId` against a trusted
  server-side identity before accepting a write or acknowledging a duplicate. Express and Nest
  authorizers must supply `resolveAuthorIdentityId(request, channel)` for writes. Spring defaults
  to `Principal.name` and allows an application-specific resolver. A missing or mismatched
  identity is rejected with `author_mismatch`. Permit-all operation without a principal is
  intended for development and does not establish trusted attribution.
- **Atomic per mutation**: partial success is fine — the client retries only rejected IDs.

### Client behaviour on rejection

Each rejection bumps the outbox row's attempt counter and schedules an
exponential re-push backoff (30s doubling to a 30min cap). After
`maxRejectAttempts` rejections (default 5) — or immediately for a permanent
`code` — the row is **quarantined**: it leaves the push loop but is never
silently discarded. `SyncConfig.onReject` fires on every rejection with the
row and whether it was quarantined; `rejected(db)` lists the quarantine,
`retryRejected(db, id)` revives a row (preserving its original `clientTs` and
`parentIds` — a retry keeps its causal position), `discardRejected(db, id)`
drops it for good.

---

## GET /sync/changes

Pull server-side mutations for a channel since a cursor.

### Request

```http
GET /sync/changes?channel=org:abc/school:xyz&since=2026-01-15T08:00:00Z&lastMutationId=01ARZ3NDEKTSV4RRFFQ69G5FAV&limit=500
Authorization: Bearer <token>
```

### Query parameters

| Param | Required | Description |
|-------|----------|-------------|
| `channel` | yes | Channel to pull from |
| `since` | no | ISO-8601 timestamp from the previous cursor; must be supplied together with `lastMutationId` |
| `lastMutationId` | no | Mutation ID from the previous cursor; must be supplied together with `since` |
| `limit` | no | Max mutations per page (server default: 500, max: 2000) |

### Response `200 OK`

```json
{
  "channel": "org:abc/school:xyz",
  "mutations": [ /* ... same shape as push */ ],
  "cursor": {
    "lastMutationId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "lastReceivedAt": "2026-01-15T09:00:00.500Z"
  },
  "hasMore": false
}
```

### Server contract

- **Hierarchy**: return mutations whose channel equals `channel` **or** starts with `channel/`. Pulling `org:abc` includes `org:abc/school:xyz/...`.
- **Ordered**: return mutations ascending by `(receivedAt, id)`.
- **Compound continuation**: continue strictly after `(since, lastMutationId)`. A first pull omits
  both fields. Incomplete or invalid cursors return `400`; Express/Nest stores that do not implement
  the compound cursor seam return `501` rather than silently skipping tied rows.
- **Paginated**: if more rows exist beyond `limit`, set `hasMore: true` and
  return a complete cursor strictly after the request cursor. The client
  rejects a continuing page whose cursor is missing, unchanged, or earlier
  before applying its mutations. A terminal empty page may keep the same cursor.
- **Authorise**: return `403` if the caller is not allowed to pull from `channel`.

---

## GET /sync/checkpoint (optional)

Return an authorized, integrity-checked materialization from one consistent server view. The
checkpoint and its `throughCursor` must be captured atomically; the client installs it and requests
changes strictly after that compound cursor.

New clients request `checkpointVersion=2`. Spring returns version 2 when requested
and keeps version 1 for callers that omit the parameter. Updated clients accept
both versions, so a server can upgrade independently of its clients. For version 2,
the SHA-256 checksum covers the complete unsigned envelope as canonical UTF-8 JSON.
Object keys are sorted by UTF-16 code unit and numbers use ECMAScript serialization,
the same JSON rules as version 2 snapshot packs. The version is part of the checksum
and ETag, so an older cached response cannot validate a version 2 request.

The envelope contains `protocolVersion`, `schemaVersion`, `channel`, `projectionKey`,
`projectionRevision`, `throughCursor`, structured `rows`, per-entity `mergeMetadata`, and SHA-256
`integrity`. Servers should support gzip or Brotli and projection-scoped ETags with private caching.

Generic adapters cannot infer application tables or authorization projections. Applications must
supply a `CheckpointProvider` and a projection resolver whose key changes for every user, role,
tenant, grant, or schema input that changes visible rows.

Use a separate local database for each authenticated account or tenant. Stop and drain all engines
using an old authorization context before opening its replacement. When a stored projection changes,
the engine clears the configured replica tables and merge metadata and resets the affected cursors
before fetching a new checkpoint. This also removes older rows with no ownership records. Other
channels rebuild on subsequent sync. Local history and queued edits are retained. Keep local-only
data outside the configured replacement tables. Configure the expected revision or change the
projection key when access changes so the engine can detect the transition.
Give a returning access profile a new revision or key. Previously used projection identities are
retired locally when access changes so an old engine cannot restore them.

Built-in LWW checkpoints must carry this merge-metadata value for every materialized row:

```json
{
  "policy": "LWW",
  "clientTs": "2026-09-01T00:00:00Z",
  "deviceId": "device-1",
  "mutationId": "01H..."
}
```

This compact winner state is not audit history and must remain available after client-side remote
history is evicted. Older authoritative audit data stays server-side.

When `/sync/changes` receives a cursor older than retained replay history, return `409` with
`{"code":"CHECKPOINT_REQUIRED","channel":"..."}` before reading or returning a partial tail.
Express and Nest stores that archive mutations can implement `readRetainedChanges(request)`.
Read the retained floor and the ordered page from one consistent database snapshot, or hold
the same lock as archival across both reads. A first pull has `after: null` and also needs checkpoint recovery if its full
history is unavailable. If replay would leave a gap, return `{ kind: 'checkpoint-required',
retainedLogFloor }`. The adapter returns the floor and `checkpointPath` in a non-cacheable
`409` response. Otherwise return `{ kind: 'available', rows }` in compound cursor order, up
to the requested limit including the lookahead row. When this method is present, it handles
all replay requests. The older `isCursorRetained` hook performs a separate read and cannot
guarantee a complete page if archival runs concurrently.

A replay-only server may omit `/sync/checkpoint`; fresh clients fall back to full replay on `404`.

---

## GET /sync/schema (optional)

The server's declared conflict policy per entity type, so a policy-aware
client (`@maayo/client`'s `policyApply`) merges with the SAME semantics the
server's appliers enforce.

### Response `200 OK`

```json
{
  "entities": [
    { "entityType": "Student", "policy": "LWW" },
    { "entityType": "Identity", "policy": "FIELD_LWW" },
    { "entityType": "Payment", "policy": "APPEND_ONLY" },
    { "entityType": "Enrollment", "policy": "OR_SET" },
    { "entityType": "Grade", "policy": "MANUAL" }
  ]
}
```

Policies: `LWW` (whole-row last-writer-wins, deterministic tie-break),
`FIELD_LWW` (per-field LWW), `APPEND_ONLY` (immutable ledger, first CREATE
wins), `OR_SET` (add-wins observed-remove membership), `MANUAL` (LWW value +
flagged conflict, never a silent pick). Absence of the endpoint — or of an
entity type — means `LWW`.

---

## Auth

The protocol is auth-agnostic. Pass credentials however your backend expects (Bearer token, session cookie, API key). Supply them to the client via `authHeaders`:

```typescript
provideSync({
  baseUrl: 'https://api.example.com',
  authHeaders: () => ({ Authorization: `Bearer ${getToken()}` }),
  channels: ['org:abc/school:xyz'],
});
```

---

## Error handling

| Scenario | Server response | Client behaviour |
|----------|----------------|-----------------|
| Auth failure | `401` | `SyncStatus → 'error'`, retry next cycle |
| Channel forbidden | `403` (changes) or mutation in `rejected` | Skip channel / backoff + quarantine (see above) |
| Cursor older than retention | `409 CHECKPOINT_REQUIRED` | Push pending work, install an unconditional checkpoint body, then tail |
| Server error | `5xx` | `SyncStatus → 'error'`, retry next cycle |
| Offline | — | `SyncStatus → 'offline'`, outbox drains on reconnect |
