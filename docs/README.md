# Maayo

> *Maayo* (Fulfulde: "river") — offline-first data sync between a local device store and any backend.

Maayo is for applications that need to work without a network connection. Local writes are stored immediately in IndexedDB and synced to the server whenever connectivity is available. The base protocol uses two HTTP endpoints, and backends can add checkpoint or snapshot pack endpoints for recovery after log retention.

**This is not a general-purpose data layer.** Maayo is specifically for the offline-first pull-sync pattern:

- Client writes go to a local outbox first, then push to the server
- Client reads come from local IndexedDB, kept fresh by pulling server deltas
- The server stores mutations; it never pushes to clients

## Packages

| Package | Description |
|---------|-------------|
| [`@maayo/protocol`](./packages/protocol.md) | TypeScript types — zero deps |
| [`@maayo/client`](./packages/client.md) | Core client: outbox, push/pull engine, ULID |
| [`@maayo/angular`](./packages/angular.md) | Angular adapter: signals, DI wiring |
| [`@maayo/react`](./packages/react.md) | React adapter: SyncProvider, hooks |
| [`dev.maayo:maayo-spring`](./packages/spring.md) | Spring Boot server adapter |
| [`@maayo/express`](../packages/express/README.md) | Express server adapter |
| [`@maayo/nest`](../packages/nest/README.md) | NestJS server adapter |

## Guides

- [Getting Started](./getting-started.md)
- [Core Concepts](./concepts.md)
- [Protocol Specification](./protocol.md)
- [Architecture and integration](./architecture.md)
- [Runnable Field Notes app](../apps/offline-notes/README.md)

## Flow

```
Browser                                  Server (any DB)
───────────────────────────────────      ─────────────────────
write → _outbox (IndexedDB)
              ──── POST /sync/mutations ──→  store mutation
              ←─── GET  /sync/changes   ────  deltas since cursor
apply to local tables ←
update cursor ←
```

A sync cycle pushes queued writes first, then pulls and applies remote pages. Configure checkpoint or snapshot pack recovery when the server prunes its mutation log.
