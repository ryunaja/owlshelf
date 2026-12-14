---
name: "owlshelf-sync-plan"
title: "owlshelf — Dexie Migration + Peer Sync Plan"
type: "text/markdown"
---

# owlshelf — Dexie Migration + Peer Sync Plan

> ## 📍 Read this first if you are implementing
>
> `owlshelf-code-vs-plan.md` records every place the shipped code and this plan
> disagree: wire fields §15.4 does not list, constants whose plan values cannot
> be literal, mechanism substitutions, and the gaps the code still owes. Read it
> before you "fix" code to match a sentence here — several sentences are the
> older of the two.

> ## ⚠️ Audit provenance (2026-11-18) — this plan has been REWRITTEN
>
> An external audit of the previous version found eight P0 stop-ship defects: no  
> migration/baseline ops (preexisting data never syncs; deterministic seed IDs  
> collide), an op schema whose own queries cannot run, a wrapping/ignored/  
> persisted-nowhere HLC, an arrival-order reducer that diverges replicas, a  
> catch-up that returns no history and strands offline ops, a rotation that hands  
> the new key to the revoked device, a relay that can forge durable ops and leak  
> across rooms, and dead rotation/alias logic. **The verdict was accepted; this**  
> **document is the rewrite.** It implements the audit's minimum coherent redesign:
>
> - UUID `opId` identity + contiguous per-author `authorSeq` (no local auto-increment on the wire)
> - Single-writer worker: one clock, one sequence allocator, local ops go through the SAME reducer as remote ops
> - Persisted HLC with correct receive rule, validation, and no masked counter
> - Tombstone reducer over the total order `(hlcTs, hlcCounter, deleteRank, deviceId, opId)`
> - Durable outbox + targeted, chunked, contiguous-prefix catch-up with end digests
> - Room-bound AEAD envelopes + per-device-signed control ops (relay cannot forge durable state)
> - Revoke → rotate → **ALL members re-pair** (no grace, no key broadcast)
> - Migration-first build order: baseline ops and ID remap in the FIRST sync-capable version
>
> Execution follows the audit's 7-step order (§2); verification follows its gates  
> A–H (§13), scoped by tier. Superseded skeletons were deleted, not annotated: if  
> any section contradicts the audit, the audit wins until this file is fixed.
>
> **Review 2 (2026-11-18, `owlshelf-dexie-migration-+-peer-sync-plan-review.md`):** a second  
> external review accepted the architecture and the plan's factual claims about the source,  
> but found the skeletons still carrying 10 blocking defects plus 8 P1s. All were triaged as  
> genuine and fixed in place (pass 3): re-pair QR without `keyGen` and without a roster trust  
> anchor, two disjoint connection-ID spaces (client-minted vs relay-minted, so `to:` never  
> addressed a peer), an outbox that could neither enumerate (`where("state")` with no  
> `state` index, Dexie-source-verified) nor drain (no ack ever arrived), a cursor that could  
> regress on below-prefix ops and never repair via re-delivery, a `resolve` that spread  
> `{keep, content}` into the row, a table allowlist that existed only as a comment,  
> `hlcReceive` defined but never called, `requireRoomFor` reading `nextAuthorSeq` outside  
> the mint transaction, and a migration that left duplicate legacy rows live while remapping  
> `profile.id` away from its `roomId`. Its Dexie schema questions were verified against the  
> library source: `files: "&[roomId+hash]"` and `pending` are valid compound primary keys;  
> the outbox fix adds the `state` index. The review's correction checklist (its §8) is now  
> encoded in the gates; its verdict, "not implementation-safe yet", stood until these fixes.
>
> **Audit 2 (2026-11-18, `owlshelf-dexie-migration-+-peer-sync-plan-audit-2.md`):** a third  
> external audit EXECUTED the plan's skeletons against Dexie 4.4.7 + fake-indexeddb  
> (Node 26.3.1) instead of only reading them. Verdict: 2 of the review's 10 blockers fully  
> fixed, 4 fixed-with-residual, 4 partial — and the pass-3 fixes introduced 5 new P0s. Two  
> of those (an unbound `room` and an undefined `anchorPacked` in `createProfile`, and a  
> `qr.key`/`roomKey` field mismatch) were regressions from this file's own pass-3 edits;  
> they are owned and fixed here. Executed confirmations: cursor no-regress/gap-drain/dup-  
> freeze, flat `resolve` materialization, `outbox.where("state")`, `&unique` dedup, compound  
> PKs, `visible({deletedAt: 0})`, the real `hlcReceive` max rule. All 21 numbered findings  
> (N1–N21) were triaged as genuine and fixed in place (pass 4); the executed-verification  
> failures (staging store absent from the schema, baseline ops staged-then-dropped, migrated  
> room missing `roomKey`, a hostile far-future MAX_COUNTER op bricking local mints for ~24h)  
> are corrected in §6.1–§6.7 below. Its verdict, "still not implementation-safe", stood  
> until these fixes.
>
> **Pass 5 (2026-11-18, owner decision):** the code skeletons are REPLACED by behavioral  
> specifications throughout §6–§9. Rationale: a syntax or logic error in an implementation  
> is cheap to find and fix later with clear debug output, but a WRONG DESIGN committed to  
> code is expensive to unwind — so the design of record is prose: every invariant,  
> validation, ordering rule, and failure mode is specified as required behavior, and code  
> is written FROM these specs. Nothing was lost in the conversion: every pass-3/pass-4 fix  
> (and its audit reference) survives as a behavioral requirement; the module names stay  
> as the future file layout (§5). The gates (§13) remain the arbiter of whether any  
> implementation actually meets this spec — and per §13's binding harness rule, the  
> arbiter is EXECUTION: real Dexie under fake-indexeddb runs the shipped code from  
> step 3 onward, because the edge cases that matter (exact boundary values, coercion,  
> cross-field interactions) are exactly the ones reading cannot catch.
>
> **Audit 4 (`...audit-4.md`) + spec-gaps (companion, 2026-11-18, pass 6):** audit 4 re-adjudicated the consolidated   
> 26-defect ledger under a stricter standard — **a fix is proven only by evidence that is not the plan  **  
> **saying it is fixed** — and executed 27 harness checks. Verdict: 5 of 26 proven by execution, 5 settled by  the  
> text, 3 eliminated with the code, 12 still unproven (6 with gaps an implementer must guess at), 1 open (the  relay  
> limits stay contract-only until Gate G runs them under load). It found 23 new defects (4 P0, 7 P1, 12 P2),  seven  
> confirmed by execution. The two flagship P0s are new since pass 5: a rejected op froze its author's cursor  forever  (executed — no attacker needed, one buggy mint silenced a device for its whole room), and the pass-4  overflow-absorb  fix was ITSELF defective: the absorb wrote ts+1, one millisecond PAST the MAX_SKEW horizon it  just  enforced, splitting rooms permanently (executed). That reversal is owned: N5's throw was executed-proven,  but  its fix was not — which is the audit's whole point. The companion diagnosis is structural: **the plan is  strong  on invariants, weak on mechanisms** — roughly 12 of the 23 findings are missing spec, not wrong design. Pass  6  therefore does two things: (1) mechanism fixes D1–D6 (quarantine store + the slot-state model; reachable-set  rules  for ack/catch-up/completion; the roster epoch chain in the snapshot; an in-band rotation notice; a delete  PREDICATE  for the promote; the ack gated on `tx.oncomplete`) plus the P2 corrections and the wrong-premise  deletions (W1: `inventoryDB` never existed in any browser; W2: no old deviceId key to migrate; W3: two  missing contract deltas); and (2) a new **§15 interface appendix** — the bytes, records, and state machines  beneath the invariants. One narrow amendment to pass 5: the v2 stores declaration returns as a single checked-in  constant (`stores.ts`) plus a CI harness (audit-4 D5), because that one table has been wrong in every round and  a table cannot be executed. Everything else stays behavioral spec.

A complete implementation plan for migrating the raw IndexedDB layer in `dev/test-ui` to Dexie.js and adding stateless-relay, room-per-profile, QR-paired device sync.

**How this document is organized**


| Part           | Sections | What it answers                                                           |
| -------------- | -------- | ------------------------------------------------------------------------- |
| A. Core design | 1–4      | What we're building, in what order, and the decisions everything rests on |
| B. Client      | 5–8      | Module structure, behavioral specifications, platform rules, durability   |
| C. Relay       | 9–11     | Server design, security, capacity                                         |
| D. Execute     | 12–14    | Edge cases to build correctly, verification gates, data-path review       |
| E. Appendix    | 15       | Interface appendix: canonical encoding, wire shapes, records, state machines |


---

# Part A — Core design

## 1. Target architecture

```
Device A (Dexie + full op log)          Device B
 ├─ Room A (key kA) → profile "Personal"  │
 ├─ Room B (key kB) → profile "Business" ⟷ Relay (stateless, blind fan-out) ⟷ same rooms
 └─ Room C (key kC) → "Friend's Home"
```

- **No accounts.** A 256-bit **room key** is the "account"; QR codes (or export files) distribute it. Possession is the only authority. The room key also encrypts: every wire envelope is AEAD-sealed under it, so the relay never sees plaintext.
- **Relay stores nothing and trusts nothing.** Each device keeps the complete op history; catch-up is device-to-device gossip. The relay forwards ciphertext it cannot verify or forge.
- **Room-per-profile.** Every profile has its own room key, WebSocket, and op stream. Sharing one profile never exposes another; every message, catch-up, blob, and control op is bound to the socket's room at both relay and client.
- **Conflict policy:** deterministic last-write-wins over the total order `(hlcTs, hlcCounter, typeRank, deviceId, opId)`, where typeRank is put &lt; delete &lt; resolve; deletes leave tombstones; put-vs-delete races surface in a DERIVED conflict list (queried from the op log, never stored as row state) whose resolution is a `resolve` op (§6.4).
- **The worker is the single writer.** All sync logic AND all op minting live in a SharedWorker; tabs own UI, reads, and semantic mutation commands (§5).

**What the audit explicitly retained** (its §2, kept as architecture invariants): room-per-profile isolation; row change + op append in one transaction; one worker/leader owning synchronization; event-driven reconnect/catch-up; the honest overlap limitation; content-addressed media separate from ops; soft-delete + user-visible conflict handling; export preserving the importing device's identity; relay resource limits with no payload logging; the product-tier structure.

## 2. Execution order (audit §7 — replaces the old phase list)

The old order added sync schema and relay behavior before migration, reducer, cursor, and authorization correctness existed. New order:


| Step | Work                                                                                                                                                                                                                                                                                     | Gate to pass before advancing |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1    | **Compatibility raw-IndexedDB release** on the current bundle: `versionchange` close/reload, blocked-upgrade handling, service-worker migration hygiene, ONE manifest source (delete the duplicate, fix `48x46`, add the missing icon)                                                   | —                             |
| 2    | **Dexie adoption + resumable migration**: preserve facade/hook contracts, add deps + worker tsconfig, migrate a real copy of the legacy DB (the `inventoryDB` second-DB path is DELETED pending a user census, §6.1/W1), remap deterministic IDs and references, create room metadata, emit baseline ops/snapshot, first-run create/join/import UI. No network sync | A                             |
| 3    | **Protocol core**: single-writer HLC/authorSeq allocation, UUID ops, unique indexes, tombstone reducer, contiguous cursors, durable outbox; the execution harness (§13) is this step's FIRST deliverable — fake-indexeddb + real Dexie on Node, running the shipped modules with injectable clock/randomness, importing the v2 stores declaration from the checked-in `stores.ts` constant (audit-4 D5); permutation/property and crash tests run IN it, including every executed audit-2 regression (N5/N9/N11/N14)                                         | B                             |
| 4    | **Media, live UI, semantics**: object-URL resolver for `idb://`, legacy media policy, verified bounded transfers, live global search, tombstone filtering, async save errors, derived counts, location delete + item move semantics (same-room and cross-room)                                                             | E                             |
| 5    | **Relay + targeted catch-up**: room-bound AEAD envelopes, strict validation, connection UUIDs, heartbeats, limits, concurrent fan-out, symmetric restartable catch-up. Pairing/rotation stay OFF                                                                                         | C, D (protocol half), G       |
| 6    | **Pairing, signed roster, rotation**: QR with relayUrl, per-device identity keys, owner-signed roster epochs, revoke → rotate → re-pair, authenticated re-homing, offline-leave handling                                                                                                 | D (adversarial half)          |
| 7    | **Export, compaction, mailbox LAST**: consistent export + staged import, snapshot-plus-tail compaction and GC, then the paid mailbox as a separate product gate                                                                                                                          | F, then H                     |


**No relay enablement before gates A–D pass. No paid sales before gate H.** Sole-copy and not-backup warnings ship with step 2/3, not at the end.

**Branching:** create `feat/dexie-sync` off `dev/test-ui` (after reconciling the 2-commit drift behind `main`). Long-lived feature branch, PR per step into `dev/test-ui`; the data layer is too central to develop directly on a shared branch.

## 3. The governing decision: async delivery, tiers, and payment

> **Asynchronous delivery — a device syncing while ALL peers are offline — requires that**  
> **someone other than your devices remember the change. There is no fourth option.**


| Option               | Who remembers                                                   | Preserves                       | Concedes                                        |
| -------------------- | --------------------------------------------------------------- | ------------------------------- | ----------------------------------------------- |
| 1. Current design    | Online devices only                                             | Server holds zero user data     | Sync needs temporal overlap                     |
| 2. Sync anchor       | Your own always-on device (Pi)                                  | Everything server-side          | One piece of hardware                           |
| 3. Encrypted mailbox | Server (ciphertext only)                                        | Confidentiality (AEAD room key) | Statelessness + ack cursors state               |
| 3b. Hybrid           | Server stores last \~30 days of encrypted OPS only, never blobs | Bounded storage/exposure        | Small server state                              |
| 4. Full hosting      | Server stores everything                                        | Max convenience                 | The entire philosophy (→ Dexie Cloud territory) |


Option 1's "gap" is invisible in practice — a device missing changes while all peers are offline is a device nobody is using, and it converges the moment it's opened. Every deferred feature (Web Push, Redis, polling — §4) circles back to this same tradeoff. **Decision: option 1 (chosen), with the anchor as the escape hatch and the mailbox as the paid tier.** Caveat the audit added: "overlap closes the gap" is true only while the local database is intact. Storage eviction, device loss, or user data-clearing destroys the sole copy regardless of the sync protocol, so the product must say "not yet copied to another device" and never market sync as backup (§8.3, §12).

### 3.1 Product tiers (same protocol at every tier — but not zero client work)

Idempotent, `&[roomId+deviceId+authorSeq]`-deduplicated ops keep the wire protocol identical at every tier: a mailbox relay presents the same AEAD envelopes as a peer. **However, the old "zero client rewrite" claim is withdrawn** (audit 5.3). A mailbox needs real client work: snapshot-plus-tail negotiation when a device's required ops predate the TTL, client-side re-encryption of the backlog under a new keyGen (a ciphertext-only server cannot re-encrypt), license-token presentation, and a blob policy. Plan it as client work, not a config flip.


| Tier                    | Who remembers                                                                                       | Price        | Server cost                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------- |
| Free: stateless relay   | Nobody (overlap sync)                                                                               | Free         | \~$6/mo VPS for \~150k users (§11)          |
| Self-hosted anchor      | User's device (Docker image: frontend in headless Chromium — the sync engine already runs headless) | Free         | Zero                                        |
| Paid: encrypted mailbox | Server (ciphertext ops, TTL)                                                                        | Subscription | Storage + ack cursors + billing/support ops |


**Owner decision (2026-11-20): the Business profile type IS the paid tier.** Pricing maps onto the account type the product already has (`Profile.type: "personal" | "business"`): personal rooms stay on the free stateless relay forever; what a subscription buys for a **business** room is the encrypted mailbox. Two enforcement rules, settled:

- **The license gates the mailbox ONLY.** Relay access is never gated: an unlicensed business room behaves exactly like a free room (overlap sync, all features, no read-only lock, no data loss). The relay stays free for every room — a mailbox license is the single thing a business subscription unlocks, per §3.2's existing license-token mechanics (entitlement binds to `roomId`, any member can pay; the token's `tier` field aligns with the profile type).
- **Expiry degrades, never blocks.** When a business license lapses, the mailbox stops accepting new ops for the room (TTL elapses) and clients fall back to peer overlap sync — reads and writes keep working everywhere. What the mailbox accepted before expiry is still delivered to any device that presents a valid token; nothing is destroyed. This mirrors §3.3's TTL-is-not-full-history caveat: the fallback is overlap sync + anchor/export, never a bricked room.
- Resolved (2026-11-20): **any profile type — personal included — can upgrade to the paid mailbox à la carte, later.** The license is offered post-creation (from the sync/mailbox surface, step 7), never AT profile creation: creating a Business profile is free, nothing in the first-run flows is paywalled, and the Business type simply marks the room as the tier whose members see the upgrade prompt when mailbox sync becomes available. The tier table above is unchanged — this decision is packaging and enforcement, not a new tier.
- Corollary (room-per-profile): **profile creation is first-class and unlimited.** The profile list must always offer a Create Profile entry — not only at first run — because every profile is a syncable room and adding rooms later (e.g., creating a Business room when the mailbox ships) is a core flow. The front-door PR (`feat/no-demo-seed`) carries this persistent entry point: a dashed Create Profile card on the populated profile list, mirroring the Add Location card pattern.


### 3.2 Accountless payment = license tokens

- User buys via Stripe Payment Link / app store → receives an Ed25519-signed token `{ roomId(profileId), validUntil, tier }`. Client presents it at mailbox connect; the relay verifies signature + room + date **statelessly**. Room key = access to data; license token = access to storage. Both bearer, both accountless.
- **Bind entitlement to `profileId`, NEVER the key hash** — rotation changes the hash and would silently invalidate every paid mailbox. `profileId` is stable across rotations; mailbox storage keys by roomId, envelope encryption by current keyGen (orthogonal).
- Revocation without infrastructure: short-duration tokens (30/90d); refund/chargeback = simply not renewed. Optional tiny revoked-token-ID list for mid-period kills.
- Pooling is natural: entitlement binds to the room, so ANY member can pay.
- **Issuance is operated infrastructure, not a public key** (audit 5.3): someone must protect the Ed25519 PRIVATE signing key (offline copy, backed up), bind a completed payment webhook to the roomId, and handle replay/refunds/revocation and support. Only *verification* is stateless; *issuance* is a service.
- Honest footnotes: "no account" = none with YOU — Stripe/Apple still knows who paid; lost token = lost entitlement (back up with the profile export, §8.3).

### 3.3 Mailbox build notes (before charging money)

- **TTL is not full history**: a 30-day op mailbox cannot restore a fresh device whose required ops are older than the TTL with no peer online. Mailboxes must use the same snapshot-plus-tail model as local compaction (§8.2) or state the anchor/export requirement in the product copy.
- **"Never blobs" means media restore still needs an online peer** or a separate paid blob decision. State the limitation; don't sell restore as complete.
- **The server cannot re-encrypt under a new room key** — it only holds ciphertext. Rotation re-encryption is client-driven (§3.1): authorized clients re-encrypt/re-upload, or the design moves to per-device wrapped keys.
- Billing makes the mailbox a product, not a feature: payment flows, support, ToS, and the first persistent user data on your infra — take that step deliberately. Gate H (§13) applies before charging.

