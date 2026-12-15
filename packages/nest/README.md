# @maayo/nest

[![npm version](https://img.shields.io/npm/v/@maayo/nest?style=flat-square)](https://www.npmjs.com/package/@maayo/nest)
[![npm downloads](https://img.shields.io/npm/dm/@maayo/nest?style=flat-square)](https://www.npmjs.com/package/@maayo/nest)
[![CI](https://github.com/elroykanye/maayo/actions/workflows/ci.yml/badge.svg)](https://github.com/elroykanye/maayo/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](https://github.com/elroykanye/maayo/blob/main/LICENSE)

NestJS adapter for [Maayo](https://github.com/elroykanye/maayo) — wires `POST /sync/mutations` and `GET /sync/changes` into your NestJS application with a single `MaayoModule.forRoot()` call.

Requires NestJS 10+.

## Install

```bash
npm install @maayo/nest @maayo/protocol
```

## Quick start

### 1. Implement `MaayoStore`

Maayo is database-agnostic. Implement the `MaayoStore` interface using any ORM:

```ts
import { Injectable } from '@nestjs/common';
import type { MaayoStore, SavedMutation } from '@maayo/nest';
import type { Mutation } from '@maayo/protocol';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { MutationRecord } from './mutation-record.entity';

@Injectable()
export class TypeOrmMaayoStore implements MaayoStore {
  constructor(
    @InjectRepository(MutationRecord)
    private readonly repo: Repository<MutationRecord>,
  ) {}

  // PostgreSQL with a unique constraint on the physical maayo_id column.
  async insertOrRead(mutations: Mutation[]): Promise<SavedMutation[]> {
    const ordered = [...mutations].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const receivedAt = new Date();
    return this.repo.manager.transaction('READ COMMITTED', async (manager) => {
      const repo = manager.getRepository(MutationRecord);
      const ids = ordered.map(({ id }) => id);
      await repo.createQueryBuilder().insert()
        .values(ordered.map(({ id, ...mutation }) => ({ ...mutation, maayoId: id, receivedAt })))
        .onConflict('(maayo_id) DO NOTHING')
        .execute();
      const records = await repo.findBy({ maayoId: In(ids) });
      return records.map(({ maayoId, receivedAt, ...mutation }) => ({
        mutation: { ...mutation, id: maayoId },
        receivedAt,
      }));
    });
  }

  async findChanges(channel: string, since: Date | null, limit: number): Promise<SavedMutation[]> {
    const qb = this.repo.createQueryBuilder('m')
      .where('(m.channel = :ch OR m.channel LIKE :prefix)', { ch: channel, prefix: `${channel}/%` })
      .orderBy('m.receivedAt', 'ASC')
      .addOrderBy('m.maayoId', 'ASC')
      .limit(limit);
    if (since) qb.andWhere('m.receivedAt > :since', { since });
    const records = await qb.getMany();
    return records.map(r => ({ mutation: r as unknown as Mutation, receivedAt: r.receivedAt }));
  }

  async findChangesByCursor(
    channel: string,
    since: Date,
    lastMutationId: string,
    limit: number,
  ): Promise<SavedMutation[]> {
    const records = await this.repo.createQueryBuilder('m')
      .where('(m.channel = :ch OR m.channel LIKE :prefix)', { ch: channel, prefix: `${channel}/%` })
      .andWhere('(m.receivedAt > :since OR (m.receivedAt = :since AND m.maayoId > :lastMutationId))', {
        since,
        lastMutationId,
      })
      .orderBy('m.receivedAt', 'ASC')
      .addOrderBy('m.maayoId', 'ASC')
      .limit(limit)
      .getMany();
    return records.map(r => ({ mutation: r as unknown as Mutation, receivedAt: r.receivedAt }));
  }
}
```

Upgrade custom stores by implementing `insertOrRead`. Return the original committed record
and receipt timestamp for each request ID. Keep the unique constraint in the database so
multiple application instances share the same guarantee.

### 2. Register `MaayoModule` in your app

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { MaayoModule } from '@maayo/nest';
import { TypeOrmMaayoStore } from './maayo.store';

@Module({
  imports: [
    MaayoModule.forRoot({
      store: new TypeOrmMaayoStore(/* inject repo */),
    }),
  ],
})
export class AppModule {}
```

Or with async options (recommended for DI):

```ts
MaayoModule.forRootAsync({
  imports: [TypeOrmModule.forFeature([MutationRecord])],
  useFactory: (store: TypeOrmMaayoStore) => ({ store }),
  inject: [TypeOrmMaayoStore],
})
```

That's it. Your NestJS app now serves:
- `POST /sync/mutations`
- `GET /sync/changes`

## API

### `MaayoModule.forRoot(options)`

| Option | Type | Description |
|--------|------|-------------|
| `store` | `MaayoStore` | Required. Your persistence implementation. |
| `authorizer` | `ChannelAuthorizer` | Optional. Channel-level RBAC. Defaults to permit-all. |
| `defaultLimit` | `number` | Max mutations per changes page. Default `500`. |
| `checkpointProvider` | `CheckpointProvider` | Optional. Builds a consistent authorized snapshot and safe retention boundary. |
| `checkpointProjectionKey` | `CheckpointProjectionKeyResolver` | Required with the provider; partitions artifacts by every authorization input. |

### `MaayoStore` interface

| Method | Description |
|--------|-------------|
| `insertOrRead(mutations)` | Atomically insert each ID or return its existing row and original receipt timestamp |
| `findChanges(channel, since, limit)` | Return the first page for a channel and sub-channels, ordered by `(receivedAt, id)` |
| `findChangesByCursor(channel, since, lastMutationId, limit)` | Optional source-compatible seam required for continuation pages; continue strictly after the pair |
| `isCursorRetained(channel, since, lastMutationId)` | Required when replay history is archived; return false before any unsafe partial tail is read |

The endpoint accepts either neither cursor field or both `since` and `lastMutationId`. Incomplete or
invalid cursors return `400`. A continuation against a store without `findChangesByCursor` returns
`501` rather than falling back to timestamp-only pagination.

### `ChannelAuthorizer` interface

Apply your authentication guard to the Maayo routes so it verifies the token
and sets `req.user` before authorization runs. This example uses the authenticated
domain identity as `authorIdentityId` and grants access to the named channel and
its slash-delimited descendants.

```ts
import { Injectable } from '@nestjs/common';
import type { ChannelAuthorizer } from '@maayo/nest';

@Injectable()
export class JwtChannelAuthorizer implements ChannelAuthorizer {
  resolveAuthorIdentityId(req: unknown) {
    return this.user(req)?.id ?? null;
  }

  canPush(req: unknown, channel: string) {
    return this.canPull(req, channel);
  }

  canPull(req: unknown, channel: string) {
    return this.user(req)?.grants?.some(
      (grant) => channel === grant || channel.startsWith(`${grant}/`),
    ) ?? false;
  }

  private user(req: unknown) {
    return (req as { user?: { id: string; grants?: string[] } } | undefined)?.user;
  }
}
```

## Related

- [`@maayo/client`](https://www.npmjs.com/package/@maayo/client) — browser sync engine
- [`@maayo/react`](https://www.npmjs.com/package/@maayo/react) — React / Next.js hooks
- [`@maayo/angular`](https://www.npmjs.com/package/@maayo/angular) — Angular signals adapter
- Spring Boot adapter — [GitHub Packages](https://github.com/elroykanye/maayo/packages) (`dev.maayo:maayo-spring`)
