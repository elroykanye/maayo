# Field Notes

A small local reference app for Maayo. It uses a vanilla browser UI, IndexedDB,
the Express adapter, and SQLite. Personal notes are writable. Shared notes
are a read-only board governed by a server-side grant.

## Run it

Use Node 22.13 or later and pnpm. From the Maayo repository root, run:

```sh
pnpm install --frozen-lockfile
pnpm exec nx run-many -t build -p @maayo/client @maayo/express
pnpm --filter @maayo/offline-notes start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). SQLite stores the notes and
the shared-access revision in `.data/notes.sqlite` beside this app. Override
the path with `MAAYO_NOTES_DB` and the port with `MAAYO_NOTES_PORT`.

## Try the workflow

1. Open the Personal and Shared boards while connected. Wait for sync to finish.
2. In the same tab, set the browser network to **Offline**. Create a personal
   note and edit it. The note appears immediately and the queued write count grows.
3. Return the browser to **Online**. Reconnect triggers a sync cycle. Look for
   the queued count to reach zero and the edited note to be labelled **Synced**.
4. Open the Shared board in a second tab. In the first tab, select **Revoke
   access**. The shared notes disappear from both tabs after revalidation.
   Personal notes stay available.
5. Select **Restore access**. Maayo reloads the Shared board from the new
   projection revision.

## Follow the implementation

| Responsibility | Where to read |
| --- | --- |
| Local writes and rendering | [public/app.mjs](public/app.mjs) calls `enqueue` and renders the IndexedDB replica with pending edits overlaid from the outbox. After the server echoes a write, Maayo materializes it into the notes table. |
| Authorization and wire routes | [server.mjs](server.mjs) resolves the local session, authorizes each board, and mounts Maayo's sync routes. A browser tab revalidates grants before each explicit sync. |
| Atomic mutation receipts and replay | [store.mjs](store.mjs) allocates receipt times under SQLite's write lock and preserves the original row and timestamp on duplicate delivery. Replay orders by receipt time and mutation ID within a board. |
| Checkpoint and access change | The store reads checkpoint rows and the cursor from one consistent view. The server includes the current projection revision. The browser calls `engine.evict('shared')` after revocation and subscribes again with a new revision after a re-grant. |

This is a loopback teaching app with one local demo session and a grant toggle.
An application that exposes its server to other users supplies its own
authentication and authorization. The offline exercise uses an already-loaded
page. Each tab learns server-side grant changes when it can revalidate.

## Verify

```sh
pnpm --filter @maayo/offline-notes test
pnpm --filter @maayo/offline-notes test:browser
```

The browser command uses local Chromium. Set `MAAYO_CHROME_PATH` to choose a
binary and `MAAYO_CHROME_NO_SANDBOX=1` when running in an isolated environment
without a usable Chromium sandbox. The test checks actual offline networking,
the server's two persisted writes, revocation in two open tabs and IndexedDB,
re-grant, and the mobile layout.
