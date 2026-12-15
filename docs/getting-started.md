# Getting Started

Maayo solves one problem: your app needs to work offline and sync data when the network comes back. Writes land in a local IndexedDB outbox immediately; the sync engine drains that outbox to the server in the background. Reads come from the local database, kept fresh by pulling server deltas.

[Run the Field Notes reference app](../apps/offline-notes/README.md) to see IndexedDB,
Express, and SQLite work together through offline edits, reconnect, and an access change.

## What you need

**Client**: `@maayo/client` + `@maayo/angular` (or your framework adapter)  
**Server**: any backend that implements two HTTP endpoints — `POST /sync/mutations` and `GET /sync/changes`. No specific database required.

---

## 1. Install

```bash
pnpm add @maayo/client @maayo/angular dexie
```

---

## 2. Configure Angular

```typescript
// app.config.ts
import { provideSync, channelsFromGrants } from '@maayo/angular';

export const appConfig: ApplicationConfig = {
  providers: [
    provideHttpClient(),
    provideSync({
      baseUrl: 'https://api.example.com',
      dbName: 'myapp',
      tables: {
        student: 'id, schoolId, name',   // Dexie index spec per entity
      },
      authHeaders: () => ({ Authorization: `Bearer ${getToken()}` }),
      channels: (injector) => {
        const auth = injector.get(AuthStore);
        return channelsFromGrants(auth.grants(), (g) => ({
          org: g.orgId,
          school: g.schoolId,
        }));
      },
    }),
  ],
};
```

---

## 3. Read data (signals, live)

```typescript
@Component({ /* ... */ })
export class StudentsComponent {
  readonly students = syncCollection<Student>('student');  // Signal<Student[]>
  readonly status = injectSyncStatus();                    // Signal<SyncStatus>
}
```

`syncCollection` stays live — it updates automatically when a sync pull writes new data to IndexedDB.

---

## 4. Write data

```typescript
const engine = inject(SYNC_ENGINE);
const studentId = crypto.randomUUID();

await enqueue(engine.db, {
  channel: 'org:abc/school:xyz',
  entityType: 'student',
  entityId: studentId,
  op: 'CREATE',
  payload: { id: studentId, name: 'Ada Lovelace', updatedAt: new Date().toISOString() },
  authorIdentityId: currentUserId,
});
// Queued locally. Synced to server on the next push cycle (within 10 s by default).
```

---

## 5. Server — choose your database

The server just needs to implement `MaayoRepository` (Kotlin/Spring) or the two endpoint contracts (any other backend). There is no required database.

### Spring Boot — zero config with JPA

If Spring Data JPA is already on your classpath, add the dependency and you're done:

```kotlin
implementation("dev.maayo:maayo-spring:0.3.1")
```

The JPA adapter auto-configures a `maayo_mutation` table. No YAML needed.

### Spring Boot — bring your own store (MongoDB, DynamoDB, JDBC, …)

```kotlin
implementation("dev.maayo:maayo-spring:0.3.1")
```

Implement `MaayoRepository` for your store and register it as a bean. The
[Spring adapter guide](./packages/spring.md) describes the atomic `insertOrRead` contract
and compound-cursor pagination. Spring registers both sync endpoints when the bean is present.

### Any other backend

Implement the [protocol spec](./protocol.md) directly — two endpoints, any language, any database.

---

## What happens at runtime

1. `provideSync` starts `SyncEngine` on app init.
2. Every 10 s: push queued outbox rows → pull deltas per channel.
3. Pulled mutations apply to IndexedDB with the configured merge policy. The default uses `updatedAt` or `clientTs` and tracks winners for ties.
4. `syncCollection` signals re-emit → components re-render.
5. Offline: writes queue in outbox, pulls are skipped. On reconnect, the next cycle catches up automatically.
