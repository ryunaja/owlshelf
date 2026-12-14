# owlshelf

personal inventory tracking system for all.

Local-first shelf: items, locations and photos live in IndexedDB on the device, and two or
more devices that share a shelf keep each other in sync through a self-hosted relay that only
ever sees ciphertext. No account, no plaintext on the server.

## Deployment

Podman deployment of the PWA and the relay behind a Cloudflare Tunnel (TLS terminated at
Cloudflare; no certificates or published ports in either image): see
[DEPLOYMENT.md](DEPLOYMENT.md). The compose unit list lives in
[`backend/compose.yaml`](backend/compose.yaml).

## Documentation

- [`owlshelf-sync.md`](owlshelf-sync.md) — **start here.** The sync/backup/relay subsystem as
  built, the rules that must not be re-derived, the release checklist, and what is not built.
- [`DEPLOYMENT.md`](DEPLOYMENT.md) — how to run the relay and the PWA, and what the deployment
  deliberately does not do.
- [`DOCUMENTATION.md`](DOCUMENTATION.md) — the app itself: routes, components, data layer.
  Predates the sync work; accurate for the UI, stale where it describes the old raw-IDB layer.
- [`backend/README.md`](backend/README.md) — how to run the relay, its knobs, and the G1–G7
  review ledger.
- [`docs/archive/`](docs/archive/) — the design spec, the divergence ledger, the real-world
  gate procedures, the succession design and the relay gap narratives. Historical: read for
  *why*, not for current state.

## Development

```bash
cd frontend/owlshelf && npm install && npm run dev      # http://localhost:5173
cd frontend/owlshelf && npm run harness                # 588 checks, no browser needed
cd backend && .venv/bin/python -m pytest -q            # 288
```

On this machine Node needs `env -u LD_LIBRARY_PATH` (a system library path shadows the
bundled one). [`owlshelf-sync.md`](owlshelf-sync.md) §5.1 lists all five checks to run before
claiming a change is done.
