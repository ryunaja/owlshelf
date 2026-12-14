# owlshelf — the app

Local-first inventory for a household: profiles (shelves), locations, items with photos.
Everything lives in IndexedDB on the device; devices that share a shelf sync through a relay
that only ever sees ciphertext. No accounts, no server-side data, no payment.

The sync/relay/backup subsystem has its own document: [`owlshelf-sync.md`](owlshelf-sync.md).
Deployment: [`DEPLOYMENT.md`](DEPLOYMENT.md). The previous version of this file, which
described the pre-Dexie data layer, is in
[`docs/archive/DOCUMENTATION-pre-sync.md`](docs/archive/DOCUMENTATION-pre-sync.md).

## Stack

React 19 + TypeScript + Vite, Tailwind v4, Dexie 4 (IndexedDB), `fflate` (the export ZIP),
`uqr` (the join QR), `framer-motion`, `lucide-react`. PWA via `vite-plugin-pwa`. The relay is
FastAPI + uvicorn (`backend/`). No state library: live queries are Dexie's `liveQuery` wrapped
in `src/lib/hooks.ts`.

## Run

```bash
cd frontend/owlshelf
npm install
npm run dev        # http://localhost:5173
npm run build      # tsc -b && vite build  → dist/
npm run harness    # 579 checks against the shipped modules, no browser needed
npm run lint       # eslint .
cd ../../backend && .venv/bin/python -m pytest -q   # 285
```

On this machine prefix every Node command with `env -u LD_LIBRARY_PATH`. A phone must reach
the app over **HTTPS** (or localhost): `crypto.subtle` is undefined on `http://<LAN-IP>`, so
join, profile creation and every signed control op fail there. Use the tunnel.

## Navigation

`src/App.tsx` is the whole router: two pieces of state (`selectedProfileId`,
`selectedLocationId`) choose one of four pages, and dialogs overlay them. No URL routing —
a reload returns to the profile list, which is deliberate for a local app.

| Page | Shows |
| --- | --- |
| `ProfileSelectPage` | the shelf list; create a profile, join by QR, load a backup |
| `LocationSelectPage` | a shelf's locations with counts |
| `InventoryPage` | one location's items, with search, add, move, delete |
| `GlobalSearchPage` | search across a shelf's items |

Dialogs live in `src/components/`: `items/` (add, detail, move), `layout/` (add location,
add profile, sidebar, topbar), `rooms/` (join, share + QR, sync-status pill, restore, import,
and `LegacyDataNotice`). `src/dev/` holds the SyncPanel and its store — development only.

## Data model (`src/types/item.ts`)

- `AccountType = "personal" | "business"` — a label on a profile, **not a paid tier**. Nothing
  in the app gates anything on it, and there is no purchase or licence anywhere.
- `ItemType = string` — free-form; the six presets are UI suggestions.
- `Condition = 1 | 2 | 3 | 4 | 5`.
- `Profile { id, name, type, avatarEmoji }` — `profile.id` IS the room id, one room per profile.
- `Location { id, profileId, name, icon, description }`.
- `Item { id, profileId, locationId, name, subtitle, description, category, itemType, stock,
  condition, tags, imageUrl }` — `imageUrl` is `idb://<sha256>` for a local blob, or a
  `data:`/`https:` URL.

Rows also carry three columns the app never renders as fields: `winner` (the total-order key
that decided this row), `deletedAt` (null = live; a tombstone is a row state, not an absence)
and `profileId` (minted from the room, never payload-writable). They belong to the reducer.

## Data layer

- **`owlshelf-db`, Dexie v2** (`src/lib/db.ts`, schema in `src/lib/stores.ts`): the row tables
  (`profiles`, `locations`, `items`) plus `ops`, `outbox`, `pending`, `quarantine`, `snapshots`,
  `files`, `meta`. v1 is declared only so a database created by this branch's first build still
  opens.
- **One writer.** Tabs never write rows. They send a *command* over the port to the worker
  (or the leader tab), which executes it in one transaction — minting an op, applying it, and
  queueing it for delivery. `src/lib/cmd.ts` is the command set; `src/lib/worker/` is the host
  and the fallback ladder.
- **Reads are live queries.** `useLiveQuery` over Dexie, so a row written by the worker
  repaints every open view without a refresh.
- **The legacy database is disclosed, not migrated.** If `inventoryDB` (the pre-Dexie build)
  has rows, first run says so and offers a JSON download; nothing is read into the new schema
  and nothing is deleted (`src/lib/legacyNotice.ts`).

## What is deliberately absent

No login, no server-side rows, no plaintext media off-device, no telemetry, no payment, no
mailbox. Media is compressed at capture (WebP q0.8) and fetched on demand from a peer.
