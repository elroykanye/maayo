# Maayo

> *Maayo* (Fulfulde: "river") — offline-first sync between a local device store and any backend.

[![CI](https://github.com/elroykanye/maayo/actions/workflows/ci.yml/badge.svg)](https://github.com/elroykanye/maayo/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Maayo is for applications that need to work without a network connection. Local writes go into an IndexedDB outbox immediately and sync to your server whenever connectivity returns. The base protocol uses two HTTP endpoints. Servers that prune history can also offer checkpoints or snapshot packs for recovery.

## Packages

| Package | Version | Downloads | Description |
|---------|---------|-----------|-------------|
| [`@maayo/protocol`](https://www.npmjs.com/package/@maayo/protocol) | [![npm](https://img.shields.io/npm/v/@maayo/protocol?style=flat-square)](https://www.npmjs.com/package/@maayo/protocol) | [![downloads](https://img.shields.io/npm/dm/@maayo/protocol?style=flat-square)](https://www.npmjs.com/package/@maayo/protocol) | Shared protocol contracts — zero runtime deps |
| [`@maayo/client`](https://www.npmjs.com/package/@maayo/client) | [![npm](https://img.shields.io/npm/v/@maayo/client?style=flat-square)](https://www.npmjs.com/package/@maayo/client) | [![downloads](https://img.shields.io/npm/dm/@maayo/client?style=flat-square)](https://www.npmjs.com/package/@maayo/client) | Core engine: outbox, push/pull, LWW |
| [`@maayo/react`](https://www.npmjs.com/package/@maayo/react) | [![npm](https://img.shields.io/npm/v/@maayo/react?style=flat-square)](https://www.npmjs.com/package/@maayo/react) | [![downloads](https://img.shields.io/npm/dm/@maayo/react?style=flat-square)](https://www.npmjs.com/package/@maayo/react) | React / Next.js hooks |
| [`@maayo/angular`](https://www.npmjs.com/package/@maayo/angular) | [![npm](https://img.shields.io/npm/v/@maayo/angular?style=flat-square)](https://www.npmjs.com/package/@maayo/angular) | [![downloads](https://img.shields.io/npm/dm/@maayo/angular?style=flat-square)](https://www.npmjs.com/package/@maayo/angular) | Angular signals + DI |
| [`dev.maayo:maayo-spring`](docs/packages/spring.md) | [GitHub Packages](https://github.com/elroykanye/maayo/packages) | — | Spring Boot autoconfiguration |

## How it works

```
Browser                                    Server (any DB)
─────────────────────────────────────      ─────────────────────────
write → _outbox (IndexedDB)
               ──── POST /sync/mutations ──→  store mutation + timestamp
               ←─── GET  /sync/changes   ───  deltas since cursor
apply to local tables ←
update cursor ←
```

Writes are durable once the outbox write resolves. To show pending edits immediately, render them over the local replica as the Field Notes app does. On reconnect, the engine pushes queued writes, then pulls changes. Apps with log retention can configure checkpoint or snapshot pack recovery.

## Quick start

### React / Next.js

```bash
npm install @maayo/react @maayo/client dexie
```

```tsx
'use client';

import { SyncProvider, useCollection } from '@maayo/react';

type Student = { id: string; name: string };
const syncConfig = {
  baseUrl: 'https://api.example.com',
  dbName: 'myapp-org-abc-user-42',
  channels: ['org:abc'],
  tables: { Student: 'id' },
};

export default function App() {
  return (
    <SyncProvider config={syncConfig}>
      <StudentList />
    </SyncProvider>
  );
}

function StudentList() {
  const students = useCollection<Student>('Student');
  return students.map(student => <div key={student.id}>{student.name}</div>);
}
```

### Angular

```bash
npm install @maayo/angular @maayo/client dexie
```

```ts
// app.config.ts
import type { ApplicationConfig } from '@angular/core';
import { provideSync } from '@maayo/angular';

export const appConfig: ApplicationConfig = {
  providers: [
    provideSync({
      baseUrl: 'https://api.example.com',
      dbName: 'myapp-org-abc-user-42',
      channels: ['org:abc'],
      tables: { Student: 'id' },
    }),
  ],
};
```

```ts
import { Component } from '@angular/core';
import { injectSyncStatus, syncCollection } from '@maayo/angular';

type Student = { id: string; name: string };

@Component({
  selector: 'app-student-list',
  template: '@for (student of students(); track student.id) { <p>{{ student.name }}</p> }',
})
export class StudentListComponent {
  readonly students = syncCollection<Student>('Student');
  readonly status = injectSyncStatus();
}
```

### Spring Boot server

Add `dev.maayo:maayo-spring` and configure storage and authorization for your application. [Spring adapter setup](docs/packages/spring.md)

The same browser client works with other server platforms that implement the wire contract. [Protocol specification](docs/protocol.md)

## Framework support

| Frontend | Support |
|----------|---------|
| React 18+ | `@maayo/react` |
| Next.js (App Router / Pages) | `@maayo/react` + `'use client'` |
| Angular 17+ | `@maayo/angular` |
| Vue / Nuxt | `@maayo/client` directly (Vue adapter planned) |
| Svelte / vanilla JS | `@maayo/client` directly |

| Backend | Support |
|---------|---------|
| Spring Boot | [`dev.maayo:maayo-spring`](docs/packages/spring.md) |
| Express | [`@maayo/express`](packages/express/README.md) |
| NestJS | [`@maayo/nest`](packages/nest/README.md) |
| Python / FastAPI / Django | Implement 2 endpoints — [protocol spec](docs/protocol.md) |
| Go, Rails, Laravel, any | Implement 2 endpoints — [protocol spec](docs/protocol.md) |

## Docs

- [Getting Started](docs/getting-started.md)
- [Core Concepts](docs/concepts.md)
- [Protocol Specification](docs/protocol.md)
- [Architecture and integration](docs/architecture.md)
- [Runnable Field Notes app](apps/offline-notes/README.md)

## License

MIT
