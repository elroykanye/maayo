# Maayo architecture and integration

Maayo synchronizes an application's local IndexedDB replica with a server mutation log. The client queues writes, sends them to the server, and pulls changes for the channels the application has selected. The application supplies its entity model, authentication, authorization, and server persistence.

This guide follows the repository source. Check the version of each package when deploying features from this branch. [GitHub releases](https://github.com/elroykanye/maayo/releases)

## Follow a write from the screen to the server

```mermaid
sequenceDiagram
    participant App as App UI
    participant Client as Maayo client and IndexedDB
    participant Server as Server adapter and mutation store
    App->>Client: enqueue a mutation
    Client-->>App: Persisted pending edit
    Note over App,Client: UI can overlay pending edits for offline feedback
    Client->>Server: POST /sync/mutations
    Server-->>Client: Accepted IDs with server receipt times, or rejections
    Client->>Server: GET /sync/changes after the channel cursor
    Server-->>Client: Ordered mutations, next cursor, and hasMore
    Client->>Client: Apply page and commit cursor in one transaction
    Client-->>App: Updated local rows
```

1. Call [`enqueue`](packages/client.md#outbox) with a channel, entity ID, operation, payload, and author. The edit is durable once the local outbox write resolves. To show it before the server echoes it, overlay the queued edit on the local read model. Field Notes does this for creates and updates. [Browser application](../apps/offline-notes/public/app.mjs)
2. `SyncEngine` sends batches from the outbox before pulling. The adapter checks the requests against the application's authorization and stores accepted mutations. A repeat delivery returns the committed mutation's original receipt time. A mixed response can accept some rows and reject others. Rejected rows have a retry policy, and permanent or exhausted rejections stay visible in quarantine. [Engine](../packages/client/src/engine.ts) · [Outbox](../packages/client/src/outbox.ts)
3. Each channel pulls after its compound cursor `(lastReceivedAt, lastMutationId)`. The pair keeps timestamp ties from losing mutations across pages. The client folds a page into local rows and commits its cursor in the same transaction. A continuing page whose cursor fails to advance fails the cycle. [Replay contract](protocol.md#get-syncchanges)
4. For an existing row, the default merge compares the incoming payload's `updatedAt`, falling back to `clientTs`, with the row's `updatedAt`, `deletedAt`, or recorded winner timestamp. Deletes use `clientTs`. When a winner is known, ties use the mutation's `clientTs`, device ID, and mutation ID. Server `receivedAt` orders delivery and pagination. Apps that need a different merge can configure `policyApply` or an application hook. [Merge policies](packages/client.md#policy-aware-merge-policyapply)

A managed engine polls every ten seconds by default while running. Where Web Locks are available, one tab coordinates background sync for its database name and followers can receive status over BroadcastChannel. A failed push ends the cycle before pull. If a pull fails, the engine retries on a later cycle. [Tab coordinator](../packages/client/src/leader.ts)

## Local storage and access

| Data | Role |
| --- | --- |
| Application entity tables | The local read model used by the UI. |
| `_outbox` | Pending, retrying, quarantined, and recently acknowledged local edits. Successful cycles purge acknowledged entries. |
| `_history` | Local acknowledgement history and a bounded tail of remote mutations. Remote history keeps 500 entries by default. |
| `_cursors` | Per-channel pagination, checkpoint ownership, and generation information. |
| Policy metadata | Application-configured table for merge metadata, when using a policy that requires it. |

Use a separate database name for each authenticated account and tenant. Derive channel selection from current grants and enforce that authorization again on the server. A parent channel can include descendant streams, so its visibility rules need to match the server's hierarchy semantics. [Client configuration](packages/client.md#syncconfig) · [Authorization contract](protocol.md)

A working-set subscription describes a tenant, channel, projection, revision, and schema. An application that learns access has been revoked can evict the affected working set. The persisted ownership and generation checks keep older work in another tab from restoring the evicted replica. Shared rows remain until the final owning working set releases them. Older databases with incomplete ownership can require a rebuild of configured replica tables. Queued edits stay in the outbox. [Working-set setup and eviction](snapshot-packs.md#client-working-sets)

## Bootstrap and recover a replica

| Path | When it runs | What happens |
| --- | --- | --- |
| Replay | The engine has a usable cursor, or the server can replay from the beginning. | Fetch ordered pages from `/sync/changes` until the server has no more. |
| Checkpoint | A configured client starts fresh or receives `409 CHECKPOINT_REQUIRED` for a cursor outside retention. | Read `/sync/checkpoint`, install its consistent view, then pull after its compound cursor. |
| Snapshot pack | The application sets `checkpoint.snapshotPack` or calls the pack installer directly. | Read a projection-bound manifest, verify each required chunk, install the complete pack, then resume replay. Verified chunks can be reused after interruption. |

A checkpoint is a view of application rows, merge metadata and a compound log cursor from the same consistent read. Snapshot packs carry that view in independently verified chunks. A client stages and verifies the data before installing it in one IndexedDB transaction. A cancelled or failed activation preserves the previous replica and cursor. Queued edits remain outside the activation transaction. [Configure automatic pack recovery](snapshot-packs.md#automatic-bootstrap-and-retention-recovery)

## Choose your integration

| Component | What it provides |
| --- | --- |
| [`@maayo/protocol`](packages/protocol.md) | Shared wire types and helpers for canonical JSON, checkpoint and snapshot contracts. |
| [`@maayo/client`](packages/client.md) | Dexie storage, durable outbox, sync engine, merge, and recovery. Use it directly for vanilla JS or other UI frameworks. |
| [`@maayo/react`](packages/react.md) and [`@maayo/angular`](packages/angular.md) | Framework lifecycle, local collections, and sync status. |
| [`@maayo/express`](../packages/express/README.md) and [`@maayo/nest`](../packages/nest/README.md) | HTTP routes and framework bindings. Bring a store that implements atomic `insertOrRead` and ordered replay. |
| [`dev.maayo:maayo-spring`](packages/spring.md) | Spring Boot routes, optional JPA mutation storage, and extension interfaces for authorization, replay and checkpoint providers. |

The server owns persistence and policy. Configure authentication and channel authorization, bind the author on writes, and return a stable timestamp for duplicate deliveries. If you implement checkpoint or snapshot support, read materialized rows and the cursor from one consistent view. A snapshot provider also validates the current tenant, projection, and delivery grant before sending chunks. [Wire protocol and server requirements](protocol.md)

## Run and verify the reference app

Start with [Field Notes](../apps/offline-notes/README.md) to see Maayo running with IndexedDB, Express, and SQLite. Its browser exercise covers offline edits, reconnect, and revocation and restoration across two tabs.

For library changes, use `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm test:pack`. The repository also runs a real Spring-to-Chromium integration for signed snapshot packs and retained replay. The browser benchmark measures interrupted download and recovery behavior on a stated profile. [Verification commands](snapshot-packs.md#spring-and-browser-interoperability) · [Browser recovery benchmark](snapshot-packs.md#browser-recovery-benchmark)