## 4. Investigated and deferred (each circles back to §3)

**Redis — No.** Caching ops server-side = store-and-forward = the thing this design rejects. Fan-out is a dict lookup + a queue put (nothing to cache); catch-up answers come from peers holding the authoritative op log (no stale second copy to invalidate). Relay restarts drop sockets → devices reconnect + resync → harmless by design. The scale question (one process vs many) is **§9.1**, not here: this entry rejects Redis as a *data cache*; a possible future *message bus* is a different question §9.1 answers.

**Polling — No.** A stateless relay cannot answer "anything new since cursor X" — polling would require server-side buffering (the Redis trap). WebSockets are the only transport where forward-don't-remember works; make them short-lived instead (§9).

**WebRTC — v2 fast path for blobs only.** DataChannels move bulk data P2P, but the relay still exists as **signaling server** (forwards SDP opaquely, still remembers nothing), plus STUN (free public servers) and TURN fallback for the \~10–15% of hostile NATs where ICE fails. WebRTC does NOT change the overlap requirement and does NOT survive mobile backgrounding better. Decision: WS relay for ops + catch-up (ops are \~600 B — ICE setup isn't worth it); WebRTC fast path only for `files` blob transfers, with WS `file-chunk` as fallback. Defer until the WS path is complete.

**Web Push — rejected as sync mechanism; viable as v2 notification UX.** Silent background sync via push is banned: WebKit requires every push to show a notification (30s window; 3rd silent push → subscription deleted for the origin, counter never resets), and Declarative Web Push (iOS 18.4+) renders notifications from JSON *without running JS* — the platform is actively removing "wake code in background." iOS push works only for installed Home Screen web apps (fine — PWA already required); payloads ≤4 KB, E2E-encrypted to the subscription. Legitimate v2 use: activity notifications → sync-on-tap (a `notifier` sidecar holds `{deviceId, roomId, endpoint}` — addresses, not data; the first stateful component, a deliberate concession). Defer; if built: Declarative Web Push JSON for iOS 18.4+ with SW-parsing fallback.

---

# Part B — Client

## 5. Project structure &amp; the single-writer split

```
frontend/owlshelf/src/
├── lib/
│   ├── db.ts            # Dexie init; imports the stores declaration from stores.ts
│   ├── stores.ts        # the v2 stores declaration as ONE checked-in constant (audit-4 D5; the harness imports it)
│   ├── hlc.ts           # WORKER ONLY — persisted HLC (per-room, in meta room:* — §15.8)
│   ├── cmd.ts           # WORKER ONLY — command executor; mints ops; owns ALL row writes
│   ├── reduce.ts        # WORKER ONLY — the ONE reducer for local and remote ops
│   ├── control.ts       # WORKER ONLY — signed control-op handler (roster/rotate/rehome)
│   ├── visible.ts       # shared tombstone predicate (tabs + worker agree on "visible")
│   ├── mediaUrl.ts      # TABS — idb:// → object-URL resolver (render, cache, revoke)
│   ├── sync/            # WORKER ONLY (the sync engine):
│   │   ├── client.ts    # RoomSocket: connectionId, AEAD envelopes, bounded queues
│   │   ├── outbox.ts    # durable outbound state; resume on start/online/visible
│   │   ├── catchup.ts   # targeted request/reply; contiguous cursors; snapshot+tail
│   │   ├── blobs.ts     # room-bound, hash-verified chunked transfer
│   │   └── rooms.ts     # room meta, roster epochs, re-pair rotation
│   ├── worker.ts        # SharedWorker entry: port hub, visibility, leader fallback
│   └── hooks.ts         # TABS — useLiveQuery + command RPC; contracts preserved
└── ...existing pages/components (dialogs now await saves)

relay/
└── relay.py             # stateless FastAPI WebSocket fan-out (§9)
```

**Split rule: the worker is the SINGLE WRITER.** Tabs own UI, reads (`useLiveQuery`), image capture, and posting *semantic mutation commands*; they never write row tables, never mint ops, never touch the clock. This is stronger than the old "worker owns sync" rule, and the strengthening is load-bearing: one clock/sequence authority kills the two-tabs-mint-identical-timestamps dedup bug (P0-3), and routing local writes through the same reducer as remote ones means a stale local op can *lose* to a newer remote winner locally instead of silently diverging (P0-4).

Worker-forced details:

1. Tabs **PROXY visibilityState** to the worker (it has no `document`): worker disconnects \~20s after ALL ports report hidden, reconnects on ANY visible. SharedWorker support: Safari 16+ (Sept 2022 — WebKit had it in 5, removed it in 7, reinstated it in 16); Chrome 5 desktop but **Chrome Android only 148**; Firefox 29. So rung 1 is the normal path on every current browser, and rung 2 exists for older Android Chrome. Fallback ladder below.
2. **Worker restart** is a non-event: clock, sequences, cursors, and outbox all live in Dexie, not memory. Restart = re-read meta → reconnect → resume outbox → catch-up (same path as app-open); tabs re-acquire the port on error.
3. **Android PWA + Chrome tabs** share IndexedDB but get separate worker instances — two sync engines, one device. Insurance: relay sockets keyed by connection UUID, and the `&[roomId+deviceId+authorSeq]` unique index with `ConstraintError`-as-dedup as the final authority (two engines cannot double-append).
4. **Fallback ladder, concretized** (audit 4.2.8): SharedWorker present → use it. Else Web Locks: the first tab to acquire `navigator.locks.request("owlshelf-sync", {ifAvailable: true})` becomes leader and spawns a *dedicated* Worker running the same engine modules; follower tabs post commands to the leader over BroadcastChannel; the lock auto-releases on leader unload and another tab takes over. Leadership handoff is safe because clock/sequence state is persisted and committed atomically with each op (§6.2–6.3). Web Locks also absent → tab-mode: live reads still work, writes refused with a "single-tab mode" notice.

   **Why not a Service Worker.** A SW is widely available (Safari 11.1, 2018) and is one per origin, which would solve the N-tabs-N-sockets problem outright. It cannot be used for this: the SW lifecycle is event-driven and the UA may terminate it at any time — Chrome kills an idle SW after ~30 s, and an *open* WebSocket does not reset that timer (only traffic does; Chrome 116's WebSocket keepalive is an extension-SW feature and still needs a message every <30 s). A SW is also not started until an event fires, so "the app is open, deliver a peer's op" has no event to wake it. `push` needs a push service (step 7's mailbox) and `periodicSync` is Chrome-only and install/engagement gated. The SW's real job here is the app shell (Workbox) and, at step 7, waking the app for a mailbox notification.

   **Rung 2 is a legacy path, not a normal one.** Every current browser has SharedWorker, so rung 2 only runs on Chrome Android < 148. It is still fully implemented, including the handoff: probe with `ifAvailable`, then queue a second request so the browser promotes the next waiter when the leader unloads. See `owlshelf-code-vs-plan.md` §5.5.

## 6. Protocol &amp; behavioral specifications (the rewritten core)

### 6.1 Op identity, schema, and the migration task

**Op shape (audit §6.1).** Every op carries a common identity, then specializes:

| Field | Rule |
|---|---|
| `opId` | UUID minted at creation; primary key; globally unique — no local counter ever reaches the wire |
| `roomId` | The room the op belongs to; must match the envelope's room at adoption |
| `deviceId` | The author; authenticated by envelope AEAD + device signature, never self-asserted |
| `authorSeq` | Positive and CONTIGUOUS per (roomId, deviceId); allocated inside the mint transaction |
| `hlc` | `{ ts, counter }` — the op's position in the hybrid logical clock (§6.2) |

- **RowOp** targets a row: `table` ∈ {profiles, locations, items} — a RUNTIME allowlist, never used to pick a store without a check; `rowId`; `type` ∈ {put, delete, resolve}; and an optional `payload` validated per table and per type. A resolve payload is `{ keep: "row" \| "tombstone", content }` — the user's race decision (§6.4).
- **ControlOp** targets room control: `kind` ∈ {roster-epoch, rotate-key, rehome} with its defined payload. rotate-key carries the GENERATION only, never key material; rehome carries the new relay URL; roster-epoch carries the signed roster.
- The two shapes are mutually exclusive: the row-op handler rejects control shapes and the control handler rejects row shapes (§6.4) — a control op can never materialize as a row write through a misrouted handler.
- Local-only fields (outbox state, quarantine reasons) never leave the device.

**Schema — v2 on top of v1.** v1 matches the raw schema exactly (no data moves). v2 adds the sync stores below. Every store exists for a named consumer; a store or index without one is removed.

| Store | Primary key | Indexes | Purpose and invariants |
|---|---|---|---|
| profiles, locations, items | existing ids (items also carries `profileId`, backfilled) | existing | Row tables gain two reducer-owned sync columns: `winner` (the total-order key of the winning op) and `deletedAt` (tombstone). There is deliberately NO stored conflict column: conflicts are a derived query over the op log (§6.4) — a stored, event-written flag is arrival-order-dependent and diverges by construction |
| ops | `opId` | `&[roomId+deviceId+authorSeq]` (unique), `[roomId+table+rowId]`, plain `roomId` | ONE unique index serves dedup AND ordered author-range catch-up; uniqueness is scoped per room. The plain `roomId` index (audit-2 N9) lets the §6.6 rebuild path enumerate a room's FULL log, control ops included — `where("roomId")` throws DataError without it (executed). `[roomId+table+rowId]` serves history walks and conflict restore; the reducer itself reads by id inside the room (audit-2 N18), it is not the hot reduce path |
| outbox | `opId` | plain `state`, `[roomId+state]` | Durability for outgoing ops. The plain `state` index is load-bearing (review-2 P0-4): without it, the resume query throws SchemaError — Dexie: "state on object store outbox is not indexed" — and the outbox never enumerates. Each entry carries its own `deviceId` + `authorSeq` so the derived-ack rule can map it to a peer cursor (audit-2 N8) |
| pending | `[roomId+deviceId+authorSeq]` (compound) | — | Out-of-order ops buffered until their gap fills; the compound key IS the drain's lookup key |
| quarantine | `[roomId+deviceId+authorSeq]` (compound) | — | Audit-4 D1/R4-P0-1 (executed): a rejected op still occupies its sequence slot, and a cursor that advances only over ADOPTED ops freezes its author's stream forever — one buggy mint (a type with a trailing space, a numeric profileId) silenced a device for its whole room, no attacker needed. A slot is FILLED iff adopted OR quarantined; a quarantined slot never blocks its successors. Records `{ opId, reason ∈ {bad-type, bad-seq, bad-stamp, cross-room, fork}, receivedAt, raw }`: durable diagnostics, never re-reduced, never leaves the device |
| snapshots | `roomId` | — | Spec-gaps G2 — compaction's missing store (the same defect class as N1's `migrateStaging`): §8.2 had a snapshot's contents and nowhere to put one. Exactly ONE current snapshot per room (put replaces). Payload: `{ createdAt, per-author cutoffs, serialized materialized rows at the cutoff state, tombstones + winner metadata, the full signed roster epoch chain (audit-4 D3/R4-P1-4), per-author high-water marks at cutoff, media references, snapshotDigest }` — a serialized blob, one row, so catch-up serves it as chunks of ONE sealed blob. A snapshot is a pure function of the log prefix it covers, so compaction is idempotent and crash-safe |
| migrateStaging | `id` | `table` | Same-DB staging for the migration (audit-2 N1): a cross-database transaction is impossible in IndexedDB, so a one-transaction promote REQUIRES staging inside this db. Remapped rows stage here; the live stores stay untouched until promote |
| files | `[roomId+hash]` (compound) | — | Room-scoped content addressing: two rooms never share a blob row, so room purge cannot delete another room's only copy. Dexie source-verified (`_parseStoresSpec`): the FIRST store spec is the primary key regardless of prefix, so a compound PK here is valid; a unique marker on it is redundant but harmless |
| meta | `key` | — | deviceId, clock, per-room metadata, idmap, migrate progress — the worker's single-writer control state |

Beyond the table, two rules hold across the whole shape:

- `opId` is a UUID so no local `++seq` ever leaks onto the wire and collides with another device's local key (P0-2). A `ConstraintError` on the unique index is caught as dedup, never raced as a precheck (P0-2, P0-5).
- The row tables' sync columns (`winner`, `deletedAt`) are stripped at the facade boundary and never accepted from inbound envelopes.

**Migration task (P0-1 — this ships in the FIRST sync-capable version, step 2).** The v2 `.upgrade()` only adds stores/indexes; DATA migration is a resumable task the worker runs on first v2 open — a STATE MACHINE (`idle → scanning → staging → promoting → promoted | failed`, §15.6), with progress in `meta.migrate`:

1. Detect the legacy database (`owlshelf-db` v1 rows) and preserve it until the migrated result is verified. Never delete anything as cleanup. **The `inventoryDB` second-DB path is DELETED (spec-gaps W1, audit-4): `src/data/database.ts` defines it but no file has ever imported it, so no browser has ever opened it — DOCUMENTATION.md's "legacy" meant superseded-before-shipping, not deployed.** If a real user-DB census ever shows otherwise, the import path (and its field mapping: `itemType` closed union, `condition` range, required `imageUrl`) is specified THEN, never before.
2. Per migrated profile: mint room metadata `{ roomId, relayUrl, keyGen: 1, roomKey, roster, cursorIn: {}, nextAuthorSeq: 1, migration: "running" }`. The minted `roomKey` is a fresh 256-bit key (audit-2 N3): the room metadata is COMPLETE and pairable from migration onward — a room without a key can never be shared or re-paired. **The minted `roomId` IS the profile's new id** (profiles are room-keyed: §6.7's createProfile and joinProfile both treat `profile.id === roomId`; a remap that breaks this orphans the room from its profile — review-2 P0-10).
3. Remap ALL row IDs to collision-safe `${deviceId8}-${nanoid()}` (deterministic seeds like `p1`, `loc-home-shelf` collide across installs) — every row EXCEPT the profile, which keeps `id = roomId`; persist the old→new map in `meta.idmap`; remap `Location.profileId` and `Item.locationId` in the same pass; backfill `Item.profileId`.
4. Convert media: data URLs → decode → hash → `files`; HTTPS URLs → explicit keep-or-fetch-with-consent policy; preserve the original reference on failure.
5. **Stage into `migrateStaging`, never into the live stores** (review-2 P0-10, audit-2 N1): the v1 rows live in the very same `profiles/locations/items` stores Dexie v2 opens, so writing remapped copies beside them shows every profile, location, and item TWICE in every live query. `migrateStaging` is a v2 store in the SAME database (a cross-database transaction is impossible in IndexedDB), so the promote below can be ONE transaction. All remapped rows stage here; the live stores stay untouched until the promote.
6. **Baseline ops are minted AT PROMOTE, not in staging** (audit-2 N2): one idempotent `put` op per migrated row, `authorSeq` contiguous from the DESTINATION ROOM'S `nextAuthorSeq` — 1 for a fresh migration, but NOT for an import into an existing room, where starting at 1 aborts the promote on `ConstraintError` (audit-4 R4-P2-12/D6) — plus the matching outbox entries, written directly into `db.ops`/`db.outbox` inside the promote transaction. A fresh peer must restore the entire pre-migration state from them (Gate A tests exactly this) — ops that stage and drop at promote restore nothing.
7. **Promote atomically, with a delete PREDICATE (audit-4 R4-P0-4/D6):** ONE transaction — delete EXACTLY the v1 legacy rows: the delete set is `meta.idmap`'s keys, iterated explicitly — NEVER `store.clear()`. The app stays WRITABLE during migration (step 8's retry/export UI implies it), so a user's mid-migration v2 write must survive the promote; only the idmap-scoped delete preserves it, and a `clear()` implementation silently destroys it — while passing Gate A's old "each row exactly once" wording, which is why the gate now tests the write-during-migration case. Then bulk-put the staged rows into the live stores, mint the baseline ops + outbox entries into `db.ops`/`db.outbox`, mark `migration: "promoted"`, clear staging. Until promote, the live stores are pristine and the originals recoverable; after promote, `meta.idmap` still allows re-derivation.
8. Chunked (default 500 rows) and checkpointed (§15.6 defines the `meta.migrate` record and per-state resume rules); crash → idempotent resume; quota abort → originals stay recoverable, UI offers retry/export. Nothing is merged silently.
9. **Nonempty-join policy:** joining a room that ALREADY EXISTS locally with rows is rejected by default, and the only override is an explicit merge wizard that remaps one side's IDs and references. The rejection is ROOM-scoped, never device-scoped (audit-2 N10): a device legitimately holds several rooms at once (§1's diagram has Rooms A/B/C on one device), so `joinProfile` refuses only when THIS room is already present with data, and never inspects unrelated rooms. "Join" must never implicitly merge two inventories.
10. **The seed is real user data — verified against `dev/test-ui` @ `650e133` (2026-11-20):** `openDB()` seeds unconditionally on first install (`event.oldVersion === 0` writes `mockProfiles`/`mockLocations`/`mockItems` into `owlshelf-db`), so EVERY install carries the demo rows with deterministic IDs (`profile-personal`, `profile-business`, `loc-home-shelf`…`loc-office`, `p1`…`b6`) — exactly the cross-install collision class the step-3 remap exists for, and the reason migration cannot skip it even for "fresh" devices. Two consequences: (a) step 2's first-run create/join/import UI is a HARD prerequisite for gating the seed to dev builds — verified: `ProfileSelectPage` has no create-profile path and no empty state, so removing the seed before that UI ships bricks fresh installs with a dead-end "choose a profile" screen; seeding stays until the create path exists, then goes dev-only for new installs; (b) **Owner decision (2026-11-20): sample data must never live on users' shelves** — "remove sample data" is REQUIRED behavior, not an offered option. The migration carries a frozen seed manifest (the known IDs + per-row content digests of the shipped literals at `650e133`) and splits the seed rows two ways, keeping the never-silently-destroy rule intact: **UNMODIFIED seed rows** (content-digest match against the manifest) are removed at promote — they get an `idmap` entry with a `SEED_REMOVED` sentinel so the delete set stays complete, stage NO remapped copy, mint NO baseline op, and therefore never sync — with a disclosed completion notice ("sample data was removed"), never a silent deletion; **MODIFIED seed rows** (any field-level divergence: a user edited a seed item or added items under a seed location) are USER DATA and stay, remapped and baselined like any other row, with the wizard disclosing which seed rows were kept and why. A user edit landing mid-migration flips a row into the kept class automatically, because detection runs at promote. (c) New installs after step 2: seeding is gated to dev builds (rule a above), so fresh devices start at the create-profile empty state, not a shelf of demo books.

### 6.2 `hlc.ts` — persisted, validated, unmasked (worker only)

**The clock and its rules.** The HLC is `{ ts, counter }` persisted in meta; in-memory state is only a cache. Both mint and receive run inside the transaction that creates or adopts the op — the clock is loaded, advanced, and written back in the SAME commit, never around it.

