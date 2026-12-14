# OwlShelf — Podman deployment plan (Frontend + Relay)

**Status:** 2026-11-24. Supersedes the TLS-on-origin procedure in the old
frontend `Containerfile` (which copied `origin.pem` / `origin.key` into nginx and
listened on 443). **Cloudflare Tunnel terminates TLS and runs on the HOST — it
is not a container.** Only two containers exist, the PWA and the relay, and
neither holds a certificate or publishes a port.

Plan references: §10.3 (perimeter), §11.2 (Cloudflare limits), §15.18/O1–O4
(config, metrics, units, logs), and gaps G2/G4/G5 in the
[`backend/README.md`](backend/README.md) review ledger.

---

## 1. Topology — host cloudflared, one pod, two containers

```
          Internet (HTTPS / WSS)   ← TLS terminated at Cloudflare edge
                        │
              cloudflared ON THE HOST
              (systemd service, outbound-only tunnel)
                        │
              ┌─────────┴──────────┐
              ▼                    ▼
      127.0.0.1:8090        127.0.0.1:8092
      (frontend)            (relay)
              │                    │
   ┌──────────┴────────────────────┴─────────────────────┐
   │  Podman pod "owlshelf" — HOST network namespace      │
   │    frontend container   nginx, static PWA, no TLS    │
   │    relay container      uvicorn --workers 1, no TLS  │
   │    (both bind 127.0.0.1; no published ports)         │
   └─────────────────────────────────────────────────────┘
   Host firewall: DENY ALL INBOUND. SSH via Tailscale only.
```

| Component | Runs where | Listener | TLS |
|---|---|---|---|
| `cloudflared` | **host** (systemd) | nothing listens; outbound only | CF edge |
| `frontend` | container in pod | `127.0.0.1:8090` plain HTTP | none |
| `relay` | container in pod | `127.0.0.1:8092` plain HTTP/WS | none |

### Why host networking is load-bearing (do not substitute a private pod netns)

The relay trusts `CF-Connecting-IP` only when the socket's peer is loopback
(`client_ip()` in `endpoint.py`). With cloudflared on the host and a **host-network**
pod, cloudflared dials `127.0.0.1:8092` and the relay sees a loopback peer — so
`RELAY_TOPOLOGY=tunnel` works and each real user gets their own IP bucket
(gap G2 stays fixed).

If you instead use a private pod network with published ports, the relay sees the
CNI gateway address, the forwarded-header check fails, **every user shares one
bucket, and `CONNS_PER_IP=3` caps the whole relay at three sockets**. Do not do
that. If host networking is impossible on your host, the relay needs a new
"trusted proxy address" knob — ask for it rather than publishing ports.

Non-negotiables:

- **No certificates in images.** Cloudflare Origin Certificates are obsolete
  here. Do not generate, copy or mount `origin.pem` / `origin.key`.
- **No published ports.** Both containers bind host loopback only; the firewall
  denies all inbound. There is no second TLS endpoint anywhere.
- **`--workers 1`.** The room registry is process-local; two workers split rooms
  silently (§9, audit P0-8).

---

## 2. Prerequisites

1. Rootless Podman (verified here with Podman 6.2.0 — host networking works) and
   `podman-compose` if you prefer the declarative compose file.
2. `cloudflared` **on the host**, installed and enrolled as a tunnel (systemd
   service or equivalent). No cloudflared image is needed.
3. Two hostnames, e.g. `app.example.com` and `relay.example.com`, routed through
   that tunnel, with WebSockets enabled for the relay hostname.
4. A git checkout with `backend/relay.example.toml` and `backend/compose.yaml`.

---

## 3. Cloudflare Tunnel configuration (on the host)

### 3.1 Remotely managed tunnel (token) — the simple path

In the Cloudflare dashboard, add two Public Hostname routes to your tunnel:

| Hostname | Path | Service URL | Notes |
|---|---|---|---|
| `app.example.com` | any | `HTTP://127.0.0.1:8090` | plain HTTP to the frontend container |
| `relay.example.com` | any | `HTTP://127.0.0.1:8092` | **enable WebSockets** |

**Required hardening.** The relay's `/metrics` route accepts a loopback caller,
and host cloudflared *is* loopback. Forwarding all paths therefore exposes
`/metrics` and `/healthz` publicly. Add a WAF rule on `relay.example.com`:

```
Block  if  URI Path contains  "/metrics"  or  URI Path contains  "/healthz"
```

O2 says metrics are for `127.0.0.1` only — this rule is what makes that true in
this topology.

Set the app origin (the browser's `Origin` header) — not the relay hostname:

```
ALLOWED_ORIGINS=https://app.example.com
VITE_RELAY_URL=wss://relay.example.com/ws
```

A wrong allowlist closes every WebSocket with 4401.

### 3.2 Locally managed tunnel with exact path routing (recommended)

`backend/cloudflared-config.yml.example` forwards **only** `/ws` to the relay and
sends everything else to a 404 rule, so `/metrics` is unreachable without a WAF
rule. It lives on the host at `/etc/cloudflared/config.yml` alongside the
credentials JSON; there is no container to reconfigure:

1. `cloudflared tunnel create owlshelf` → note the UUID.
2. Install config + credentials on the host with root-owned 0600/0644 modes.
3. `cloudflared tunnel route dns owlshelf app.example.com` and likewise for
   `relay.example.com`.
4. `systemctl enable --now cloudflared`.

### 3.3 Cloudflare settings that matter

- **WebSockets must be enabled** for the relay hostname (CF → Network → WebSockets).
- **How deep the relay hostname sits decides whether TLS works at all.**
  Universal SSL covers the apex and exactly one wildcard level (`*.example.com`),
  so `relay.example.com` is free but `relay.app.example.com` is not: Cloudflare
  has no certificate to present, the handshake fails with alert 40 *before* any
  ingress rule is evaluated, and the tunnel still reports healthy while every
  browser sits `offline` retrying with backoff. `openssl s_client
  -connect relay.app.example.com:443 -servername relay.app.example.com` is the
  one-command test. Two fixes cost nothing — keep the relay one label deep, or
  serve `/ws` on the app hostname with a `path: /ws` rule (§3.2) — and keeping a
  two-label name requires Total TLS / Advanced Certificate Manager on the zone
  plus a **proxied** DNS record for that hostname.
- CF's ~100 s WS idle timeout and 125 s proxy read timeout are covered by the
  relay's 30 s app-level heartbeat (§11.2).
- Edge deploys terminate WebSockets routinely; clients reconnect with backoff
  and catch-up repairs the gap. That is normal, not an error state.

---

## 4. What changed in this repository

| File | Change |
|---|---|
| `frontend/owlshelf/Containerfile` | TLS-free: no `origin.pem`/`origin.key`, no `EXPOSE 443`; `VITE_RELAY_URL` build arg; `npm ci` and Node 26 (matches `engines: >=26.3.1`). |
| `frontend/owlshelf/nginx.conf` | **New.** Plain HTTP bound to `127.0.0.1:8090`, SPA fallback, SW `no-cache`, hashed assets cached hard, `location /ws { return 404; }`. |
| `backend/compose.yaml` | Now only the **two** container services; both use `network_mode: host`; cloudflared removed. |
| `backend/cloudflared-config.yml.example` | **New.** Host-side path-routed tunnel config (§3.2). |
| `backend/tests/test_ops.py` | Compose assertions updated for host cloudflared + host networking. |
| `.gitignore` | Ignores `backend/relay.toml`, `backend/cloudflared/`, obsolete `origin.pem`/`origin.key`. |

---

## 5. Build-time vs runtime configuration

| Value | Layer | Change requires |
|---|---|---|
| `VITE_RELAY_URL` | Vite build arg, inlined into JS. **Set it for any networked release**: without it a release build has NO default relay and every unpaired room stays local (there is no dev fallback in a production bundle) | **frontend rebuild** |
| Room's own `relayUrl` | Dexie `meta` (pairing/export/rehome) | no rebuild; runtime |
| `ALLOWED_ORIGINS` | relay env / `relay.toml` | relay restart |
| Listener ports | `PORT` env for uvicorn; `listen` directive in `nginx.conf` — process-level, not relay knobs | relay restart / frontend rebuild, **and** the same numbers must move in `compose.yaml`'s healthchecks, the cloudflared ingress and §7's verification curls |
| Caps, budgets, topology, logs | `relay.toml` < env (env wins) | relay restart |

Plan §12.5 wants the relay URL repointable for CF-outage independence: the
per-room `relayUrl` is that mechanism (it wins over `defaultRelayUrl` in
`sync.ts:480`). `VITE_RELAY_URL` is only the fallback for rooms never paired — but it is
the only one a release build has, so a build without it produces an app that pairs fine and
syncs nothing until every room carries its own URL.
Changing CF hostnames means rebuilding the frontend or updating each room's URL.

---

## 6. Deploy

### 6.1 Option A — named Podman pod (recommended: two containers, one pod)

```sh
# One pod, HOST network. NO -p flags: nothing is published.
podman pod create --name owlshelf --network host

podman build -f backend/Dockerfile \
  -t localhost/owlshelf-relay:latest backend

podman build -f frontend/owlshelf/Containerfile \
  --build-arg VITE_RELAY_URL=wss://relay.example.com/ws \
  -t localhost/owlshelf-frontend:latest frontend/owlshelf

# Prepare relay config (gitignored). The container's uid is 10001.
mkdir -p /srv/owlshelf/logs && chown 10001:10001 /srv/owlshelf/logs
cp backend/relay.example.toml /srv/owlshelf/relay.toml
$EDITOR /srv/owlshelf/relay.toml        # set allowed_origins

cat > /srv/owlshelf/relay.env <<'EOF'
PORT=8092
RELAY_TOPOLOGY=tunnel
ALLOWED_ORIGINS=https://app.example.com
RELAY_CONFIG=/etc/owlshelf/relay.toml
EOF
chmod 600 /srv/owlshelf/relay.env

# Relay: RELAY_HOST defaults to 127.0.0.1, so it binds host loopback on the PORT
# set in relay.env (8092).
podman run -d --pod owlshelf --name relay --restart unless-stopped \
  --env-file /srv/owlshelf/relay.env \
  --memory 512m --cpus 1.5 \
  -v /srv/owlshelf/relay.toml:/etc/owlshelf/relay.toml:ro,Z \
  -v /srv/owlshelf/logs:/var/log/owlshelf:z \
  --health-cmd "python -c \"import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8092/healthz',timeout=2).status==200 else 1)\"" \
  localhost/owlshelf-relay:latest

# Frontend: nginx.conf listens on 127.0.0.1:8090 only.
podman run -d --pod owlshelf --name frontend --restart unless-stopped \
  --memory 256m --cpus 0.5 \
  --health-cmd "wget -q -O /dev/null http://127.0.0.1:8090/" \
  localhost/owlshelf-frontend:latest

# cloudflared is ALREADY running on the host. Do not start a container for it.
# Just ensure its config points at 127.0.0.1:8090 and 127.0.0.1:8092 (§3).
```

Both containers share the pod's (host) network namespace but remain separate
containers with separate resource limits, images and restart policies. No
two-phase start is needed — neither joins another container's netns.

### 6.2 Option B — `podman-compose` (declarative, no named pod)

```sh
cd backend
cp relay.example.toml relay.toml
$EDITOR relay.toml

cat > .env <<'EOF'
ALLOWED_ORIGINS=https://app.example.com
VITE_RELAY_URL=wss://relay.example.com/ws
EOF
chmod 600 .env

podman-compose --project-name owlshelf up -d --build
podman-compose --project-name owlshelf ps
```

Compose uses `network_mode: host` on both services, which is the same netns
behaviour as Option A (containers share the host network, not an explicit pod).
`.env` and `relay.toml` are gitignored. Never commit tunnel credentials.

---

## 7. Verification (four layers)

```sh
# 1. Pod and containers
podman ps --filter pod=owlshelf
podman inspect --format '{{.State.Health.Status}}' relay
podman inspect --format '{{.State.Health.Status}}' frontend

# 2. Host loopback: exactly the addresses cloudflared dials
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/       # 200
curl -sI http://127.0.0.1:8090/sw.js | grep -i '^cache-control'      # no-cache
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/ws     # 404
curl -s http://127.0.0.1:8092/healthz                                 # JSON
curl -s http://127.0.0.1:8092/metrics | head -3                       # metrics

# 3. Internet (TLS is CF's job; origin paths are clean)
curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/            # 200
curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/ws          # 404
curl -sS -o /dev/null -w '%{http_code}\n' https://relay.example.com/metrics   # 404 (WAF/path)
curl -sS -o /dev/null -w '%{http_code}\n' https://relay.example.com/healthz   # 404

# 4. Wire behaviour: a real browser connects
#    Open https://app.example.com/?sync=1 → CONNECT → watch:
podman logs relay 2>&1 | grep '"event":"admitted"'
```

Note from the actual container test: a request that reaches the relay through a
forwarded port is logged with a non-loopback peer and `/metrics` returns 404 —
that is the O2 guard working, not a broken endpoint. Only host loopback (where
cloudflared lives) gets metrics.

**uvicorn's `WebSocket /ws [accepted]` is NOT evidence of success** — it fires
before admission checks. Look for the JSON `admitted` event with `roomHash`,
`keyGen` and `ip`. A client showing `offline` while the console shows
`[accepted]` was refused; the `refused` event names the code: 4401 origin,
4402 handshake, 4403 room cap, 4404 rotated room.

A 4401 after this deployment almost always means `ALLOWED_ORIGINS` is still
`http://localhost:5173` or the app was opened through a different hostname than
the allowlist.

---

## 8. Operations

- **Logs (O4).** JSON lines `{ts, level, event, connId?, roomHash?, bytes?,
  error?}`. The relay rotates to `/var/log/owlshelf/relay.log` at 100 MB × 5;
  14-day *time* retention is host logrotate/journald policy, not the Python
  handler. Add `--log-opt max-size=100m --log-opt max-file=5` and a journald
  vacuum. Never log payloads or keys — the formatter uses an allowlist.
- **Metrics (O2).** Loopback-only. Scrape `http://127.0.0.1:8092/metrics` from
  the host (cloudflared's network) — it is not published and not tunneled.
- **Upgrades.** Build new images, then recreate the two containers with the new
  tag (`podman rm -f relay && podman run …`; or `podman-compose up -d --build`).
  The relay holds no durable state — a restart only delays delivery; client
  outboxes resume it.
- **Rollback.** Keep the previous image tag and restart it. No server-side
  migration exists, so browser data is unaffected.
- **Backups.** No server data to back up by design. Users' shelves live in
  IndexedDB; the §8.3 export file is the only backup. Never market sync as
  backup (§3); the sole-copy warning is mandatory.
- **Tuning.** `relay.toml` with env overrides. Prefer `SHED_POLICY=drop` (§10.1);
  `disconnect` exists only for Gate G measurement.

---

## 9. What this deployment deliberately does NOT do

- No TLS certificates, no `ssl_certificate`, no port 443 in either image.
- No cloudflared container — it is a host service.
- No published ports, no inbound firewall exceptions, no private-pod port mapping.
- No database, no persisted ops/cursors/keys on the server.
- No license key, no revoked-token file, no mailbox store: this release is the free tier.
  `LICENSE_VERIFY_PUBKEY` and `REVOKED_TOKENS_FILE` are deliberately absent from the relay
  config, so it cannot imply it authorises anything. The mailbox is a later product.
- No multi-worker relay, no Redis, no load balancer.
- No `moved` redirect unless you fill in `[moved]` in `relay.toml` (G5).

## 10. Gate G status — be honest

The 579-check client harness and backend pytest suite pass, including one real
client↔relay integration run. That is **not** Gate G. Still outstanding: the
WebKit/iOS/Android browser matrix, multi-tab and PWA+tab dual workers, real
BFCache and reconnect storms, and relay load measurements replacing §11's model.
The pairing UI now exists (Share on the shelf screen, Join on the profile list),
so a second device is added by invite rather than by the panel's unsigned
hand-off — but no second device has been run through it yet. A successful
deployment is not a signed-off release.

**The runnable list is [`docs/archive/owlshelf-gate-backlog.md`](docs/archive/owlshelf-gate-backlog.md)
(the procedures), summarised in [`owlshelf-sync.md`](owlshelf-sync.md) §5.2.** `RW-G1`–`RW-G11`
are Gate G,
`RW-X1`–`RW-X5` are the calendar items (24 h reaping, 14-day retention, months of
storage growth), and `RW-G8` is the one that replaces §11's numbers with
measurements taken on this box. Before any of those runs, note the two
prerequisites it lists: `/metrics` has no byte counters yet, and there is no load
generator.