- **Mint.** If the wall clock is past `ts`, take the wall time and reset the counter to 0; otherwise increment the counter. The counter is UNMASKED (no 1024-style wrap, no repeating values): if a local mint would exceed `MAX_COUNTER`, the mint fails loudly with an overflow error — it never wraps and never borrows a future timestamp (audit-2 N17: throwing IS the mint-side policy; a genuinely-advanced wall clock releases the lock naturally). A mint-side overflow is a local anomaly: it means this device's minting is broken, not that the clock model is.
- **Receive — the standard max rule over both fields.** Reject — quarantine, zero MATERIALIZED change (§6.4/D1: one durable quarantine record, nothing else) — any stamp that is malformed, negative, at or above `MAX_COUNTER` (§ Overflow policy below), or further ahead than `MAX_SKEW` (\~24h): far-future stamps are rejected, never absorbed. Otherwise the new clock is max(local ts, wall, remote ts), with the counter one past the larger counter when timestamps tie. The receive rule runs on EVERY remote op inside the adoption tx (review-2 P0-8): a far-ahead peer must advance the local clock before it can mint a lower stamp.
- **Overflow policy (audit-2 N5 → audit-4 R4-P0-2, both executed — the reversal is owned).** Pass 4 replaced N5's throw with an absorb (`ts+1, counter 0`); audit 4 executed the absorb and found it defective: a stamp at exactly `wall + MAX_SKEW` with `counter: MAX_COUNTER` passes the skew check, then the absorb writes `ts + 1` — one millisecond BEYOND the horizon the rule just enforced. A device that missed the boundary op (offline at that moment, or a NEW device joining after the push, which starts at `wall`) then permanently rejects every later mint from the absorbing device; the room becomes unjoinable and the repair ladder loops on it forever. The final policy: **`counter === MAX_COUNTER` (or above) is MALFORMED and rejected outright, on both mint and receive.** No honest device mints 2³¹ ops in one millisecond, and since a rejected op no longer advances the clock NOR freezes its author's stream (the quarantine slot, §6.4/D1), the original N5 concern — "one peer op must never brick a room's mints" — holds without the absorb: a hostile MAX_COUNTER op costs exactly its own slot, nothing more.
- **HLC is ordering metadata ONLY.** Authorization comes from the envelope AEAD and device signatures; a valid HLC proves nothing about who sent it. Equal HLCs are broken downstream by the reducer's total order (§6.4), never by re-minting here. Clock state is persisted and reloaded before mutations, so restarts and NTP steps cannot mint older-than-log stamps.

**The clock is PER-ROOM** (§15.8/G8): it is persisted inside the room's `meta` record, not a global `clock` row — a global row would serialize every room's mints on one meta record, while the per-room cursor model (and the mint tx, which loads the room anyway, §6.3) wants per-room state. One clock per room; no cross-room contention. (The duplicated restatement of the rules above is deleted — audit-4 R4-P2-8: two copies of a rule is how three rounds of regressions happened.)

### 6.3 `cmd.ts` — the command path: one writer, one transaction (worker only)

**The command surface.** Tabs NEVER write row tables; they post semantic commands to the worker and await a commit ack. The commands: putItem (a full item OR a draft without an id — the worker mints the collision-safe id, audit-2 N20, and fills `profileId` from the target room, audit-2 N13: a row minted without it broke the room-scoped identity check on the second op), deleteItem, moveItem (same-room or cross-room, §6.4), putProfile, putLocation, deleteLocation, and resolveConflict (roomId + table + rowId + a keep decision, where keeping the row REQUIRES the replacement content — audit-2 N11: a resolve without content wiped the row).

**One transaction per command.** The whole mint is a single read-write transaction over the row tables, ops, outbox, pending, and meta, in this order:

1. Load the target room INSIDE the tx (review-2 P0-9: a read outside the serialized section lets two engines both read seq 5 and mint it).
2. Load the clock in the same tx.
3. Mint the op: a fresh UUID opId, `authorSeq` from the room's persisted counter (incremented and written back in this tx), HLC from the clock (same tx).
4. Reduce it through the SAME reducer as remote ops (§6.4) — materialized row + winner metadata included.
5. Write the durable outbox entry: opId, roomId, deviceId, authorSeq (carried so the derived-ack rule can map an entry to a peer cursor — audit-2 N8), state, attempt count.
6. Save the room and clock. Commit, then wake the socket.

A cross-room move is the one multi-op command: it loads BOTH rooms inside the same transaction and runs this sequence twice — destination put first, source delete second — recording both opIds under the one cmdId (§6.4). The local commit is atomic across both rooms; the wire is not.

Everything commits together: op creation, sequence allocation, clock advance, materialization, outbox entry — or nothing does. A `ConstraintError` on the MINT path (sibling-engine race, Android PWA + tab) retries the whole command with fresh reads, bounded (3×), instead of failing the user's ack — the two ConstraintError policies are deliberately different and now NAMED (audit-4 R4-P2-3): mint-path collision → bounded retry; adoption-path collision → dedup no-op/abort (§6.4). After commit, an offline device's op is already durable: the memory socket queue is only a transport buffer.

**Idempotent commands (spec-gaps G5, §15.5).** A follower tab whose leader commits and then dies before acking WILL retry — and a retry that re-reads the room mints a SECOND op with the same semantic effect (two rows for one `putItem`; the unique index cannot help, the seqs differ). So every command carries a `cmdId` (UUID minted by the tab): the mint transaction records `meta["cmd:" + cmdId] = opId` in the SAME commit — `{ opIds, rowId }` for the multi-op cross-room move (§6.4) — and a retry with a known `cmdId` returns the ORIGINAL ack instead of minting. `portRpc` has a timeout (10s) with a defined rejection — and a timeout is NOT proof of failure (the commit may have landed): the caller re-queries state, never blind-retries with a fresh cmdId.

What is atomic here (audit P0-2/P0-4/P0-5): op creation, sequence allocation, clock advance, materialized row + winner metadata, durable outbox entry — one transaction, one writer. **What actually guarantees the atomicity is the transaction, not the single-writer topology:** IndexedDB serializes overlapping `rw` transactions across ALL contexts of a storage partition (tabs, app windows, workers), each all-or-nothing. And that serialization only buys safe allocation if the READ is inside the serialized section: review-2 (P0-9) caught `requireRoomFor` running outside the tx, so two engines could both read seq 5 and mint it; the unique index aborted the loser's whole transaction, but that meant a user's save failed with an unhandled `ConstraintError` and no retry. Room and clock now load inside the tx (one read-modify-write of `meta` under serialization), and a `ConstraintError` retries up to 3× instead of failing the ack. "One writer" remains the common-case engine topology (§5); the `&[roomId+deviceId+authorSeq]` unique index stays the final authority: a colliding mint still aborts loudly, never double-appends. iOS is the opposite case from dual engines: the Home Screen app is an isolated storage container (separate IndexedDB, separate `deviceId`), i.e., two devices speaking the room protocol, not two writers over one storage. Restart cannot reuse a sequence or move logical time backward. **The ack is gated on `tx.oncomplete`, NEVER on request success (audit-4 R4-P1-6, executed):** the repo's current `dbPut` idiom (`src/lib/database.ts`) awaits `onsuccess`, which fires BEFORE the transaction commits — an aborted transaction still reported success to the caller while the row was absent, i.e., a write that vanishes after the user was told it saved. The command path resolves only on commit and rejects on `tx.onabort`; the entire durability story (outbox, ack, "restart is a non-event") rests on this, and Gate B tests it. An offline device's ops are durable from the moment the command acks (the memory socket queue is only a transport buffer).

### 6.4 `reduce.ts` — the one reducer: total order, tombstones, contiguous cursors

**The total order.** Every device compares ops by the tuple (hlcTs, hlcCounter, typeRank, deviceId, opId) — never arrival order, never a wall-clock window. typeRank: put 0, delete 1, resolve 2 — so a delete still wins its equal-clock tie (audit P0-4) and a user's race decision always terminates the race at equal clock. The order is a pure function of op content, so every device holding the same op set computes the same winner: convergence by construction.

**Admission pipeline (every remote op, in order, all inside ONE transaction):**

1. **Table allowlist** — `table` must be profiles, locations, or items, checked BEFORE any store access (review-2 P0-7). Inbound JSON naming `meta`, `outbox`, or any non-row store reaches NOTHING.
2. **Type + sequence validation (audit-2 N14, executed)** — `type` must be a known op type and `authorSeq` a positive integer. An unknown type once ranked as a put and materialized; a fractional seq once buffered in `pending` forever because the gap could never fill. Both are quarantined (the quarantine paragraph below).
3. **Dedup precheck FIRST, clock second (audit-4 R4-P2-2)** — dedup needs no clock, and a re-delivered duplicate whose stamp has drifted beyond skew must still reach the cursor: "dup delivery is the repair path" dies if the clock check runs first. Lookup by `[roomId+deviceId+authorSeq]`: same `opId` → duplicate, clean no-op for materialization (the `&unique` index stays the race authority: a precheck race aborts the whole tx via ConstraintError, and the ADOPTION-path collision is to treat the abort as dedup, re-checking by seq lookup — catching it and returning would COMMIT the row write on a duplicate). Same seq, DIFFERENT `opId` → **FORK (audit-4 R4-P0-3, executed):** quarantine BOTH ops with reason `fork`, set the room-level `forked` flag in room meta, surface it in sync status. Dedup keyed on the seq number alone once hid exactly this fork — and the documented restore workflow CREATES it: export at seq 100, keep minting to 150, lose the phone, restore the export, mint 101′ — peers drop 101′ as a dup, A's edit is lost everywhere while A's UI shows success, and the repair ladder loops forever re-serving 101–150.
4. **Receive clock, non-dups only** — the receive rule (§6.2) runs inside the same tx (review-2 P0-8: a far-ahead peer must advance the local clock before it can mint a lower stamp); a rejected stamp quarantines the op.
5. **Reduce** (below), for non-dups only.
6. **Advance the cursor** for duplicates TOO (review-2 P0-5): a re-delivered op still closes its gap, or catch-up re-pulls the same range forever with every op a no-op dup.
7. Save the clock for non-dups. All of it commits or none of it does.

**Quarantine — a durable record, not a silent drop (audit-4 D1/R4-P0-1, executed).** A rejected op still occupies its sequence slot: under a cursor that advances only over ADOPTED ops, one buggy mint stranded every later op from that author in `pending` forever, with no diagnostic — no attacker needed — and the repair ladder misread it as "a device is behind" and re-served the rejected op forever. So every rejection path above (bad-type, bad-seq, bad-stamp, cross-room, fork) writes ONE durable `quarantine` record (§6.1) and NOTHING ELSE — the old "zero durable change" wording is amended to "zero MATERIALIZED change, one quarantine record": a diagnostic that names the op and the reason, never re-reduced, never leaving the device. The slot is FILLED (adopted or quarantined), the cursor advances over both, and successors drain normally.

**Materialization — the SAME path for local and remote ops:**

- Load the row by id; null means this is the first op for the row.
- **Room-scoped identity check** — if the row exists and belongs to another room, reject the op: profiles are keyed by roomId, every other row carries `profileId` (filled at mint, audit-2 N13), and an op may only ever touch a row of its OWN room. A cross-room rowId is a probe, not an edit (review-2 P0-7).
- **If the op LOSES to the current winner:** adopt it into history only. The loser's content stays restorable from the log; NO flag is written (stored, event-written flags are arrival-order-dependent).
- **If it WINS:** a delete, or a resolve to tombstone, writes a TOMBSTONE — row content + winner metadata persist until compaction (§8.2), never a hard delete, so a lost edit is always restorable. A put, or a resolve keeping the row, writes the payload content FLAT into the row and ALWAYS writes `deletedAt` (`null` for a live row — audit-4 R4-P2-1, executed: `visible()` is a NULL check and a live row with the field absent rendered INVISIBLE; the invariant is closed on the write side, not by tolerating absence): for a resolve the row content is the payload's `content` field — spreading the payload itself once wrote `{keep, content, id, winner, deletedAt}`, a corrupt nested row (review-2 P0-6) — and a resolve WITHOUT content is rejected before any write (audit-2 N11, executed: it wiped the row). Winner metadata and tombstone state are written by the reducer only, never accepted from inbound envelopes.
- **History append is the LAST write with no catch:** the unique index is the final dedup authority. A colliding append aborts the transaction and the caller treats it as dedup/retry (self-review fix: catching and returning committed the row write on a duplicate).

**Cursor rules.** The cursor is the highest CONTIGUOUS `authorSeq` prefix per author — never a max-HLC, never a "latest seen". Out-of-order ops are already adopted (the reducer is order-independent, so early materialization is safe); `pending` just indexes the beyond-prefix ops so the drain is an index lookup, not a scan. The prefix stays FROZEN until the gap fills; a drain advances a counter, it never re-reduces.

1. Own ops never move the inbound cursor.
2. An absent author starts at 0: full history (or snapshot-plus-tail).
3. An op at or below the current prefix NEVER moves the prefix backward (review-2 P0-5: malformed seqs and stale re-delivery must not rewind it).
4. An op ahead of the next expected seq is indexed into `pending`; the prefix stays frozen until the gap fills.
5. When the missing seq arrives — or its slot is FILLED by a quarantine record — the cursor advances and DRAINS the whole contiguous run from `pending`: a slot is FILLED iff its op is adopted OR quarantined (audit-4 D1/R4-P0-1: a rejected op must never freeze its successors), advancing the counter over already-adopted ops, never re-reducing, never reloading the room mid-run.
6. The cursor write commits in the SAME transaction as the adoption (P0-5). Re-delivered duplicates get the same bookkeeping: dup delivery is the REPAIR path for a stuck prefix, not noise.
7. **Restore rule (audit-4 R4-P0-3):** a device restoring from an export must NOT mint into the room until it has learned the room's current high-water mark for its own deviceId (from any peer's advertised cursors or a catch-up end marker) — or it adopts a FRESH deviceId and re-pairs. Otherwise its first mint collides with history it has not seen; the fork quarantine is the safety net, not the fix.

**Self-review pass (2026-11-18).** The first version of this skeleton shipped three real bugs, now fixed above and encoded as rules: the cursor advances on EVERY adopted op, win or lose (losers that skipped it froze the prefix, so catch-up re-fetched the same range forever); dedup is decided BEFORE materialization — precheck for the common replay, `&unique`-index abort as the race authority, never a catch-and-return, which commits the row write on a duplicate; and a replay of the winner is a clean no-op from the precheck, not an uncaught `ConstraintError` aborting the tx. The cursor drain advances a counter over already-adopted ops; it never re-reduces and never reloads the room. A second pass the same day (prompted by the edit-vs-delete walkthrough) removed the stored `conflict` flag entirely: it was arrival-order-dependent (divergence by construction) and ordinary deletes over-flagged it (any delete of a live row set it). Conflicts are now a derived query over the op log, resolved with the `resolve` op type. A third pass (external review 2) hardened what both earlier passes missed: `hlcReceive` now runs inside the adoption transaction (a received clock must dominate the next mint, or the device loses LWW races against stamps it has already seen), the cursor gained an explicit `<= have` no-regress guard PLUS bookkeeping on re-delivered dups (dup delivery is the repair path for a stuck prefix), `resolve(keep:"row")` materializes `payload.content` instead of the payload, the table allowlist and the row's room identity became runtime checks, and `requireRoomFor` moved inside the mint transaction with a bounded `ConstraintError` retry.

Control ops go through a separate `applyControlOp` (in `control.ts`) that accepts ONLY the `ControlOp` shape, verifies the device signature against the current owner-signed roster epoch, checks monotonic epoch/keyGen, and applies exactly its defined roster/rotation/rehome transition to room control metadata — atomically with dedup, cursor, and outbox, same rules as row ops EXCEPT the table allowlist, which is row-op-only (audit-4 R4-P2-4: control ops have no `table`, so admission step 1 would reject them all); the control path's shape check (closed kind union + signature verification) replaces it. Neither handler accepts the other's shape.

**Conflict detection — derived, never stored.** A row is in conflict iff, in the ops AFTER its last resolve (or all its ops if none), the top put and the top delete are both present and from different devices. This is a pure function of each row's op set, which every device eventually holds identically, so the list cannot diverge. A stored, event-written flag could diverge: whichever device applied the losing op second would be the only one flagged — arrival order must decide nothing here (that was P0-4's whole lesson, and why the stored flag was removed). A winning resolve clears the conflict; a NEW cross-device race after the resolve re-flags it, which is correct behavior. Each conflict entry carries BOTH ops (and the losing content, restorable from the log) for the UI; the list is a live, memoized read like any other.

**Conflict UX, end to end — "B deletes the row while A is still editing it":**

- **A's edit has the higher HLC** → the put wins on every device; the row stays live with A's content; B's delete is adopted as a loser. B's conflict list shows "your delete of X lost to an edit from A", with two actions: **Keep edit** (mint a resolve `keep:"row"` — materialization unchanged, race terminated) or **Delete anyway** (an ordinary delete with fresh HLC → wins everywhere).
- **B's delete has the higher HLC** → the tombstone wins on every device; A's edit is adopted as a loser whose content survives in the tombstone row and the op log. A's conflict list shows "your edit to X lost to a delete from B", with: **Restore my edit** (resolve `keep:"row"`, content = the losing payload → the row returns everywhere) or **Accept deletion** (resolve `keep:"tombstone"`).
- **Put-vs-put losses stay out of the conflict list but not out of sight (review 2):** LWW is the correct resolution for a superseded edit, so it never blocks the UI; the sync-status activity feed still lists "your edit to X was superseded by a newer edit from B", with the losing payload one click away in history. Disclosure without re-opening a settled race.
- **Every resolution is one op through `executeCommand`**, so it syncs, converges, and reads as resolved on every device. Both sides always disclose: nothing is destroyed silently, and a lost edit is one click away from restoration. No time windows anywhere — the old "30-second recentPut" was 30 ms anyway (packed clock = 1000 units/ms), and windows don't converge.

**Moves — one shelf to another.** Two operations share the UI word "move", and only one of them is a single op:

- **Same-room move (item between locations in one shelf):** ONE `put` with the new `locationId`; `profileId` unchanged; no tombstone. The total order resolves a concurrent move (the losing location is restorable from the log). This is the existing `updateItem` path — no new op type, no new command.
- **Cross-room move (item from shelf A to shelf B):** TWO ops in TWO rooms, because the room-scoped identity check above forbids one op from touching another room's row. The destination gets a `put` under a NEW rowId (reusing the source id would be rejected as a cross-room probe, since that row still exists in the source room), and the source gets an ordinary `delete` tombstone. **Copy before delete:** the destination put commits first, the source tombstone second. A lost destination put leaves the item in the source (a duplicate at worst, never a loss); the reverse order can lose the only copy. Both ops are minted in ONE worker transaction (both rooms live in the same IndexedDB), so the LOCAL commit is atomic; the WIRE is not — each op travels in its own room's log and may be acked independently.
- **Idempotency:** the command carries `cmdId`; the mint transaction records `meta["cmd:"+cmdId] = { opIds: [destinationOpId, sourceOpId], rowId }` (§15.5), so a retry after a port timeout returns the same two ops and the same destination row instead of minting a second copy.
- **Media:** `files` is room-scoped (`[roomId+hash]`), so the destination put copies the blob to the destination room's `files` row (same hash, new roomId) in the same transaction. The source blob stays referenced by the source tombstone until compaction; GC must count both rooms' references (§8.2).
- **The only cross-room race is the source delete vs. a source edit.** The destination row is new, so its put cannot lose to a prior op. If a source edit has the higher HLC, the source row survives and the destination copy exists: the conflict list shows "moved, but the original was edited on another device — both copies kept", and the user resolves by deleting one. If the source delete wins, the item is in B only. Nothing is destroyed silently either way.
- **Membership:** the destination must be a room this device is a member of (it holds the room key/roster), and the source must be writable. The picker lists only writable rooms; a revoked device cannot move.
- **Bulk moves** are N copy+delete pairs in one worker transaction per (source, destination) pair, with per-item results. Partial failure is reported per item ("12 moved, 1 failed — retry"), never as all-or-nothing. Single-item moves are allowed while a room is mid-catch-up (they are ordinary writes); bulk moves wait for the end digest, like the other bulk destructive actions (§6.7).
- **Undo is a reverse move** — copy back + delete the destination — minted as new ops and subject to the same races. There is no special undo op and no time window.
- **No new wire type:** the relay, catch-up, compaction, and export see two ordinary ops. A move needs no protocol change, which is why it can ship with step 4's semantics work rather than with pairing.

### 6.5 `hooks.ts` — live queries, preserved contracts, visible rows (tabs)

**The facade contract.** Tabs read through live queries and write through commands; they never touch row tables directly.

- **One tombstone predicate:** a row is visible iff `deletedAt` is null — a NULL check, NOT a falsy check (review-2 P2-1: `!0 === true`, so a `deletedAt: 0` tombstone rendered live). The reducer ALWAYS writes the field (`null` for live rows — audit-4 R4-P2-1, executed: a live row with `deletedAt` absent rendered INVISIBLE under this predicate, so the invariant is closed on the write side, not by tolerating absence). This single predicate is shared by inventory, global search, category counts, location counts, and stock totals, so every view agrees by construction.
- **Hook contract:** every hook returns rows, loading, and error with the exact destructure targets useDB's consumers expect; live queries repaint automatically when remote ops land; a query error surfaces as the error value with empty rows, never a throw into the render.
- **Command wrappers preserve the EXACT current signatures** (review-2 P1-1: changing `addItem` to a single-item form broke every caller). `addItem(locationId, draft)` posts a putItem carrying the draft plus the locationId; the WORKER mints the collision-safe id (audit-2 N20: callers hold a draft without an id). `updateItem(item)` and `deleteItem(id)` post their corresponding commands. Every wrapper awaits the commit ack before resolving.
- **`moveItem(itemId, destination)`** posts a move command: same-room moves are one `put` with the new `locationId`; cross-room moves are the two-op copy-then-delete above. The wrapper awaits the commit ack and returns the destination row (or per-item results for a bulk move). The picker offers only writable rooms and locations that exist locally; a room still restoring shows "restoring — locations appear as catch-up completes".
- **Counts are derived** from live visible rows, never a denormalized counter field (audit 4.2.6): nothing to sync, no lost-update window, no remote recount drift. `useLocations` attaches a derived count from live visible items; `LocationSelectPage` stops reading `loc.itemCount` (step 4, Gate E).
- GlobalSearchPage converts its one-shot effect to the same live queries so remote ops repaint it. The same three-hook shape covers profiles and locations.
- **Known contract deltas, made deliberate (review 2 + audit-4 W3/R4-P2-6; ALL VERIFIED against `dev/test-ui` @ `650e133`, 2026-11-20):** (1) `error` is an Error object (was `string | null` — `useDB`'s `setError(String(e))`); (2) `LocationSelectPage` loses `itemCount` (it renders `{loc.itemCount} item(s)` per card); (3) `Item.profileId` becomes a REQUIRED field — exactly 13 item literals in `mockItems.ts` (p1–p7, b1–b6) and `useDB.addItem`'s construction need the backfill; (4) `Location.itemCount` is REMOVED from the type (counts are derived) — it is carried by the 6 `mockLocations` literals, mutated by `useDB.addItem/deleteItem` (`loc.itemCount++/--`), and assumed by the `Omit<Location, "id" | "itemCount">` partials in `useDB.addLocation`, `LocationSelectPage.handleSaveLocation`, and `AddLocationDialog.onSave`; (5) `AddItemDialog.onSave` becomes `(itemData) => Promise<void>` (verified: it is currently `onSave?: (itemData: Partial<Item>) => void`, fire-and-forget, with `handleSave` calling `onClose()` immediately after) and awaits before closing — `AddLocationDialog` is ALREADY the target pattern (awaits, disables the submit on `saving`, keeps the dialog open on error, shows the error inline). All five are in step 4's checklist (Gate E) so no caller breaks silently.
- Dialog save handlers await these promises, keep the dialog open with the user's input on rejection, and disable the submit button while saving (audit 4.1.6). Compression/quota/IndexedDB failures must never close a form and discard input.

Rules: `portRpc` posts the command to the worker and resolves on the commit ack (§6.3), with a 10s timeout whose rejection is NOT proof of failure (§15.5/G5: re-query, never blind-retry with a fresh cmdId). The bullets above are the single normative copy — audit-4 R4-P2-8 deleted the duplicated restatements that let three rounds of regressions hide.

### 6.6 Sync engine — envelopes, outbox, targeted catch-up, blobs

**Envelope.** Every wire message is one canonical, versioned, room-bound shape — with exactly one exception (audit-2 N19): the relay-generated `presence` frame, which carries no `keyGen` and no `body` because the relay cannot seal anything; it is routing metadata the relay already owns, and clients consume it as presence only, never as an Envelope:

| Field | Rule |
|---|---|
| `v` | Version tag; unknown versions dropped at both ends |
| `roomId` | Must equal the socket's bound room; checked at relay AND client |
| `keyGen` | Must match room meta; mismatches dropped at both ends |
| `kind` | One of: `op`, `control`, `catchup-request`, `catchup-reply`, `blob-request`, `file-chunk`, `audit` — a CLOSED union (audit-2 N7: the consistency-audit message had no kind; an unlisted kind is dropped at the relay's shape check AND at the client) |
| `to` | Optional targeted delivery: a connectionId (catch-up requests and replies) |
| `from` | Stamped by the RELAY on every forwarded message (review-2 P0-3): the sender's connectionId — without it, targeted catch-up cannot name a peer |
| `body` | AEAD-sealed payload: nonce + ciphertext, AES-256-GCM under the roomKey, with keyGen bound in the associated data |

ONLY routing fields are plaintext: v, roomId, keyGen, kind, to, from. EVERYTHING else — ops, cursors, digests, blob control — lives inside `body` (review-2 P1-4: the original catch-up shape put `ops` and `cursors` top-level, so the relay would have seen plaintext history, contradicting §10's "ciphertext and routing metadata only").

AEAD is v1 protocol baseline, not a v2 nicety: the relay (and Cloudflare's TLS termination) sees ciphertext and routing metadata only, and a tampered, injected, or replayed envelope fails its authentication tag and is dropped **without touching durable state** (P0-7). Replay across connections buys an attacker nothing: content is already room-bound, and dedup + contiguous cursors reject re-application. A cross-room message naming `roomId: B` dies at three independent gates: relay string-check against the socket's bound room, client socket-room check, and the AEAD tag keyed to the socket's room key. The envelope's byte-level serialization, nonce, associated data, and every non-Envelope frame (hello, presence, heartbeat, moved, close codes) are specified once, in §15.4 — the wire appendix (spec-gaps G4).

**Sockets.** Each `RoomSocket` owns a `connectionId = crypto.randomUUID()` and SENDS it in the hello; the relay keys `room.conns` BY IT (one ID space — review-2 P0-3: the relay used to mint its own uuid4 cids, so a client's `to:` could never address a peer and every targeted reply silently fell back to broadcast, the exact P0-5/P0-8 defect this design claims to have killed). The relay stamps `from` on every forward and broadcasts a plaintext `presence` frame (member connectionIds) on join/leave/reap; presence is routing metadata the relay already sees, never content. Sibling PWA/tab workers on one device may both connect; the relay excludes only the *sending connection*. Memory queues are bounded transport buffers with backpressure; durability lives in the outbox, never in RAM. Reconnect with exponential backoff; close code 1013 = non-error backoff. Sockets are session-scoped: disconnect \~20s after all tabs hidden, reconnect on any visible.

**Durable outbox.** Op and outbox entry commit together (§6.3). On start, online, tab-visible, and worker restart, the outbox resumes: enumerate every entry whose `state` is not acked — via the plain `state` index (§6.1, review-2 P0-4: without it the query throws SchemaError and the outbox never even enumerates) — and send in bounded batches (\~500). Resuming is idempotent: peers dedup by the unique index, so a re-sent op is a no-op.

- **"acked" is DERIVED from peers' advertised cursors, never a delivery receipt — over the REACHABLE set, not the roster (audit-4 D2/R4-P1-1, executed: one member absent for a week left 12,000 of 12,000 entries unacked, and every resume re-sent 7.2 MB, growing without bound).** Three sources, all adoption proofs: the cursors a peer advertises in its catch-up requests, the responder cursors inside every catchup-reply end marker (audit-2 N8), and §6.6 audit high-water marks. Define `reachable(room) = roster ∩ presence`, with a last-seen timestamp per member: an entry flips to acked when every REACHABLE member's cursor for OUR device covers its `authorSeq`, OR the member has been unreachable longer than `ACK_GRACE` (default 7 days), OR the member has left the roster (prune on roster change). A single-device room acks immediately (`every()` over an empty set — harmless: the ops stay in `ops` and catch-up serves them). This is exactly why each entry carries its own deviceId + authorSeq.
- **Acked = proof of ADOPTION, not delivery.** Acked entries are pruned after a grace period; late joiners and re-deliveries are free (dedup absorbs them).
- **A missing socket means "pending", never "dropped."** Durability lives in the outbox; the memory socket queue is only a transport buffer.

This kills the stranded-offline-ops failure (P0-5): a device that commits ops offline and restarts still pushes them; pull-only replication never leaves durable ops invisible.

**Catch-up protocol — symmetric, targeted, contiguous.** Both sides advertise per-author cursors; either can serve the other's missing ranges.

1. **Request (audit-2 N12, audit-4 R4-P1-2):** the requester sends a catch-up-request to EVERY connectionId in the relay's presence frame, NOT one named peer — a single named peer may be stale and answer "complete" while missing history. But fan-out is for the REQUEST; the REPLIES are ELECTED: the member with the LOWEST connectionId among those advertising a high-water mark covering the request is the responder, every other member suppresses for `RESPONDER_SUPPRESS` (500 ms) and answers only if the elected one never starts — computed: unelected fan-out was 9 responders × ~10 MB history = 90 MB on a phone for a 10 MB room. Cursors ride inside the sealed body (review-2 P1-4); an absent author means cursor 0 = full history. Every request carries a `requestId` (UUID) so two concurrent catch-ups after a reconnect cannot be told apart (§15.4).
2. **Serve:** the responder walks each author's range: ranges below the compaction base are served as snapshot-plus-tail (§8.2), never a silent gap; the missing range is read via the unique author index and sent as sealed catchup-reply envelopes addressed to the requester's connectionId — routed ONLY to it, never broadcast (P0-5/P0-8) — in chunks bounded by total bytes (\~512 KB), with chunk positions and an authenticated end marker: count plus a digest of all served opIds.
3. **End marker carries the responder's cursors** (audit-2 N8): the requester learns what the responder ADOPTED, which feeds the outbox ack rule (§6.6). Ops alone are a delivery proof; cursors are the adoption proof.
4. **Completion = one verified end marker AND no contradicting marker within `SETTLE` (2s) — both rules reconciled (audit-4 R4-P1-3, executed: "first end marker wins" made the disagreement check unreachable, and "wait for all" let one silent responder block completion forever).** Media GC and "synced" badges wait on a verified end marker PLUS the settle window; a contradiction arriving within SETTLE re-opens the room as INCOMPLETE and cancels any pending GC (§8.2 gates media GC on this — the wrong reading deleted blobs a peer still needed). Overlapping replies remain free — dedup makes the second copy a no-op — and a reply whose end digest disagrees escalates to the §6.6 consistency audit, so a single stale responder can no longer masquerade as completeness.

(Routing, chunking, end-marker, unknown-author, and snapshot+tail rules are stated once, in the four steps above — audit-4 R4-P2-8 deleted this duplicated restatement.)

**Partitions heal as delivery gaps, never forks.** There is no branch structure to merge: the log is append-only per author (`authorSeq` never forks), so a two-island split (A↔B syncing, C↔D syncing, no cross-traffic) is just two groups holding frozen cursors for the other side's authors, with outbox entries still pending toward absent peers. On reconnect, symmetric catch-up pulls each island's missing ranges in both directions; the total order then resolves every row identically on all four devices: same-row edits across the split resolve by LWW, cross-island edit-vs-delete races surface in the derived conflict list, disjoint rows union. The consistency audit confirms digests afterward. Honest limits: a slow-clock island loses same-row LWW races even if its edits were later in real time (validation rejects far-future stamps only, never past ones), and a rotation executed during the split is the one real fork: the old-keyGen island is refused at hello and heals only by re-pairing (by design, P0-6).

**Consistency audit (cross-check after sync settles, repair through existing paths).** Determinism makes a cross-check redundant in theory and mandatory in practice: the stored-conflict-flag bug (§6.4, self-review pass two) was divergence by construction — exactly the class a runtime audit exists to catch. Design:

- **When:** after a catch-up end digest verifies, after any `resolve` op commits, before GC/compaction runs, and opportunistically while connected (piggyback the 30s heartbeat, roughly every 5 min). Always asynchronous: local transactions commit immediately (offline-first); nothing ever blocks on a peer's confirmation — this is an audit, not a distributed commit.
- **What:** exchange a tiny audit message — a sealed `kind: "audit"` envelope (audit-2 N7; the union was closed without it, so the audit message had no legal kind): per-author high-water marks (`cursorIn` + own `nextAuthorSeq`) plus a room digest = the CANONICAL ENCODING (§15.1) over sorted `(table, rowId, winner, deletedAt)` tuples AND per-author adopted-op counts (audit-4 R4-P2-5: a rows-only digest made two devices with different `pending` depths produce identical digests while their derived conflict lists differed — the digest must see the log's shape, not just its rows). Bookshelf scale means no Merkle trees; on mismatch, bisect by table — a sealed `kind: "audit-bisect"` message, in the closed union (the round-3 N7 lesson, one rung down the ladder).
- **On mismatch, a repair ladder — never voting, never blind overwrite:**
  1. **High-water marks differ** → a device is behind, not divergent: normal catch-up fills it. The common case.
  2. **Op sets identical, digests differ** → reducer non-determinism (a bug): surface it in sync-status, log it locally, and repair by deterministic **rebuild** — re-reduce the room's full op log into fresh materialized rows in one transaction. Safe because rows are a pure function of the log (§6.4). The rebuild re-converges devices; the durable fix is a reducer release, otherwise the next op re-diverges them.
- The audit is the production twin of Gate B's property tests: the tests prove the reducer before shipping; the audit catches whatever the tests missed.

**Blobs.** Room-bound by envelope and socket; hash-bound by protocol: `blob-request {requestId, hash}` is answered with `file-chunk {seq, bytes, totalBytes, totalChunks}` at ≤512 KB per chunk; the receiver enforces chunk size/continuity/count limits and one outstanding transfer per room, reassembles, verifies `sha256(bytes) === hash` BEFORE `files.put`, and rejects on mismatch.

Worker ↔ tab port protocol (formalized): `cmd` (tab→worker, §6.3), `cmd-ack`/`cmd-error` (worker→tab), `visibility` (tab→worker state proxy), `room-add`/`room-remove`, `sync-status` (worker→tab: badge state, sole-copy warning, catch-up progress).

### 6.7 Pairing, roster, revocation (worker: `rooms.ts`; UI half in tabs)

**QR minting — ONE minter for create AND re-pair (audit-2 N4).** The QR fragment carries roomId + relayUrl + CURRENT keyGen + roomKey + the roster anchor (owner pubKey + owner-signed epoch-1 roster) — everything a joiner needs to join AND verify ownership, and none of it ever reaches a server. relayUrl and the anchor are base64url-encoded. keyGen travels WITH the key (review-2 P0-1): after a rotation the room runs gen 2+, and a re-pair QR that omits the generation leaves the joiner sending gen-1 envelopes the owner drops. The anchor closes ownership forgery (review-2 P0-2): without a pinned epoch-1, the joiner accepted whatever roster epoch it saw first. The pass-4 regression — create referencing an unbound room and an undefined anchor, so the pairing path could not run at all — is owned: the minter takes the STORED room metadata, bound and complete, and both call sites build the anchor BEFORE anything else.

**Create — in order:**

1. Mint a collision-safe roomId (an 8-char deviceId prefix plus a nanoid) and a fresh 256-bit roomKey.
2. Build the owner-only roster (epoch 1) and persist COMPLETE room metadata — roomId, relayUrl, roomKey, keyGen 1, the owner-signed roster, empty cursors, authorSeq 1 — with the room BOUND before any QR is minted.
3. Write the profile row (its id IS the roomId, §6.1's migration rule) through the normal command path.
4. Return the gen-1 QR from the stored room. Revocation re-pairs via the SAME minter over the stored room at its new generation.

**Join — in order:**

1. **Room-scoped refusal:** if THIS room already exists locally with data, refuse — a device legitimately holds several rooms (§1's Rooms A/B/C), so unrelated rooms are not a merge hazard; the pass-3 device-wide rejection blocked multi-room joins (audit-2 N10). The only override is the explicit merge wizard that remaps one side's IDs and references.
2. Persist room metadata with the QR's `roomKey` (audit-2 N6: pass 3 read `qr.key`, a field that does not exist) and its `keyGen` — FROM THE QR, never hardcoded (review-2 P0-1) — plus the pinned roster anchor: every later epoch must verify against the previous one, and a member forging a self-owned roster-epoch op fails the pin.
3. Add the room to the sync engine: catch-up materializes everything (a peer must be online for the QR path; the export path in §8.3 needs no peer at all).

- **The QR is a trust anchor, not just a key (review 2).** The fragment carries the CURRENT `keyGen` and the owner-signed epoch-1 roster; re-pair QRs are minted by the OWNER's device after a rotation, so the generation always travels with the key. A joiner that later sees a roster epoch NOT reachable from its pinned anchor ignores it and flags the room untrusted — ownership can no longer be claimed by any member that merely holds the room key.

**Mid-catch-up gating.** A joiner mints ops immediately: LWW plus the derived conflict list make that data-safe, so writes stay allowed while history is still streaming in (a user restoring a shelf can start fixing it right away). The joiner's UI shows a "restoring your shelf…" state until the end digest verifies, and suppresses bulk destructive actions for the room during that window — leave, delete-location cascade, purge. The state has a FAILURE PATH (audit-4 R4-P2-11): if no responder appears within `CATCHUP_FIRST_REPLY_TIMEOUT` (default 20s), it degrades to "waiting for a peer — open your other device" with a retry — a QR join with no peer online must never sit in "restoring" forever. Single-row edits, restores, and deletes take the normal LWW/conflict paths and are never gated: only actions whose blast radius assumes full knowledge wait for the end digest.

**Revocation — v1 choice: revoke → rotate → ALL members re-pair (P0-6).** Owner-only. Every step is a SIGNED, DURABLE control op handled by the §6.4 control path — never a bare broadcast:

1. **roster-epoch op:** epoch + 1, target device removed — owner-signed, monotonic.
2. **rotate-key op:** keyGen + 1 — carries the GENERATION ONLY, never key material.
3. **In-band notice BEFORE leaving (audit-4 D4/R4-P1-5):** the owner posts a SIGNED `rotate-key` control op to the OLD room first — it carries the generation only, never key material, so the "no key grace" rule is untouched. The owner's device then keeps a background connection to the old hash for `ROTATE_NOTICE_WINDOW` (default 30 days), serving the notice to any returning member through normal catch-up. A client that receives it renders a blocking "this room was rotated — re-pair with the owner" state and STOPS minting into the old room — without this, a member offline at rotation time reconnects to the old hash, finds nobody, and keeps minting into a room no one will ever read, its edits stranded with no diagnostic. Residual, stated: if the owner's device is offline when the stale member returns, the member sees the "waiting for a peer" state (below) and re-pairs out-of-band anyway — the notice is a pointer, not a credential.
4. **Out-of-band re-key:** the owner mints the new roomKey and hands it to remaining members ONLY via fresh QR or export — the §6.7 QR minter over the stored room at its NEW generation (audit-2 N4: the re-pair QR minting function is part of the pairing spec; the owner renders one per surviving member). No room broadcast of the key. No grace window.

An attacker who misses step 3 holds AEAD ciphertext it can never open. Revoked devices — connected AND offline — lose access with no grace, including after relay restart/reap. Because revocation is re-pair-shaped (a new key = a new hash = effectively a new room), nothing here can accidentally re-admit a revoked device even after relay restarts: security state is not "remembered", it is structural.

- `deviceId`, `role`, `canRotate` fields are DATA, not authorization: control ops carry per-device Ed25519 signatures, verified against the current owner-signed roster epoch (monotonic, replay-checked). Self-asserting the owner's deviceId accomplishes nothing (P0-6 scenario 3).
- **Leaving ≠ erasing peers' copies** — disclose at both custody events (share screen and leave/remove dialog). When YOU leave, the purge set is EXACT (§15.17/G17): the profile row (it IS the room on this device — the profile list drops it), all of the room's rows across the three row tables, its ops/pending/quarantine entries, its `files` blobs and snapshot, and its `room:<roomId>` meta + notice flags — while the signed leave control op and its outbox entry live OUTSIDE the purged log (outbox + meta) until acknowledged, so an offline leave can always complete. A purge that deletes the leave op's own durability is the one ordering bug this exact set exists to prevent.
- Profiles UI: `role: "member"` rows render as "Shared with you" with a **Leave** button (leave = the purge above).

## 7. Client platform rules (desktop &amp; mobile)

### 7.1 Event-driven sync lifecycle

Browser apps can't run while closed — sync must be event-driven, not loop-driven:

| Trigger | Action |
|---|---|
| App open / worker restart | Resume outbox, then catch up ALL rooms |
| Tab becomes visible (`visibilitychange` → "visible") | Resync all rooms |
| Window `online` event | Resync all rooms |
| `pageshow` with `persisted` true (iOS BFCache restore — fires neither reload nor visibilitychange) | Resync all rooms |
| Every \~5s while the app is alive | Flush transport buffers only (durability already lives in the outbox) |

- Closing the browser breaks **availability, not correctness** — with the caveat that this is true only while the local database is intact. Eviction, device loss, or clearing site data destroys a sole copy regardless of sync; hence the not-backup warning and sole-copy indicator (§3, §8.3, §12).
- Real-time delivery between *idle* devices is not a requirement; convergence is.
- If always-on-ness matters: (1) enroll two devices per profile, (2) a sync anchor — in that order.

### 7.2 Mobile realities (phone = "catches up on open", not a live relay)

- Backgrounded mobile tabs freeze within minutes; the WebSocket dies with them. Assume a phone syncs only while the app is in the foreground.
- Never let a phone be the only device holding a profile — mobile storage is the least durable in this architecture (ITP, OS eviction, users clearing site data).

### 7.3 iOS storage rules (verified current, WebKit Oct 2026)

- **7-day ITP cap:** Safari deletes a site's entire script-writable storage (IndexedDB, localStorage, service worker registrations) after 7 days of *Safari use* without interacting with the site (clock pauses when Safari is unused; any interaction resets it). Home Screen web apps are **exempt** — WebKit: "ITP always skips that domain."
- owlshelf already ships as a PWA via `vite-plugin-pwa` (manifest `display: standalone`, autoUpdate). Step 1 fixes the manifest: `48x46` → `48x48`, one manifest source (the plugin's, not a duplicate in `public/`), and the icon the manifest references actually exists (iOS uses the `apple-touch-icon` PNG regardless).
- **Home Screen PWAs have a SEPARATE IndexedDB container from Safari** (only login cookies are copied at install, iOS 17.2+). A user with data in Safari who installs the PWA gets an empty app — expected, and the sync design self-heals it (fresh PWA joins via QR/export, catch-up materializes everything).

### 7.4 Safari onboarding &amp; risk notices

Notice flags live in Dexie `meta` — with the honest caveat (audit 5.2) that ITP deletes IndexedDB too, so flags do NOT survive a wipe. That's acceptable by design: after a wipe the data is gone anyway, so the user SHOULD see onboarding again. The notices must work without relying on surviving the wipe.

**Notice 1 — storage risk (Safari tab, iOS, has data)** — detection (all signals advisory-copy only, see UA spoofing below; the trigger is stated once, in the last bullet — audit-4 R4-P2-8 deleted the duplicated restatement):

- **Apple signal:** the UA matches AppleWebKit WITHOUT any Chrome/CriOS/FxiOS/EdgiOS marker; the iPad masquerade (platform "MacIntel" plus more than one touch point) counts as Apple too.
- **Installed-PWA signal:** `matchMedia("(display-mode: standalone)")` matches, or the iOS standalone flag is set.
- **Data-present signal:** the count of live visible items is AWAITED before deciding (a Promise-handling bug once fired the warning on an empty shelf).
- **Trigger:** warn iff (Apple signal) AND NOT installed AND items exist — shown from the 2nd session or after the first item write while uninstalled (NOT on first visit), re-nudged at most every 30 days.

> "Safari automatically deletes website data you haven't used in 7 days — including your shelf. Add owlshelf to your Home Screen to keep your data longer." (Plus: this is protection against eviction, not a guarantee — user clearing and device loss still apply.)

**UA spoofing (user switches their user agent) — the one UA-dependent edge case, made explicit.** Users can and do change the UA string; treat it as expected input, not an anomaly.

- **Invariant: UA may only modulate advisory notice copy.** No protocol, storage, or sync logic may branch on UA. Every functional check is a feature detection (`storage.persist()`, Web Locks, SharedWorker, `matchMedia("(display-mode: standalone)")`), none of which spoofing can fool. `isAppleUA` exists only to pick which *warning text* to show.
- **Identity is unaffected by design:** `deviceId` is minted locally per storage instance, and rooms authenticate by `sha256(roomKey)` + keyGen. A spoofed UA grants no identity, no access, and no protocol behavior change; to the relay it is untrusted metadata it never reads.
- **Spoofing away from Apple** (Safari pretending to be Chrome): the one real cost. `isAppleUA` goes false and the 7-day ITP warning is suppressed. Accepted residual risk: ITP is a deletion *policy*, not a detectable API, so the UA is the only available signal. Mitigation is bias toward warning: `persist()` denials, quota, and eviction notices fire on every platform regardless (§8.1 keeps warnings platform-independent), so the user still gets storage-hygiene advice, just not the Safari-specific copy.
- **Spoofing toward Apple** (Chrome pretending to be Safari): harmless over-warning. The remedy (install the PWA) is still beneficial, and the paid-room backup nudges (Notice 3, items 3–4) are platform-independent anyway.
- **Actually switching browsers** (Chrome → Firefox on the same machine) is the bigger real-world case and needs no new handling: it is a new origin storage, a new `deviceId`, and the standard new-device path (Notice 2: scan the QR or import the backup).

**Notice 2 — fresh PWA / new device (zero profiles, zero `room:*` in meta):**

> "Just installed owlshelf? Your shelf lives on your other device — scan its QR code (or import your backup file) to restore everything here."

Doubles as the generic new-device onboarding screen (this ships with first-run create/join/import UI, step 2); the catch-up does the actual restore.

**Notice 3 — PAID rooms escalate everything (license token in meta + iOS Safari tab):** payment changes the loss class — one ITP wipe takes data + room key + license token together, and the paid mailbox becomes unreadable ciphertext without the key.

1. Persistent, non-dismissible banner (no 30-day re-nudge amnesia): "This profile has a paid mailbox, but Safari deletes website data after 7 days without use — including your items, room key, and payment. Install owlshelf to protect it."
2. Install-now interstitial at the purchase-landing moment (user is most motivated).
3. License token goes INTO the profile export (§8.3); backup nudge fires automatically after successful purchase.
4. After purchase, if roster has only one device: "Add a second device — scan this QR. Insurance against device loss."
5. Offer the weekly-open fallback in the copy: ITP clock resets on any site interaction.

Scoping: items 3–4 apply to paid rooms on EVERY platform (site-data clearing kills key+token+data identically); the persistent banner + install interstitial are the iOS-specific intensifiers.

Rules: never warn Android/Chrome users (no 7-day cap there — `storage.persist()` covers Chrome); never attempt to detect the ITP clock (the notice must work while they're active).

## 8. Data durability

### 8.1 Media rules

- Compress at capture: ≤1024px WebP q0.8 via `OffscreenCanvas` (\~50× smaller); hard-fail if still &gt;1 MB. (Verified against the dialog: its "PNG, JPG up to 4 MB" copy is the RAW-input cap; the 1 MB rule is post-compression — accept ≤4 MB, compress, then hard-fail.)
- Blobs live in `files` keyed by the compound primary key `&[roomId+hash]` (room-scoped content addressing: two rooms never share a blob row, so room purge can't delete another room's only copy — audit 4.1.5). `items.imageUrl = "idb://<hash>"`. **The resolver takes the room too** (review-2 P1-3): a bare hash cannot find the blob — `mediaUrl.resolve({ roomId, hash })`, with the roomId of the OWNING row; the alternative (encoding roomId in the URL) was rejected because it would change every stored `imageUrl` at migration for no gain.
- **`idb://` is not renderable** (audit 4.1.1): browsers cannot resolve a custom scheme from IndexedDB. A shared resolver module (`mediaUrl.ts`) loads the Blob, creates an object URL, caches with reference counting, revokes on disposal, and exposes loading/missing/corrupt states. Every consumer (ItemCard, ItemDetailDialog, AddItemDialog, GlobalSearchPage) renders through it. Existing data-URL uploads are decoded + hashed at migration; seeded HTTPS covers follow the explicit keep-or-fetch policy.
- Blobs never ride op envelopes — separate room-bound, hash-verified chunked transfers (§6.6), bounded by total bytes/chunks, not just chunk size.
- **Cross-room moves copy the blob** to the destination room's `files` row (same hash, new roomId) in the same transaction as the destination put; the source blob remains referenced by the source tombstone until compaction. A move never makes one room's blob the other room's only copy.
- `navigator.storage.persist()`: feature-detect it, call it FROM A TAB (not because workers lack the API — MDN documents `WorkerNavigator.storage`, so audit-4 R4-P2-10 corrected the old justification — but because the permission decision needs a document context), inspect the boolean result, and keep the eviction warnings regardless. `estimate()` is origin-wide and approximate: label it as origin usage in the storage UI; compute per-room row/blob accounting separately if per-profile numbers are wanted.

### 8.2 Retention, GC, and compaction (one reference model)

The old rule pair — "ops are append-only, NEVER delete" plus "GC blobs unreferenced by current items after 7 days" — contradicted itself (history restore and tombstones need old blobs; append-only eventually fails on quota). Replaced by one model (audit 6.8):

- **The op log compacts to snapshot-plus-tail on a CONCRETE trigger (spec-gaps G7/§15.7), before quota pressure:** per room, when the op count exceeds `TAIL_OPS` (default 20,000) OR `estimate().usage / estimate().quota > 0.6`, whichever first. A snapshot = materialized rows + required tombstones/winner metadata + the FULL signed roster epoch chain from epoch 1 (audit-4 D3/R4-P1-4: the current roster alone would leave a post-compaction joiner unable to walk the chain from its pinned anchor — silently converting a verifiable room into an unjoinable one, or re-opening the round-2 forgery by trusting the current roster blindly; a snapshot without the chain is rejected as untrusted) + per-author high-water marks + media references; it lives in the `snapshots` store (§6.1, spec-gaps G2) as one serialized row per room. Compaction is idempotent and crash-safe: the snapshot is a pure function of the log prefix it covers. Peers whose cursor predates the retained tail receive snapshot + tail, never a silent gap.
- **A blob is deletable only when nothing in the model references it**: current rows, tombstones + winner metadata, conflict restores (a losing put is restorable from the log), the retained op tail, snapshots, active transfers, cross-room move copies (the destination room's row is a reference; the source tombstone keeps the source blob alive until compaction), and exports. "Not referenced by a current item" alone proves nothing.
- GC runs per room (files are room-scoped), AFTER catch-up completes and its end digest verifies, never mid-catch-up; crash-resumable; conservative by default so this device stays a valid blob source for peers.
- The paid mailbox TTL (§3.3) uses the same snapshot/tail semantics — one history model everywhere.

### 8.3 Export/import: backup + QR-less device onboarding

The QR flow breaks when both devices share a machine (you can't scan a QR shown on the same screen — Chrome→Firefox migration, laptop→fresh PWA install). The export feature closes it: same possession-authority as the QR, different key transport, plus a bulk seed that makes catch-up unnecessary for the snapshot.

**One feature, three uses** (same code path — import is idempotent by construction: ops dedup on `&[roomId+deviceId+authorSeq]`, rows resolve through the reducer; importing over partial state merges cleanly, importing twice changes nothing): 1. Backup (survive storage loss) · 2. Restore (rebuild after a wipe) · 3. Device transfer (join without relay traffic, QR, or even a network).

```
Export = { schemaVersion, crypto (suite header, salt, nonce),
           manifest { per-section hashes, per-author high-water marks,
                      logMode: "full" | "snapshot+tail" },
           rows, op log, files, room key + keyGen + roster anchor, relayUrl, licenseToken }
// logMode is explicit (review-2 P1-5): "full" only pre-compaction; after §8.2 the
// log is snapshot + retained tail. A post-compaction export is still a valid sync
// anchor and restore source — it is just not full history, and the manifest says so.
```

- **Consistent snapshot**: export reads rows, ops, files, room metadata, and high-water marks from ONE read transaction while mutations continue; the manifest + per-section hashes make a torn or truncated file detectable.
- **Staged, resumable import**: validate into staging storage, commit bounded chunks with checkpoints, verify all hashes, then atomically promote the room. Never expose a partially imported room as complete; never destroy existing state before validation passes.
- **Old generations can't downgrade**: importing an old `keyGen`/roster epoch never replaces a newer local key or roster. A sole surviving old backup restores offline data, then requires the authorized re-pair path before joining a newer room.
- **Custom relayUrl in the file** gets the same trust decision as a re-home: no credentials are sent to an imported or redirected endpoint without an explicit user-visible trust prompt.
- **Owner recovery is a designed case, not an accident**: an exported file grants MEMBERSHIP, not ownership. Ownership succession uses owner-signed transfer credentials (or multiple owners, or a documented recovery policy) — an imported member must never be able to forge ownership.
- **Versioned crypto**: `{ v: 1, kdf: "PBKDF2-SHA256", iterations: 600_000, cipher: "AES-256-GCM" }`, salt and nonce in the header, manifest authenticated. **Quick transfer** (unencrypted, same-machine moves, delete-after-import nudge) stays as an explicit, warned exception.
- **Identity ≠ history**: the importing device KEEPS ITS OWN deviceId; imported ops retain their original deviceId. A device importing a PRE-compaction export holds the op log from op zero → a complete history source and a valid sync anchor for the next joiner; a post-compaction import carries snapshot+tail (`logMode` in the manifest) — an anchor, not full history (review-2 P1-5).
- **Not-backup honesty ships here**: sync status shows "not yet copied to another device" while a room has one device; the export UI is where the "treat this file like a password" line lives.

### 8.4 Client storage scaling (what "remember every transaction" actually costs)

**Premise check first: no device remembers every transaction forever.** §8.2's compaction turns the log into snapshot-plus-tail; the full log exists only (a) transiently between compactions and (b) deliberately inside exports (a complete history source, §8.3). Steady-state per-device storage = materialized rows + referenced blobs + latest snapshot + retained tail + outbox/pending bookkeeping. Of these, only the tail is a policy knob; everything else is bounded by the user's actual library.

**Growth model (order-of-magnitude; Gate G replaces with measured numbers):**


| Component                 | Estimate                                                | Bound                                        |
| ------------------------- | ------------------------------------------------------- | -------------------------------------------- |
| Op record                 | \~0.5–1 KB                                              | \~600 B payload + opId/seq/HLC/author fields |
| Log growth, active user   | 2,000 items \~5 writes each/year ≈ 10k ops ≈ \~10 MB/yr | Compacted into the tail; not cumulative      |
| Blobs (the dominant term) | \~30–100 KB per cover (≤1024px WebP, §8.1)              | Hard-fail &gt;1 MB; GC per §8.2              |
| Retained tail             | low MBs                                                 | Config knob, sized below                     |
| Snapshot                  | ≈ materialized rows (KBs–low MBs)                       | Current + one per compaction                 |


**Quota headroom (platform rules drift; verify at Gate G):**


| Platform                         | Per-origin quota                                                            | Notes                                                                             |
| -------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Chrome / Edge (desktop, Android) | up to \~60% of free disk                                                    | Incognito \~5%; `persist()` = best-effort durability, evicted only under pressure |
| Firefox                          | on the order of 10% of disk                                                 | `estimate()`-driven warnings                                                      |
| Safari / iOS 17+ / macOS 14+     | up to \~20% of total disk; installed Home Screen / Dock web app up to \~60% | ITP 7-day eviction in tab mode (§7.4); install + persist to mitigate              |


Worst case in the matrix (Safari tab mode on a 64 GB iPhone): \~12 GB available vs \~200 MB model ≈ 1.5% of quota. At bookshelf scale the binding risk is **eviction policy, not capacity**: ITP wipes, storage pressure, user clearing. §7.4's notices and §8.3's exports address those; quota exhaustion is a non-issue on any supported platform.

**Pressure behavior is designed, not hoped for:** compaction runs BEFORE quota pressure (§8.2); media GC is the next relief valve; uploads &gt;1 MB hard-fail at capture (§8.1); a `QuotaExceededError` on a user write surfaces as an actionable storage notice (`estimate()` labeled origin-wide, §8.1), never as silent loss. Ops are small and tail-bounded, so quota failures should only ever come from blobs, which per-room accounting can attribute.

**Tail sizing is the real scaling decision**, because it multiplies per device and bounds three guarantees: how far back history and conflict restores reach (losing puts are restorable only from the retained log, §8.2), how old a peer's cursor can be before catch-up needs snapshot+tail instead of a plain contiguous range (safe, but a bigger transfer), and how long a device can be offline and still fast-forward. Default rule: tail ≥ the longest expected peer absence (\~90 days of ops for the room's most active author), reassessed at Gate G against measured op rates. Shrinking below that trades storage for more snapshot+tail transfers and shorter restore windows, never correctness.

---

# Part C — Relay

## 9. Relay protocol

> **Amendment (2026-11-25) — a socket carries a DEVICE, not a room.** The
> behavior below describes a socket bound to one room at the hello. That binding
> is now established by the hello and every FURTHER room joins the same socket
> with `{v:1, type:"join", roomId, keyGen, hash}` (and leaves with
> `{v:1, type:"leave", hash}`); the relay answers `{type:"joined", hash,
> keyGen}` or `{type:"join-refused", hash, code, reason}`, and presence carries
> `hash` so a member list can be attributed to its room. Rationale: a socket per
> room makes the connection count "rooms installed", and a per-IP cap cannot
> describe an address that CGNAT shares between households — one socket per
> device is the only stable unit. The single-room behavior below is unchanged
> for the hello and remains the wire-compatible path. Implementation notes,
> failure semantics and executed evidence: `owlshelf-code-vs-plan.md` §7.13.
> The per-IP knob is 12, not 3, for the arithmetic in §2.4 of the same file.

The relay is a blind, room-bound fan-out. It cannot read envelopes (AEAD), cannot authorize anything (signed control plane lives with clients), and remembers nothing but transient sockets and hashes.

**Relay behavior — the complete admission-to-reap contract.** ONE process (uvicorn `--workers 1`); a process-local room dict cannot fan out across replicas — rungs 2-3 of the scale ladder are sticky sessions at the LB plus ephemeral pub/sub, never silent load-balancing (audit P0-8; reasoning: §9.1). Everything below is REQUIRED BEHAVIOR with named constants; it gets transcribed into `relay.py` at step 5 and verified under load at Gate G (review-2 P1-6, audit-2 N15: the pass-3 skeleton called nine helpers that did not exist — no behavior below may reference an undefined mechanism).

**The knobs (each is a named constant, tuned at §11/Gate G):** origin allowlist (only owlshelf pages may connect); global connection cap \~20,000 (about 2x the §11 permessage-deflate memory ceiling); room cap 10 connections; 3 connections per IP (sibling contexts of one device are allowed; more is churn); heartbeat every 30s; drop after 2 missed pongs (half-open detection in \~60s); idle disconnect 5 min; reap empty rooms after \~24h; per-connection byte budget \~2 MB/s sustained, \~5 MB burst (message-COUNT limits miss 512 KB frames); frame cap \~512 KB enforced at the WebSocket protocol layer (uvicorn `--ws-max-size`); 8s handshake deadline; bounded per-connection queue (\~64 frames); 5s per-send deadline.

**Admission — in order, and each failure closes the socket with NO side effects:**

1. **Origin check.** The request's Origin must be on the allowlist. Third-party pages may not open sockets at all; this is the cheapest abuse stop and it runs before anything is allocated.
2. **Global cap.** At the process ceiling, refuse with "try later" (close 1013). Reject NEW connections, never evict healthy ones.
3. **Per-IP cap.** More than 3 sockets from one IP is churn or abuse; refuse.
4. **Handshake.** The hello must arrive within 8s. The relay checks SHAPE ONLY and never parses payloads: a 64-char hash string, a UUID connectionId, a bounded roomId string, and an integer keyGen in range. Any failure closes politely.
5. **Room generation (audit-2 N16).** The FIRST hello to a hash fixes the room's keyGen; every later hello must MATCH it or be refused. (Pass 3 checked each connection's gen against itself — vacuously true; the room-level check is the real one. The structural protection remains the hash change: a rotation is effectively a new room.)
6. **Room cap.** An 11th connection to one room is refused (1013).
7. **Connection identity.** The connId is CLIENT-minted — ONE ID space (review-2 P0-3: relay-minted ids meant `to:` could never address a peer). A duplicate or malformed connId is refused, never overwritten: a hijacker would gain only AEAD ciphertext it cannot read. Any hash mints a room — bounded by reaping and the admission caps (review-2 P2-5).

**Message loop.** Frames arrive as text and are parsed; oversize frames are rejected at the protocol layer. Any inbound frame proves liveness (heartbeat bookkeeping). A heartbeat `pong` is consumed, never routed. A frame whose roomId or keyGen does not match the socket's bound room is dropped (defense in depth; the real binding is AEAD). Each connection spends from its byte budget per frame; over budget is a hygiene disconnect. The relay stamps `from` = the sender's connId on every forwarded frame, then routes: a `to` naming a known conn is delivered ONLY to it; a `to:` MISS is a DROP, never a broadcast fallback (P0-5/P0-8); a missing `to` fans out to every OTHER connection of the room. Fan-out goes through each recipient's bounded queue — the room is never blocked on one slow consumer, and each recipient gets its own copy.

**Presence.** On join, leave, and reap, the relay broadcasts a plaintext presence frame (the room's member connectionIds). It is the ONE non-Envelope wire message (audit-2 N19): the relay cannot seal anything, so it carries no keyGen and no body — routing metadata the relay already owns, consumed by clients as presence only. It is how a requester learns its peers' addresses.

**Writer and backpressure.** Each connection has a writer draining its bounded queue with a 5s per-send deadline. Queue overflow, a blown deadline, or a dead socket = slow consumer: disconnect it. Bounded queues + deadlines + disconnects means NO unbounded growth path — a slow consumer costs a connection, never memory.

**Heartbeat, idle, reaping.** A per-connection heartbeat task pings every 30s; 2 missed pongs (roughly 60s) drops the socket — this catches half-open sockets from backgrounded phones and keeps Cloudflare's \~100s WS idle timeout and 125s proxy read timeout from reaping live-but-quiet sockets (§11.2). A socket quiet for 5 min with an empty queue is idle-disconnected (ping-pong alone keeps a live sync alive). When the last connection leaves, the room is scheduled for reaping \~24h later. Per-IP and per-room bookkeeping is updated on open AND on the single cleanup path that also tears down tasks and sockets on any exception.

**Client-side counterparts (binding, not implementation).** The client computes `sha256(roomKey)` ONCE and sends it; the relay never hashes again — one encoding, one lookup path (the old double-hash mismatch is gone for good). `moved` redirects are served only from operator-set config, never from client messages (audit P0-8); the signed `rehome` control op travels E2E between clients, with a user-visible trust prompt before credentials are sent to a new endpoint.

Protocol notes:

- **Rotation is re-pair-shaped (P0-6/P0-8), with one bounded exception:** a rotation mints a new key → a new hash → effectively a NEW room. There are no aliases, no grace lists, no `old` keys — but the old hash's room does NOT simply reap empty: the owner keeps it alive for `ROTATE_NOTICE_WINDOW` (30 days) to serve the signed rotation notice (§6.7, audit-4 D4/R4-P1-5). Old-generation hellos fail the ROOM-level gen check at admission (`Room.key_gen`, audit-2 N16: the pass-3 per-conn check compared a conn's gen against itself, which is vacuously true; the structural protection is still the hash change). Nothing here can accidentally re-admit a revoked device, even after relay restarts (security state is not "remembered", it is structural).
- **Heartbeat is an APP-LEVEL frame (spec-gaps G4, §15.4)** — `{type: "ping"}`/`{type: "pong"}` — because the consistency audit PIGGYBACKS on it (§6.6); a protocol-level WS ping cannot carry a payload, and the audit would have no ride. The 30s cadence, 2-missed-pong drop, and 5-min idle disconnect are named constants in the contract above.
- The remaining notes (hash-once, idle/reap/deflate knobs, moved/re-homing) are stated once, in the contract paragraphs above — audit-4 R4-P2-8 deleted the duplicated restatements.

### 9.1 Relay scale: why one process is enough (and the ladder if it ever isn't)

**Why rung 1 is the design point, not a limitation:**

1. **Load shape.** Per connection, fan-out is a dict lookup + a queue put; envelopes are \~600 B AEAD ciphertext the relay cannot even read. §11.1's model puts CPU at \~5% at stretch; the binding constraint is RAM (deflate windows), \~10–12k concurrent per process — and cloudflared multiplexes so the VPS never even holds N TCP sockets.
2. **Demand reality.** The product is room-per-profile personal bookshelves with QR-paired friends. Even a generous future (say 1,000 users × 3 devices, all connected) is \~3k connections ≈ a quarter of the rung-1 ceiling. Room dict tracks *daily-active* rooms (24h reaping), not enrollment.
3. **Correctness, not just capacity.** A process-local `ROOMS` dict must see the whole room. Two replicas behind a round-robin LB split rooms permanently and silently — the exact two-island partition from §6.6, manufactured while every device shows "connected" (audit P0-8). And scaling the relay buys nothing for correctness anyway: durability lives in client outboxes, catch-up is peer-driven, so even a slow or restarted relay only *delays* delivery; it cannot diverge state. The relay's job is so small that it fits in one process, and its failure modes are already absorbed by clients.
4. **Complexity budget.** Rungs 2–3 add new failure modes (LB rebalancing splitting a room mid-session; bus partitions) that would need their own Gate-level verification. Not justified while rung 1 has \~4–10× headroom.

**The ladder (rungs 2–3 are relay-only changes; clients and protocol never change):**

- **Rung 1 (this design):** one process, `uvicorn --workers 1`. Correct by construction; no LB, no bus, no ops persisted anywhere server-side.
- **Rung 2 — sticky WS sessions at the LB:** route all of a room's connections to the same node, so each node again holds complete rooms. Watch: rebalancing can split a room mid-session; reconnects self-heal it, but room affinity must be stable, not per-request.
- **Rung 3 — ephemeral pub/sub backbone (Redis pub/sub or NATS):** any node fans out to any member via the bus; no node owns a room. **Hard line: ephemeral message passing only, never op persistence.** This is the one legitimate future use of Redis — as a bus, not as the §4 cache; the moment ops are buffered or stored server-side it becomes store-and-forward, which the whole architecture rejects.

**Revisit trigger:** Gate G measured concurrent connections approaching \~50% of the rung-1 ceiling. Until then §11's numbers are model-only and the ladder stays here as design intent, not a roadmap.

## 10. Relay security (layered; the stateless contract intact)

1. **E2E AEAD — v1 baseline (this is the fix for P0-7):** every envelope is AES-256-GCM under the room key, keyGen in the additional data, fresh nonce per message. The relay and Cloudflare's TLS termination see ciphertext and routing metadata only. This is what finally makes the blast-radius claim TRUE: **relay compromise = availability + metadata visibility, never durable forged state.** A malicious relay can drop, reorder, replay, and inject, but injected/modified envelopes fail their tags and are discarded without touching op storage, clocks, or cursors; replayed valid envelopes are rejected by dedup + contiguous cursors; cross-room injections die at the room string check AND the tag. Origin checks and TLS remain, but the threat model no longer trusts them.
2. **Signed control plane:** per-device Ed25519 keypairs (meta); owner-signed, monotonically ordered roster epochs; control ops device-signed. The relay is never in any authorization path. `role`/`canRotate`/`deviceId` fields are data, not proof.
3. **Perimeter — container pod + Cloudflare Tunnel:** relay container runs uvicorn on 127.0.0.1 (optionally `network_mode: none`); a `cloudflared` container in the same pod shares its network namespace and opens OUTBOUND-ONLY tunnel connections to the CF edge. No inbound ports exist on the VPS at all (firewall: deny all in; SSH via Tailscale or tunnel). The Caddy/nginx layer is DELETED — CF terminates TLS (now harmless to content confidentiality because of AEAD; only traffic metadata is visible to CF). CF account is the crown jewel: 2FA, scoped revocable tunnel tokens. Frontend `RELAY_URL` stays repointable for CF-outage independence.
4. **Transport:** origin allowlist at the relay (only owlshelf pages may open sockets — stops third-party sites driving the relay from victims' browsers; headers pass through CF). Handshake deadline 8s. Auth attempts rate-limited per IP.
5. **Auth — one canonical hash, honestly scoped:** the client sends `sha256(roomKey)`; the relay resolves it via the ROOMS dict lookup (review-2 P2-4 reconciled prose and code: `hmac.compare_digest` was prose aspiration while §9's dict IS the canonical check — constant-time comparison adds nothing against 256-bit random hashes), emits generic error codes, keeps hashes memory-only (restart wipes them; nothing to steal from disk). Residual, documented: the transmitted hash is a replayable bearer credential FOR CONNECTIVITY ONLY — replay buys an attacker a connection to a room whose legitimate members aren't in (DoS/visibility), not content (AEAD) and not durable state (signatures + dedup). v2 hardening: challenge/proof or per-device handshake.
6. **Possession credentials live in Dexie `meta`, NEVER cookies:** cookies auto-transmit on every request including the WS handshake (key lands in proxy/access logs); ITP caps script-writable cookies hardest; SharedWorkers have no `document.cookie`; cookies are for server-issued session tokens — a server-trust model this architecture rejects. Room keys and license tokens move only when OUR code moves them (QR fragment, AEAD envelope, export blob).
7. **Resource ceilings:** frame cap \~512 KB; room cap 10 connections; conn\_per\_ip \~3; idle disconnect 5 min; systemd MemoryMax/CPUQuota; slow-consumer = bounded queue + 5s send deadline + disconnect (never unbounded growth). **These are specified behavior, not prose aspirations** (review-2 P1-6, audit-2 N15/P1-6): the §9 relay contract REQUIRES all of them with named constants — origin allowlist, global admission cap, conn-per-IP, room cap, per-connection byte budgets, 30s heartbeat with 2-pong drop, 5-min idle disconnect, frame cap at the WebSocket protocol layer, and room reaping — and forbids referencing any undefined mechanism. Gate G verifies them under load before any real traffic; until the contract is implemented in `relay.py` and exercised, the relay stays disabled.
8. **Anti-freeloader:** origin check + connection caps + room reaping make abusing the relay as a free fan-out service pointless; escalate to hashcash PoW in the handshake only if abuse is observed.
9. **Privacy/ops:** log connections/bytes/errors, NEVER payloads or keys. Metrics endpoint on localhost only. Dedicated unprivileged user.

### 10.1 Abuse (protocol-aware attacker)

Can't prevent use of a public protocol — bound every vector's cost. Always-on: per-connection **token bucket by BYTES** (\~2 MB/s sustained, 5 MB burst [corrected 2026-11-24: this line said MB/min and §9 says MB/s; G6]; message-count limits miss 512 KB frames), per-room aggregate budget (20 MB burst), **global egress governor** (hard token bucket \~100 Mbps), per-IP churn throttle with temp-bans. **Governor semantics, reconciled** (audit 5.2.7): under global pressure the relay sheds MESSAGES first (drop in the loudest rooms — degrade, never die) and rejects NEW admissions; it disconnects sessions only on hygiene violations (missed pongs, idle, budget breaches, send timeouts). Durable client catch-up (§6.6) guarantees that any shed traffic is re-requested later, so relay shedding can delay sync but never lose data. Amplification math: room cap 10 → one zombie room ≈ 2.4 Mbps egress, \~5 Mbps per attacking IP → \~40 IPs needed to touch the pipe, and the governor sheds before saturation. Escalation ladder: (1) budgets/caps, (2) hashcash PoW if churn abuse is observed, (3) room registry via member-introduction tokens (weakens statelessness — last resort), (4) CF Bot Fight Mode + the free rate-limit rule on the WS upgrade path. Worst case for real users = delayed sync, never lost data. **Room-creation DoS (review-2 P2-5):** any well-formed hash mints a room (`setdefault`); an empty room costs \~KB and 24h reaping bounds the count, so mass minting costs an attacker one capped, rate-limited connection per room; the PoW escalation ladder applies if it is ever observed in practice. One-line ToS on the domain.

## 11. Capacity &amp; platform limits

### 11.1 VPS estimate (2 vCPU / 2 GB / 200 Mbps; model, not benchmark — Gate G replaces it with measured numbers)


| Resource                          | Budget           | Per-unit cost | Ceiling                                                 |
| --------------------------------- | ---------------- | ------------- | ------------------------------------------------------- |
| RAM (idle conns, no deflate)      | \~1.75 GB usable | \~25 KB/conn  | \~70,000 idle connections                               |
| RAM (permessage-deflate on)       | \~1.75 GB        | \~150 KB/conn | \~12,000                                                |
| CPU (2 vCPU, Python fan-out)      | 2 cores          | \~75 µs/msg   | \~25,000 msgs/sec                                       |
| Bandwidth (600 B ops × 3 fan-out) | 200 Mbps         | 2.4 KB/op     | **\~10,400 ops/sec** (was misstated as 14k)             |
| Process                           | 1 uvicorn worker | —             | \~10–20k concurrent conns (binds first with deflate on) |





| Tier                 | Concurrent connected devices | Enrolled users | What bind                                  |
| -------------------- | ----------------------- | -------------- | ------------------------------------------- |
| Comfortable          | \~2,500                 | \~150,000      | Nothing — all under 25%                     |
| Stretch (deflate on) | \~4,800                 | \~320,000      | RAM: deflate windows                        |
| Hard ceiling         | \~10–12k                | \~700,000      | Single process (10–20k) ∩ deflate RAM (12k) |


The previous "theoretical 28.6k concurrent / 1.9M enrolled" row was wrong (audit 5.2.5): it exceeded the single-process ceiling it itself stated. Beyond \~10–12k concurrent, the scale path is the §9.1 ladder (sticky LB sessions, then ephemeral pub/sub), not this box.

Binding constraint is RAM, then the process; file descriptors are mostly irrelevant (cloudflared multiplexes user WS connections as streams over a few outbound tunnels — the VPS never holds N TCP sockets). Room dict follows *daily-active* rooms thanks to 24h reaping (\~140 MB at 320k enrolled users). Checks at stretch: CPU 5%, op bandwidth 21/200 Mbps. Persistent server storage per enrolled user: **0 bytes**. Caveats: Cloudflare binds before the VPS does; blob traffic is the bandwidth wildcard (10 simultaneous profile restores saturate the pipe — the trigger for the WebRTC fast path, §4); verify against the deployed topology before using any number for pricing promises.

### 11.2 Cloudflare limits (checked against Nov 2026 docs; verify deployed behavior in Gate G)

- No published concurrent-connection cap found — treat the VPS RAM/process as the real limit, and the absence of a found cap as a data point, not a guarantee.
- WS idle timeout \~100s free-tier (Enterprise configurable); Proxy Read Timeout 125s; client↔CF keep-alive 400s; tunnel↔origin idle 900s. The 30s heartbeat covers all.
- **Edge deploys terminate WebSockets routinely** — reconnect + catch-up must be silent, never an error state.
- A WebSocket counts as one long-lived HTTP request; origin→client bytes count toward analytics. Free plan: 1 rate-limiting rule (spend it on the upgrade path).
- cloudflared: \~4 edge connections per replica; run a second tunnel replica for redundancy without touching the relay.

---

# Part D — Execute

## 12. Implementation requirements &amp; edge cases

1. **Multi-tab / single writer** (§5): SharedWorker owns commands, clock, reducer, sockets. Fallback ladder concretized in §5.4 (Web Locks leader + dedicated Worker; tab-mode degradation). Residual Android dual-context: connectionId socket keys + `&[roomId+deviceId+authorSeq]` `ConstraintError`-as-dedup.
2. **Leaving a room does NOT erase data from peers** — revocation cuts future access, never past possession (inherent to gossip). Disclose at BOTH custody events: (a) share/QR screen: "Anyone you share with keeps a copy while they're a member — removing them later stops new changes, never deletes what they already have"; (b) leave/remove confirm dialog restates it. When *you* leave, purge that room's rows, ops, files, and meta locally; the signed leave control op + outbox entry survive OUTSIDE the purged log until acked (§6.7).
3. **`deviceId` in Dexie `meta`** (§6.1): transactional check-then-put creation; module-level promise; minted FRESH on first v2 open — there is NO old localStorage key to migrate (spec-gaps W2: no `deviceId`/`DEVICE_ID` exists anywhere in the source; the migration task was a phantom and is deleted). Plus the per-device **Ed25519 signing keypair** in meta (control-op signatures, §6.7).
4. **`idb://` resolver is mandatory UI infrastructure** (§8.1): object-URL creation with refcounted cache and revocation; loading/missing/corrupt states; used by every image consumer. Ships in step 4, not "later".
5. **Re-homing**: `relayUrl` per-room in meta AND in the QR/export; the signed `rehome` control op announces the move E2E; the OLD relay serves `moved` only from operator config (never from client messages); a user-visible trust prompt precedes sending any credential to the new endpoint. A relay domain is never decommissioned abruptly — it ends its life answering "I've moved."
6. **Upgrade UX is two releases** (§2 step 1→2): the raw-IDB compat release adds `versionchange` close/reload so already-running old bundles stop blocking; the Dexie release adds `blocked` banners + `versionchange` prompts. Keep schema changes additive; test migrations against real copies of browser DBs.
7. **Roster = owner-signed epochs as ControlOps** (§6.7), not a free-form synced table: `remove-device`/`rotate-key` verify signature + epoch monotonicity, never self-asserted roles. Conflict resolution is a user action minted as a new op (§6.4).
8. **Export cursor init**: import seeds `cursorIn` from the export's per-author high-water marks (contiguous prefixes only, seeded as `max(local, imported)` — never backward, review 2) to avoid a wasteful full re-pull on first connect.
9. **Dev hygiene**: `devOptions.enabled: false` in dev (dev SWs serve stale cached bundles and break migration debugging); a dev-only `?clear-sw` route that unregisters SWs + clears caches; keep dev on `localhost` or a staging subdomain — NEVER develop against the production origin (separate origin = separate IndexedDB). ONE manifest source; fix `48x46`; ship the icon the manifest names.
10. **Abuse &amp; ToS** (§10.1): one-line ToS on the domain; abuse budgets always-on; governor sheds messages/rejects new, disconnects only on hygiene.
11. **Same-device echo is expected** under connectionId keys: the relay can only exclude the *sending socket*, so a device's sibling context may receive its own ops back — harmless (AEAD verifies, dedup drops, sibling contexts share IndexedDB anyway). Document, don't "fix".
12. **Location delete has defined semantics**: cascade = location-delete op + child item-delete ops minted in ONE worker transaction; a concurrent item-move resolves by the reducer's total order; orphans (items referencing a deleted location via a lost race) are quarantined visibly, never hidden. `deleteLocation` must honor the dialog's promise ("all contained items are deleted").
13. **Counts are derived, never denormalized**: every count comes from live visible rows (§6.5). This deletes the `itemCount` lost-update window, the Promise-comparison bug class, and remote recount drift in one move.
14. **First-run is a feature, not a dead end**: `populate` stays empty AND create/join/import UI ships with step 2 (ProfileSelectPage gains actions). Save errors: dialogs await acks, stay open, preserve input, disable double-submit (§6.5).
15. **Sole-copy honesty**: sync status shows "not yet copied to another device"; warn when a room has one device; `persist()` requested from a tab with the boolean checked; never market sync as backup.
16. **Moves are two ops across rooms, never one**: same-room move = one `put` with the new `locationId`; cross-room move = destination `put` (new rowId) + source `delete` tombstone, copy-before-delete, both minted in one worker transaction but synced independently. A lost destination put leaves the item in the source; a lost source delete leaves a duplicate that the conflict list surfaces. Media is copied room-scoped; bulk moves report per item; a revoked device cannot move. No new wire type (§6.4).

## 13. Verification gates (audit §8, scoped by tier)

Full test enumerations live in the audit's §8 (adopted verbatim as the acceptance criteria). Summary and scoping:

**Execution harness — a binding rule, not a nicety.** Audit-2 proved the point empirically: it EXECUTED the plan against real Dexie 4.4.7 + fake-indexeddb and found defects that two prior reading passes could not see. Therefore:

- **Untrusted by default.** A spec behavior that has not EXECUTED against real Dexie is treated as unverified, the same way the banner treats a section that contradicts the audit. Reading the spec, and even reading the implementation, is never sufficient evidence of correctness.
- **The harness is the FIRST deliverable of step 3**, before hand-testing anything in browsers: fake-indexeddb + real Dexie on Node, running the ACTUAL worker modules — the same code that ships, never a test double — with injectable clock and randomness seams so HLC and ordering tests are deterministic and repeatable.
- **Pinning policy (the audit's source-verified facts are version-sensitive).** Dexie and fake-indexeddb go in as EXACT versions (no `^` — the repo's current ranges drift within semver, which is declaring, not pinning), the lockfile is committed and installs run `npm ci`, and Node is pinned via `engines` + `.nvmrc` (audit-2 executed on Node 26.3.1). A harness on drifted dependencies tests a different library than the one this plan was verified against; upgrades are deliberate: bump the exact pin, re-run the full harness, and re-verify the schema facts against the new source.
- **Two checked-in artifacts — one narrow amendment to pass 5 (audit-4 D5/R4-P1-7).** `stores.ts` (the v2 stores declaration as ONE constant) and `harness/` (the invariant tests, run in CI). The stores table has been wrong in EVERY round (no rowId index, then no state, then no roomId, then no migrateStaging), and a markdown table cannot be executed; the plan's own rule says unexecuted spec is unverified, so the ONE artifact that must be executable is the declaration. The harness imports `stores.ts`, so a schema edit that breaks a query fails in CI, not in round 6. This is NOT a return to skeletons — everything else stays behavioral spec.
- **Every executed audit-2 failure becomes a named, permanent regression test**, so a defect found by execution can never silently return. The audit-4 executions join them: a rejected op freezing its author's cursor, a same-seq/different-opId fork hidden as dedup, the absorb pushing past MAX_SKEW, the absent-member ack deadlock, and the pre-commit `onsuccess` ack. The initial set, each proven reachable ONLY by execution: a hostile far-future `{ts: now+23h, counter: MAX}` op bricking mints for \~23h (N5); a fractional `authorSeq` buffered in `pending` forever because the gap can never fill (N14); a resolve without content wiping the row (N11); `where("roomId")` throwing DataError on an unindexed property (N9) and the SchemaError twin on the outbox (review-2 P0-4) — schema failures that reading the stores declaration does not surface; a `deletedAt: 0` tombstone rendering live under a falsy check.
- **The edge-case classes that reading misses, tested by construction:** exact-boundary values (MAX, MAX+1, skew±1ms), value coercion (0, "", fractional numbers), cross-field interactions (a valid op whose PAYLOAD is invalid), and state that is legal per type but illegal per invariant (a well-shaped resolve with no content). Property-based tests cover the reducer and cursor with generated permutations — the space is too large to enumerate.
- **Division of labor, honestly stated.** The harness owns the logic and data layer; it CANNOT simulate real workers, WebKit ITP, half-open sockets, leader election, or quota under browser eviction — those stay with gates A–H in real browsers. Harness-first means every gate test that CAN run there runs there first (fast, deterministic, debuggable), and the browser matrix verifies what only browsers can.


| Gate                                                               | Proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Required before                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **A — Upgrade, migration, crash, quota, old tabs**                 | Real v1 data migrates (SINGLE legacy DB — the `inventoryDB` path is deleted pending a user census, §6.1/W1); interrupted/chunked migration resumes idempotently; quota aborts keep originals recoverable; two devices with identical legacy IDs don't overwrite each other; nonempty join rejected ROOM-scoped, never device-scoped (audit-2 N10 — a device may hold several rooms); post-migration live stores hold each row exactly once (staged promote) and every migrated profile's id === its roomId; the promote transaction carries the baseline ops into `db.ops`/`db.outbox`, and a FRESH peer restores the complete pre-migration state from them + tail (audit-2 N2/N21: staged-then-dropped ops restored nothing); first-run flows work; a write made WHILE migration runs SURVIVES the promote — the idmap-scoped delete predicate, where a `clear()` implementation passes "each row once" and fails only this test (audit-4 R4-P0-4/D6); baseline `authorSeq` starts at the destination room's `nextAuthorSeq` (R4-P2-12); UNMODIFIED seed rows are removed (idmap `SEED_REMOVED` sentinel, no staged copy, NO baseline op, nothing synced) while MODIFIED seed rows survive as remapped user data — a mid-migration edit flips a row into the kept class (owner decision 2026-11-20, §6.1 rule 10)                                                                                                                                                                                                                                                                        | Step 2 → step 3                                          |
| **B — Reducer permutations &amp; property tests**                  | Every op permutation/duplication/batching pattern converges all replicas: put/put, put/delete, equal HLCs, stale local writes, counter overflow, worker restart, backward clock, malformed HLCs; a received far-ahead HLC advances the local clock before the next mint (`hlcReceive` inside the adoption tx); a hostile far-future `{ts: now+23h, counter: MAX_COUNTER}` op is REJECTED as malformed — the pass-4 absorb was itself defective and is deleted (audit-4 R4-P0-2, executed), and the room stays joinable; a quarantined slot never freezes its author's successors (R4-P0-1); a same-seq/different-opId op is flagged as a fork, not dropped as a dup (R4-P0-3); a restored device's first mint does not collide (restore rule, R4-P0-3); dedup runs BEFORE the clock check (R4-P2-2); the reducer ALWAYS writes `deletedAt` (R4-P2-1); the ack resolves on `tx.oncomplete`, never request success (R4-P1-6); `resolve(keep:"row")` materializes `payload.content` flat, not nested, and a resolve WITHOUT content is rejected with zero row change (audit-2 N11); unknown op types and non-integer `authorSeq` are quarantined before the tx (audit-2 N14); no local key ever appears on the wire; runtime consistency audits (§6.6) agree on digests after every catch-up and resolve                                                                                                                                                                                                | Step 3 → ANY relay                                       |
| **C — Fresh, gap, interrupted, symmetric catch-up**                | Empty cursor restores full history; gaps/dupes/reordering never advance cursors past a hole and always repair later; every chunk/end-marker interruption resumes; offline ops transfer BOTH directions after restart with no memory queue; replies reach only their requester through the ONE connection-ID space (client-minted, relay-keyed, `from`-stamped, presence-advertised; a `to:` miss is a drop, never a broadcast); late ops at-or-below the prefix never regress the cursor, and re-delivered dups still drain pending gaps; catch-up requests fan out to EVERY presence member and a single stale responder's "complete" reply does not mark catch-up done — overlapping replies dedup no-op, and the end digest cross-checks them (audit-2 N12); a two-island partition (A↔B, C↔D, then heal) converges with both sides' cursors repairing; replies are ELECTED (one responder, others suppress — audit-4 R4-P1-2), completion waits the SETTLE window and a late contradiction re-opens it (R4-P1-3), and acks terminate against a member absent past ACK_GRACE (R4-P1-1)                                                                                                                                                   | Step 5 enablement                                        |
| **D — Forgery, replay, cross-room, revocation, relay adversaries** | Forged ids/roles/HLCs/tables (including `table: "meta"` and cross-room rowIds)/payloads/rooms/hashes/chunks rejected with zero materialized change (quarantine records only, §6.4/D1) — as are unknown `op.type`s, fractional/negative `authorSeq`s, and resolves without content (audit-2 N11/N14 + audit-4 D1: quarantined with zero materialized change, one durable record; a quarantined slot never freezes its successors and `pending` never buffers an unfillable gap); relay modify/inject/reorder/drop/replay causes availability loss only; revoked devices (connected AND offline) lose access with no grace, including after relay restart/reap; offline leave completes after purge; the in-band rotation notice stops a stale member's mints in the old room (audit-4 D4/R4-P1-5); a post-compaction joiner verifies ownership through the snapshot's epoch chain — a snapshot without it is rejected (D3/R4-P1-4)                                                                                                                                                                                                       | Steps 5–6; pairing ships only after the adversarial half |
| **E — Media, UI, retention**                                       | `idb://` renders + cleans up everywhere; data-URL/HTTPS migration without silent loss; GC with references from history/tombstones/snapshots/transfers/second room deletes nothing reachable; quota during save keeps the dialog open with input intact; live search repaints; counts/search exclude tombstones consistently; same-room move converges; cross-room move copies then tombstones, a lost destination put loses nothing, a lost source delete surfaces the duplicate, the blob is copied room-scoped, a revoked device is refused, and a bulk move reports per item                                                                                                                                                                                                | Step 4                                                   |
| **F — Export, import, compaction, recovery**                       | Consistent snapshot under mutation; tampered/truncated/duplicate imports rejected or safely reported; old keyGen never downgrades; sole-old-backup restore + re-pair works; compaction converges fresh/stale/tail-predating peers and a post-compaction joiner verifies ownership through the snapshot's epoch chain (audit-4 D3/R4-P1-4); sole-copy loss reports "not backed up", not fake success                                                                                                                                                                                                                                | Step 7                                                   |
| **G — Real browsers, workers, relay load**                         | Chrome/Firefox/Safari desktop + Android Chrome/PWA + iOS Safari/Home-Screen PWA (separate containers!); multi-tab, PWA+tab dual workers, leader fallback, BFCache, reconnect storms; persist() granted/denied/unavailable; UA spoofed in both directions (Chrome-as-Safari over-warns harmlessly, Safari-as-Chrome loses only Safari-specific copy; sync identical, zero functional branches on UA); relay under heartbeats, edge restarts, slow consumers, admission caps, reaping — measured numbers replace §11's model | Every release; §11 recalibration                         |
| **H — Paid mailbox only**                                          | Fresh-device restore beyond TTL with no peer; rotation with pending mailbox entries and offline members; server never needs plaintext keys; payment→token issuance, private-key custody, replay/refund/revocation, lost token/key export, owner recovery, support procedures; stated storage/retention/privacy/SLA limits                                                                                                                                                                                                  | ANY charging                                             |


Tier scoping: the free overlap release requires A–E + G (C/D before the relay is enabled; the adversarial half of D before pairing ships). F gates the export/compaction release. H gates revenue, full stop.

**[added 2026-11-24, gate backlog]** The harness rule above says what the harness owns; the remainder of these gates is scheduled in `owlshelf-gate-backlog.md` (`RW-*` rows): every clause that needs real engines, real workers, real networks, real wall time, or load, with its environment, procedure, and pass criteria. A gate is not passed while an `RW-` row for it is open and unwaived — harness-green has never been evidence about those clauses, and until now nothing recorded which clauses they were.

## 14. Data paths &amp; dependency review

Retraced after the rewrite; the diagrams below are the CURRENT design (old diagrams showed tab-minted ops, broadcast catch-up replies, and rotation grace — all removed).

```mermaid
flowchart TB
  subgraph TAB["Tab — app logic"]
    UI["UI pages / components"]
    HK["hooks.ts — useLiveQuery, visible"]
    IMG["image capture"]
  end
  subgraph WRK["SharedWorker — single writer + sync engine"]
    PT["worker.ts port hub"]
    CMD["cmd.ts — commands"]
    MINT["mint: opId + authorSeq + HLC"]
    RED["reduceRowOp — total order, tombstones"]
    CUR["contiguous cursorIn"]
    OBX["durable outbox"]
    RS["RoomSocket — connectionId, AEAD"]
    CU["catchup.ts — targeted, chunked"]
    BL["blobs.ts — hash-verified"]
    RM["rooms.ts — signed roster, re-pair"]
  end
  DB[("owlshelf-db: rows + winner cols, ops, outbox, pending, quarantine, snapshots, files, meta")]
  RL[("Relay — blind, room-bound fan-out")]
  PR[("Peer device — same structure")]

  UI -->|"cmd: putItem"| PT
  PT --> CMD
  CMD --> MINT
  MINT -->|"one tx: row + op + clock + seq + outbox"| RED
  RED --> DB
  RED --> CUR
  DB --> HK
  HK --> UI
  IMG -->|"blob via port"| PT
  OBX -->|"resume: start, online, visible"| RS
  RS <-->|"AEAD envelopes, to: connId"| RL
  RL <--> PR
  RS --> RED
  CU --> DB
  BL --> DB
  RM --> DB
```

```mermaid
sequenceDiagram
  participant T as Tab A
  participant W as Worker A (single writer)
  participant R as Relay
  participant P as Peer B
  T->>W: cmd putItem (ack awaited)
  W->>W: mint op (opId, authorSeq++, HLC) — one tx: row + op + clock + outbox
  W->>R: AEAD envelope {roomId, keyGen, op}
  R->>P: forward (blind, room/generation-bound)
  P->>P: verify tag → reduceRowOp (total order) → cursor advances only on contiguous seq
  W-->>T: ack (durable — offline included)
  Note over W: all tabs hidden 20s → close sockets (outbox keeps state)
  T->>W: visibility → visible
  W->>R: reconnect + resume outbox + catchup-request {cursors}
  R->>P: forward, marked to: B-conn
  P-->>R: catchup-reply chunks {requestId, chunkNo, end digest} — targeted
  R-->>W: forward to A-conn only
  W->>W: verify count + digest → apply → cursorIn advances over contiguous prefix
```

Trigger map: app open / worker restart → resume outbox + catch-up all rooms; tab visible / window online / pageshow persisted → resyncAll; WS close or 1013 → backoff reconnect + outbox resume; rotate-key control op → keyGen++ → in-band notice served from the old room for 30 days (§6.7/audit-4 D4) → all members re-pair via QR/export (no grace, no broadcast); rehome control op → trust prompt → repoint room's relayUrl (old relay answers "moved" from operator config); QR scan → join via fragment (roomId + relayUrl + keyGen + roomKey + rosterAnchor) → room-scoped nonempty-join check → catch-up; export import → staged validation → atomic promote → cursor seeded from high-water marks; purchase → backup nudge + install interstitial (iOS).
---

# Part E — Interface appendix (audit-4/spec-gaps G1–G17, O1–O4)

**Why this appendix exists.** The spec-gaps companion's diagnosis: the plan is strong on invariants and thin on mechanisms — roughly 12 of audit-4's 23 findings were MISSING spec, not wrong design, and the missing document is not more prose but an interface layer: types, byte layouts, state machines, and constants. This is that layer, written BEFORE step 3, because every gate from B onward depends on it. Normativity: if a §6–§9 sentence and this appendix disagree, the MORE SPECIFIC one wins; both are the plan. Everything here is spec, not code — per the pass-5 owner decision, implementation is written FROM these definitions, and the harness (§13) executes it.

## 15.1 Canonical encoding (G1) — everything that hashes or signs

One encoding rule, then the exact byte string per consumer. Two correct implementations that sort differently or encode integers differently produce different digests for identical state — the consistency audit then reports divergence on a CONVERGED room and the repair ladder rebuilds forever. That is the default outcome of an underspecified digest, so:

**Encoding rules (normative):**

- UTF-8 throughout. Strings are length-prefixed: u32 big-endian byte count, then the bytes. Integers are fixed-width big-endian (u32/u64 as stated per field). Arrays: u32 element count, then elements. No whitespace anywhere. No key-order ambiguity: every structure below has a FIXED field order; where a map is digested, its entries are sorted by key bytes first.
- Canonical JSON (used inside export manifests and signed control payloads): UTF-8, keys sorted by code unit, no insignificant whitespace, integers only (no floats in any signed or digested structure).

**The six consumers:**

1. **Room hash (already pinned, restated):** `sha256(roomKey)` — 64 lowercase hex of the ASCII hex string; roomKey is the 32-byte key. The client computes it ONCE; the relay never hashes.
2. **AEAD associated data:** `AD = "owlshelf/v1" || 0x00 || roomId || 0x00 || keyGen_be32 || 0x00 || kind` (roomId length-prefixed; kind = the envelope's kind string, UTF-8).
3. **Consistency-audit digest (§6.6):** per room, for each visible-or-tombstoned row in table order (profiles, locations, items) then rowId byte order: `table || 0x00 || rowId || 0x00 || winnerHlcTs_be64 || winnerHlcCounter_be32 || winnerTypeRank_u8 || deletedAt_tag || deletedAt_be64?` where `deletedAt_tag` is 0x00 for a live row (be64 omitted) or 0x01 for a tombstone (be64 present). Appended: per-author adopted-op counts, sorted by deviceId: `deviceId || 0x00 || count_be64` (audit-4 R4-P2-5 — the digest sees the log's shape, not just its rows). `sha256` over the concatenation.
4. **End-marker digest (catch-up):** `sha256` over the served opIds in served order, each the canonical lowercase UUID string, length-prefixed.
5. **Control-op signature:** Ed25519 over `"owlshelf/ctrl/v1" || 0x00 || roomId || 0x00 || kind || 0x00 || epoch_be64 || keyGen_be32 || 0x00 || deviceId || 0x00 || canonical_json(payload)`. Roster payloads list members in deviceId order (fixed order, no reliance on JSON key sorting for arrays).
6. **Export manifest hashes:** per section, `sha256` over the section's records, each length-prefixed, in id order; the manifest is authenticated under the export's AEAD (§15.9).

**Test vectors are fixtures, not prose:** each consumer ships a known-input → expected-hex pair in `harness/vectors/`. Two implementations that disagree fail CI instead of rebuilding forever. This is the only way to prove agreement, and it is ~20 lines of fixture per consumer.

## 15.2 Snapshot record (G2)

The store is in §6.1; the record shape: `{ roomId (PK), createdAt, cutoffs: {deviceId → authorSeq}, rows: [serialized materialized rows at the cutoff state], tombstones: [winner metadata per tombstoned row], rosterChain: [signed roster epochs 1..N], highWater: {deviceId → seq at cutoff}, mediaRefs: [hashes], digest }`. One serialized blob row, not a row set: "receive snapshot + tail" is a bulk chunked transfer of ONE sealed blob (the same ~512 KB chunk bound as ops), the receiver verifies `digest` before materializing. Exactly one current snapshot per room — `put` replaces; compaction never leaves two. The per-author `cutoffs` define the tail boundary: a peer whose cursor for an author is below that author's cutoff gets snapshot + tail, never a silent gap.

## 15.3 Per-table payload validation (G3)

The reducer writes payload fields FLAT onto rows that also carry reducer-owned columns — without an allowlist, an inbound `payload: {winner: [...], deletedAt: 0}` overwrites them and the total order for that row is attacker-chosen. The tables below mirror the REAL interfaces of `frontend/owlshelf/src/types/item.ts` exactly, field for field (verified against `dev/test-ui` @ `650e133` on 2026-11-20 by fetching `types/item.ts`, `lib/useDB.ts`, `data/mockItems.ts`, `data/database.ts`, `AddItemDialog.tsx`, `AddLocationDialog.tsx`, `LocationSelectPage.tsx`):

| Table | Field | Type | Required | Constraint / default |
|---|---|---|---|---|
| items | `name` | string | yes | 1–200 chars, non-empty; empty/absent on an inbound put = malformed (quarantine, reason bad-type). Local mints normalize empty to "Untitled" (the app's own default) |
| items | `subtitle` | string | yes | 0–200 chars; absent on an inbound put → "" (the stored row always carries it; useDB defaults it) |
| items | `description` | string | yes | 0–2,000 chars; absent → "" |
| items | `category` | string | yes | 0–100 chars; absent → "Uncategorized" (the app's default) |
| items | `itemType` | string | yes | free-form, 0–64 chars; absent → "other". The presets (book, collection, electronics, clothing, food, other) are UI SUGGESTIONS only — `ItemType = string` in the real type; the closed union `"book" \| "electronics" \| "etc"` exists only inside the never-shipped `inventoryDB` (`src/data/database.ts`, W1-verified: it defines a second, DIFFERENT `Item` interface with `imageUrl` required) |
| items | `stock` | integer | yes | 0–1,000,000; absent → 1 (dialog clamps at 0) |
| items | `condition` | integer | yes | 1–5 (the real `Condition` union); absent → 3 |
| items | `tags` | string[] | yes | ≤32 entries, each 0–64 chars; absent → [] |
| items | `locationId` | string | yes | references a location in the same room; a lost cascade race → orphan handling (§15.16), never silent |
| items | `imageUrl` | string | no | scheme ∈ {`idb:`, `data:`, `https:`} (the dialog already writes `data:` URLs from FileReader, 4 MB input cap) |
| items | `profileId` | string | minted | worker-written at mint (from the target room, audit-2 N13); NEVER accepted from a payload (W3/R4-P2-7) |
| profiles | `name` | string | yes | 1–100 chars |
| profiles | `type` | enum | yes | `"personal" \| "business"` — the ONE genuine closed union in shipped code (`AccountType`) |
| profiles | `avatarEmoji` | string | yes | 0–16 chars (single emoji; present in both mock profiles) |
| locations | `name` | string | yes | 1–100 chars (the dialog requires non-empty, trims) |
| locations | `icon` | string | yes | 0–16 chars, an emoji (preset picker + custom input, `maxLength 4`) |
| locations | `description` | string | yes | 0–500 chars; absent → "" (labeled optional in the UI, but the row always carries it) |
| locations | `profileId` | string | minted | as items; the worker fills it from the target room |

`Location.itemCount` is deliberately ABSENT from this table: it is the denormalized counter being removed (§6.5 delta 4, where it is used: the type, 6 `mockLocations` literals, `useDB.addItem/deleteItem`'s `loc.itemCount++/--`, `LocationSelectPage`'s "{count} items" card, and the `Omit<Location, "id" \| "itemCount">` partials) — counts are derived (audit 4.2.6).

Three rules: (1) **unknown fields are DROPPED, not rejected** — rejecting freezes the author's cursor (R4-P0-1); dropping keeps the op adoptable while the schema evolves; (2) `winner`, `deletedAt`, `id`, and `profileId` are never payload-writable (stripped before the flat write); (3) client-side max payload 64 KB — the relay's 512 KB is a transport bound, not a data bound. The absent-field defaults above are version tolerance, not looseness: every stored row is COMPLETE because the app's own mint path guarantees the defaults (`useDB.addItem` writes every field), so a full payload is the normal case, and the receiver-side normalization only exists so a peer running an older schema with one fewer field converges instead of quarantining. The one thing never normalized: an empty `name` on an inbound put, because silence-normalization would sync garbage rows everywhere.

## 15.4 Wire shapes (G4)

- **Envelope:** one JSON text frame. `body` = base64(nonce || ciphertext) — one string, nonce 12 random bytes (96-bit, `crypto.getRandomValues`), ciphertext+tag AES-256-GCM under the room key, AD per §15.1.
- **Hello (first client frame, plaintext routing shape):** `{v: 1, type: "hello", connId: uuid, roomId: ≤64 chars of [A-Za-z0-9_-], keyGen: integer 1..2^31, hash: 64-hex}`.
- **Presence frame:** `{type: "presence", members: [connId, ...]}` — the ONE non-Envelope wire message (§6.6).
- **Heartbeat is an APP-LEVEL frame:** `{type: "ping"}` / `{type: "pong"}` on the 30s cadence — required because the consistency audit PIGGYBACKS on it (§6.6); a protocol-level WS ping carries no payload, so the audit would have no ride.
- **catchup-request (sealed body):** `{requestId: uuid, cursors: {deviceId → seq}}` — `requestId` is REQUIRED: two concurrent catch-ups after a reconnect must be tellable apart.
- **catchup-reply (sealed body):** `{requestId, chunkNo (0-based), ops: [...], end?: {count, digest, responderCursors}}`. Chunks of one reply are strictly ordered by `chunkNo` and never interleave with another reply to the same requester (one active catch-up per requester).
- **blob-request / file-chunk:** `{requestId, hash}` → `{seq, bytes, totalBytes, totalChunks}`; the NEGATIVE answer is `{seq: -1}` ("not held") — the requester moves to the next member or times out (30s); there is no negative blob mystery, only a bounded wait.
- **audit / audit-bisect (sealed bodies):** `{highWater, counts, digest}` / `{tables: [...], perTableDigests}` — both kinds in the closed envelope union (§6.6; the N7 lesson one rung down).
- **Close codes:** 1000 normal; 1001 going-away (tab hidden — silent reconnect); 1013 try-later (global cap — backoff and retry); 4401 origin refused (do not auto-retry); 4402 handshake timeout; 4403 room cap; **4404 generation mismatch — STOP: the room was rotated; surface the re-pair state (§6.7/D4), never a blind retry.**
- **moved:** `{type: "moved", to: relayUrl}` — served only from operator-set config (P0-8).

## 15.5 Command idempotency + port RPC (G5)

Every command carries `cmdId` (UUID, minted by the tab). The mint transaction records `meta["cmd:"+cmdId] = opId` in the same commit — or, for the one multi-op command (a cross-room move, §6.4), `{ opIds: [destinationOpId, sourceOpId], rowId }`, so the retry returns both ops and the same destination row; a retry with a known cmdId returns the ORIGINAL ack (§6.3). Leader-death mid-command: the follower re-elects and retries with the SAME cmdId; the new leader returns the recorded opId or mints exactly once. `portRpc` timeout is 10s; the rejection is `{code: "timeout"}` and is NOT proof of failure — the caller re-queries (§6.5). `cmd:` records are pruned after 24h.

## 15.6 Migration state machine (G6)

States: `idle → scanning → staging → promoting → promoted | failed`. `meta.migrate` = `{ phase, startedAt, perTableCursors: {profiles, locations, items, media}, chunkSize: 500, stagedCounts, lastCheckpointAt, error? }`.

- **scanning:** enumerate v1 rows per table, checkpoint `perTableCursors` every chunk; resume re-reads from the cursor.
- **staging:** remap + stage into `migrateStaging`; idmap rows are `idmap:<oldId>` → newId — ONE meta row per mapping (a single 2,000-entry object rewritten per chunk is a large-record hot spot; the prefix scan of the PK is an index walk).
- **promoting:** the §6.1 step-7 transaction (idmap-scoped delete, staged puts, baseline ops, mark, clear). Re-running promote from `staging` is idempotent; promote from `promoted` is a no-op.
- **failed:** quota or corruption; originals recoverable until `promoted`; UI offers retry/export.
- **The app IS writable during migration** (§6.1/D6): reads see v1 rows; writes go through the v2 command path; the idmap-scoped promote preserves them. The UI shows a migration banner with per-table progress; closing the tab mid-chunk is safe (checkpointed resume).

## 15.7 Compaction trigger (G7)

Per room, checked on app open and after each catch-up completion: compact when `ops` count > `TAIL_OPS` (default 20,000) OR `estimate().usage / estimate().quota > 0.6` — whichever first. The tail rule is stated in OPS (`TAIL_OPS` retained); the "~90 days of the most active author" figure is the DERIVATION used to size `TAIL_OPS`, not the mechanism. Compaction is idempotent and crash-safe: the snapshot is a pure function of the covered prefix (§15.2), so a crash mid-compaction just re-runs it.

## 15.8 meta key namespace (G8)

| Key | Value |
|---|---|
| `deviceId` | uuid, transactional check-then-put, minted fresh on first v2 open (W2) |
| `deviceKeys` | `{ pub, priv }` — per-device Ed25519 signing keypair |
| `idmap:<oldId>` | newId — migration only; pruned after `promoted` + a verified catch-up |
| `migrate` | the §15.6 record |
| `room:<roomId>` | `{ relayUrl, keyGen, roomKey, roster anchor + current epoch, cursorIn, nextAuthorSeq, clock: {ts, counter}, forked?, reachable: {deviceId → lastSeen}, migration }` |
| `notice:<flag>` | `{ firstSeenAt, lastShownAt, shownCount }` (§15.15) |
| `cmd:<cmdId>` | opId, or `{ opIds, rowId }` for a cross-room move (§6.4); pruned after 24h |

**The clock is PER-ROOM** (inside `room:<roomId>`), decided: a global `clock` row would serialize every room's mints on one meta record, and the mint transaction loads the room anyway (§6.2–6.3). This amends the older `meta "clock"` shorthand wherever it appeared.

## 15.9 Export file format (G9)

One ZIP (extension `.owlshelf.zip`): `manifest.json`, `rooms/<roomId>/rows.json`, `rooms/<roomId>/ops.jsonl` (one op per line), `rooms/<roomId>/files/<hash>.bin`, `meta.json`. Blobs stay BINARY (base64-in-JSON is +33% for nothing). Crypto header: `{v: 1, kdf: "PBKDF2-SHA256", iterations: 600000, cipher: "AES-256-GCM"}`, 16-byte salt, per-file 12-byte nonce; the manifest carries per-section digests (§15.1) and `logMode` (§8.3) and is AEAD-authenticated. Sizes above ~200 MB get a warning (the QR-less transfer path is not a backup tier); the quick-transfer unencrypted exception stays explicit and warned (§8.3).

## 15.10 QR payload + size budget (G10)

Fragment: `owlshelf://join?v=1&r=<roomId>&u=<b64url relayUrl>&g=<keyGen>&k=<b64url 32B roomKey>&o=<b64url owner Ed25519 pubkey>&s=<b64url signed epoch-1 roster>`. Budget: ~350–450 bytes ≈ QR version 12–16 at ECC M — scannable but dense on a phone screen. Fallback if field testing shows scan failures: a short code (`owlshelf://short?c=<8-char>`) plus OWNER-mediated relay exchange (requester posts an ephemeral key; the owner wraps the join fragment to it; the relay routes ciphertext it cannot read — statelessness intact, but an online owner is required). The export file (§8.3) remains the offline fallback. Decision point: measure scan reliability at step 6 (Gate D) before building the short-code path.

## 15.11 GC trigger + grace (G11)

Per room: GC may run only after a catch-up end digest verifies AND the SETTLE window passes (§6.6), at most once per 24h. Grace: any blob referenced by an in-progress export or transfer is protected by the active-transfer/export registry (held hashes, released on completion or failure) — a blob mid-export is never collectable.

## 15.12 Rebuild chunking + UI (G12)

The repair-ladder rebuild (§6.6) re-reduces in chunks of 5,000 ops per transaction into fresh materialized rows, swapping the new rows in the LAST transaction (old rows survive a mid-rebuild quota failure). UI: sync status "repairing room…" with chunk progress. Any device may rebuild unilaterally — it is idempotent and a pure function of the log; the audit digest confirms convergence after.

## 15.13 Error taxonomy (G13)

`cmd-error` = `{ code, message }`, code ∈ {`quota`, `constraint`, `validation`, `offline`, `timeout`, `internal`}. One user-facing copy string per code, in one i18n map — dialogs render the map's copy, never per-dialog inventions; `message` is the dev-facing detail. Dialogs stay open with input preserved on every code (§6.5).

## 15.14 Sync status states (G14)

The badge enum: `offline` (no socket, retrying with backoff) · `connecting` · `syncing` (catch-up in flight; progress = verified chunks / total) · `synced` (end marker verified + SETTLE passed) · `attention`. `attention` covers: the room-level `forked` flag, unacknowledged quarantine rows, open conflicts, the sole-copy warning (roster size 1), and "waiting for a peer" (§6.7/R4-P2-11). States are exhaustive and exclusive — the UI is built from this enum, not from prose.

## 15.15 Notice flag definitions (G15)

Flags (in `meta`, acknowledging §7.4: they do not survive an ITP wipe, by design): `storage-risk` (§7.4 Notice 1), `fresh-device` (Notice 2), `paid-risk` (Notice 3). Record: `{firstSeenAt, lastShownAt, shownCount}`. "2nd session" = `shownCount ≥ 1` at a new app open. The 30-day re-nudge = `lastShownAt + 30d < now`. An ABSENT flag is first run: Notice 2 renders immediately (zero profiles); Notice 1 defers to its trigger (never on first visit); Notice 3 fires on purchase landing.

## 15.16 Orphan quarantine presentation (G16)

Items whose location row is a tombstone (the lost cascade race, §12.12) render under a visible "Unfiled items" section of the location view, with a plain-language explanation and a move action — never hidden, never auto-deleted. The sync badge counts them under `attention`. A location-delete op that arrives while orphans exist does not cascade them again (the tombstone already won; the orphans are the residue the dialog promised to disclose).

## 15.17 Leave purge set (G17)

Exact set (§6.7): the profile row; the room's rows in all three row tables; its ops, pending, quarantine, snapshots, and files rows; its `room:<roomId>` meta record and the room's notice flags. SURVIVES the purge: the signed leave control op + its outbox entry (outbox is not room-scoped storage for this purpose) and any `cmd:` records. Ordering: mint the leave op + outbox entry in one transaction, then purge in the next — never the reverse.

## 15.18 Relay config + ops (O1–O4)

- **Config sources (O1):** env vars plus one read-only mounted `relay.toml`: `ALLOWED_ORIGINS`, `LICENSE_VERIFY_PUBKEY` (Ed25519), `FRAME_CAP`, `ROOM_CAP`, `CONNS_PER_IP`, `GLOBAL_CAP`, byte budgets, `REVOKED_TOKENS_FILE`. The revoked-token list is a config FILE reloaded on SIGHUP — a bounded, operator-owned exception to statelessness, stated as such (everything else stays memory-only).
- **Metrics (O2):** Prometheus text format on `127.0.0.1` only — connections, rooms, bytes in/out, drops by reason, queue depths, heartbeat misses; scraped by the host's node exporter, never publicly exposed.
- **Deployment units (O3):** one `compose.yaml`: relay (MemoryMax 512M, CPUQuota 150%, uvicorn `--workers 1` on 127.0.0.1) + cloudflared (MemoryMax 128M, same pod, outbound-only). The compose file IS the unit list; there is no prose topology to drift from.
- **Logs (O4):** JSON lines `{ts, level, event, connId?, roomHash?, bytes?, error}`; size-rotation 100 MB × 5 files; 14-day retention; NEVER payloads or keys (§10). The `roomHash` field is the room's public hash (already public on the wire), never the key.