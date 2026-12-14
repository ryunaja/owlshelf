# owlshelf — ownership succession (plan only, DECIDED design)

**Status:** 2026-11-24. DESIGN ONLY — nothing here is implemented; no file under `src/`, `backend/` or
`tests/` was changed. **Exception:** §4.7's local `orphaned` room state *is* implemented
(`RoomInfo.orphaned` + `Room.createdBy` + dialog copy); succession itself remains design only.
**Decisions taken (2026-11-24):**

| # | Question | Decision |
| --- | --- | --- |
| D-a | Mechanism | **S2 + S1** — designated successor devices **and** a portable recovery phrase |
| D-b | Cardinality / threshold | **Several successors, any ONE may succeed** (threshold defaults to 1) |
| D-c | Returning old owner | **Plain member** — keeps read/write, loses every owner-only action, cannot succeed again |
| D-d | Owner named no successor | **Availability first (§4.8):** the signed roster's members ordered by `addedAt` are the succession line — queue fallback accepted, with disclosure at admit, revocation naming the new heir, and a time-locked announced claim |

**Scope:** the failure "the owner's device is gone" against `owlshelf-sync-plan.md` §6.7 / §6.4 / §8.2 and
the shipped code in `frontend/owlshelf/src/lib/`. Companion to `owlshelf-code-vs-plan.md` §5.6.
**Evidence standard:** every claim about today's behaviour was read in the source and is cited
`file:line`. Nothing is executed, because there is no code to execute — §10.

---

## 0. The problem, stated precisely

A shared room's owner key is **one device key, pinned at create and never changed**:

| Where | Line | What it says |
| --- | --- | --- |
| `stores.ts` | 236-241 | `ownerPub` is "pinned from the QR (or minted locally at create)"; `rosterAnchor` is "never rewritten" |
| `control.ts` | 217-239 | control authority = `op.signer === anchorOwner.deviceId` **and** `verify(room.ownerPub, …)` |
| `roster.ts` | 100-127 | `verifyEpoch` refuses `owner-changed` unless the epoch names the **anchor's** owner |
| `rooms.ts` | 432, 493 | `admitDevice`, `revokeDevice` both require `room.ownerPub === keys.pub` (**since 2026-11-30:** `admitDevice` also accepts a manager, and `revokeDevice` requires the anchor owner's id *and* its key) |
| `rooms.ts` | 494 | `revokeDevice`: `cannot-remove-the-owner` |
| `roster.ts` | 180-200 | `adoptEpoch` refuses `owner-changed` for any epoch whose owner deviceId ≠ the anchor's |

**What still works when the owner device is destroyed:** members keep reading and writing. They hold
`roomKey`, the reducer is peer-to-peer, catch-up is peer-to-peer. Nothing breaks for them immediately.

**What dies, permanently:**

1. **No device can ever be admitted** — a member who reinstalls or replaces a phone has no path back in.
2. **A compromised member can never be removed** — revocation and rotation are owner-only.
3. **The relay can never be rehomed** — `rehome` is a control op, hence owner-only; when the host is
   decommissioned the room does become unreachable.
4. **No rotation** — a key that a departed member or a repair shop saw can never be retired.

**The mirror defect, which this design must also answer:** a *stolen* owner device is a working owner.
The thief can admit, revoke, rotate, rehome; members cannot remove them (`cannot-remove-the-owner`) and
their own copies still agree the thief is legitimate.

**Root cause, one sentence:** the plan has a mechanism for changing **membership** (owner-signed roster
epochs) and none for changing the **trust root**, because every verifier derives authority from the
immutable epoch-1 anchor.

**What a compromised device already has, stated so nobody over-weights the owner role** (owner,
2026-11-24): *"if attacker has access of the user device they already have full read/write access to
user data and only thing owner is above other is their role in member management only."* That is
exactly right, and it bounds every argument in this document:

| An attacker with the device has | An attacker with the OWNER KEY additionally has |
| --- | --- |
| `roomKey` → read and write every row, decrypt every envelope, send any content op | admit devices (add an accomplice) |
| every blob, every snapshot, the full local op log | revoke devices, **rotate the key** — everyone else is forced to re-pair, which is a lockout |
| the device's own signing key → act as *that* member | **rehome** — point every member at a relay the attacker controls, harvesting ciphertext for later |

So "owner" is a **management** capability, not a confidentiality one: the data is already lost on device
compromise, and no part of this design pretends otherwise. Two consequences follow, and both are load-
bearing:

1. **Excluding device identity from a backup is about control and identity, not secrecy.** Shipping
   `deviceKeys` in an archive does not leak a byte an attacker could not read anyway — it erases the
   distinction between "a restored copy" and "the original device came back": two holders of one key,
   two devices claiming one roster slot, and no way to tell which one signed. That is a split-brain and
   support problem (§4.4), and it is why the field stays out.
2. **The queue fallback's cost is bounded by the same table.** A patient member who inherits gains
   management, not data — every other member holds a full copy, so nothing is lost that was not already
   lost to the compromise. Availability-first (§4.8) is therefore not trading away confidentiality that
   the threat model still had.

---

## 1. What the design permits, and what was chosen

A new root is legitimate only if it is reachable from the epoch-1 anchor. There are exactly three ways:

- **(a) Pre-commitment** — epoch 1 names who may succeed the owner. ← **chosen**
- **(b) Delegation by the roster** — the anchor states a rule ("k members after W days"). Rejected: needs
  a trusted wall clock the design does not have, and `k` members could eject a living-but-quiet owner.
- **(c) Nothing** — a new room (start over). Stays as the documented interim only.

D-a chooses (a) twice over: **successor devices** (devices the owner already trusts with the room, no
secret to write down) and **a recovery phrase** (a key that is portable, for the all-devices-lost case).

**Consequence of D-b, stated before anything else.** With `threshold = 1`, **any single designated
device, or the recovery phrase, can take the room.** That is deliberate (it is the fastest rescue and it
needs no coordination), and it has two unavoidable costs:

- A stolen successor device, or a leaked phrase, is a full, silent-on-the-wire takeover. The takers are
  the devices the owner chose, so this is "the room is as safe as its most exposed trusted device" — but
  it must be said in the UI, not only here.
- A succession is *visible* (members render "this room changed owner") but not *reversible*: only the new
  root can rotate or transfer. Recovery from a hostile succession means the survivors start a new room
  from their local copies (S5). This is the accepted residual risk of threshold 1.

The format must therefore keep a `threshold` field from day one (value `1`), so raising it to `k` later
is a policy link, not a migration.

---

## 2. Requirements every option must meet (unchanged by the decision)

- **R1 — transfer forces rotation.** A succeeding root keys the room forward (`keyGen + 1`, fresh
  `roomKey` handed out by QR/export). Otherwise the lost-or-stolen device still holds the key it was
  evicted for.
- **R2 — one authority at a time, monotonic.** `ownerPub` becomes the head of a **root chain**; a link
  with `seq <= current` is refused as `stale`, exactly as epochs are today (`roster.ts:155`).
- **R3 — durable, not broadcast.** Control ops are minted/verified/applied and **broadcast**, but are not
  entries in the `ops` log (`control.ts:22-28`; `owlshelf-code-vs-plan.md` §5.6). A member offline during
  a transfer never learns of it — which is the entire succession scenario. **R3 is a prerequisite.**
- **R4 — a stranger must verify the CURRENT root.** Today's fragment carries the epoch-1 anchor only
  (`pairing.ts:51-58`). It must carry the anchor **plus the chain head**, and the fragment `v` must bump.
- **R5 — the returning old owner is a plain member** (D-c) and cannot succeed again.
- **R6 — split brain decided by the rule, not by arrival.** Deterministic tiebreak, see §4.4.
- **R7 — the relay stays blind.** Nothing in `backend/` learns who the owner is or that a transfer
  happened.
- **R8 — a successor is removable and the phrase is replaceable**, both by the current root, without a
  transfer.

---

## 3. The chosen mechanism

### 3.1 The root chain (the one new structure)

`Room.ownerPub` stops being an immutable field and becomes the **derived head** of a chain of links. The
epoch-1 anchor is link 1 and remains immutable — the pin is not rewritten, it is *extended*.

```ts
type RootLinkKind = "anchor" | "root-policy" | "succeed-root";

interface RootLink {
  kind: RootLinkKind;
  seq: number;                       // 1-based, strictly +1 per link
  rootPub: string;                   // 32-byte base64url — the authority this link installs
  rootDeviceId: string;              // the device that holds rootPub (self-attested, §4.3)
  successors: string[];              // 32-byte pubkeys, ordered, threshold applies (§3.2)
  recoveryPub: string | null;        // S1's key; null once withdrawn
  threshold: number;                 // 1 today (D-b); the field exists so k is a policy change
  sig: string;                       // authorizing signature (§3.3)
}
```

- `anchor` — seq 1, signed by the owner's device key. Already exists as `Room.rosterAnchor`'s owner;
  v2 anchors additionally carry `successors` / `recoveryPub` / `threshold`.
- `root-policy` — same root, **new successor set / recovery key / threshold**. Signed by the current
  root. This is R8 and the whole "withdraw a successor" story, and it means a policy change never
  rotates the key.
- `succeed-root` — a **new** root. Signed by an authorized successor (or the recovery key) **and** by the
  new root (§3.3), which proves possession so nobody can appoint a key that never shows up.

`Room` gains `rootChain: RootLink[]` and derives `ownerPub` / `ownerDeviceId` / `successors` /
`recoveryPub` from the head, exactly as `roster` is derived from the epoch chain today
(`roster.ts:190-200`). `rosterChain` is unchanged and lives *beside* it: the root chain answers "who may
sign", the roster chain answers "who is in the room". A successor must also be a current roster member
(§4.2), so the two chains are read together in exactly one place (verification).

### 3.2 Where the successors come from — a constraint worth stating

**A successor must already be a member of the room.** It needs the room key to mint the link and a
channel to announce it, so an outsider with a public key can designate nothing. This is a feature: the
successor set is always a subset of the roster the owner signed.

It also defines what the **recovery phrase** can do. The phrase is *authority without room data*: using
it on a device that has never joined the room gets that device nothing, because there is no key, no ops
and no peer to talk to. The phrase is used **on a device that still holds the room** — a surviving
member's device, or a second device of the owner's — to install ownership onto the device the user wants
to keep. Then the new owner re-keys and re-pairs everyone else, including the owner's fresh device, by QR.

So the honest product sentence is: *the phrase does not carry your shelf; it rescues ownership of a
shelf that still exists somewhere.* Devices with no copy at all are recovered by **export/import**
(`owlshelf-sync-plan.md` §8.3), which is a separate, already-planned path. The UI must say this, or users
will expect the phrase to resurrect a dead shelf from nothing.

### 3.3 Who may sign what

| Link | May be signed by | Also requires |
| --- | --- | --- |
| `anchor` | the creating device's key | — |
| `root-policy` | **only the current root** (`head.rootPub`) | the new policy; `rootPub`/`rootDeviceId` must be unchanged |
| `succeed-root` | **any `head.successors[i]`, or `head.recoveryPub`** (D-b: threshold 1) | `rootPub` ≠ any earlier link's root, and the successor must still be a current roster member |

Signature domain separation, following the existing canonical-encoding rule
(`canonical.ts` `controlSignatureInput`): a new kind `"root-link"` whose body is
`{kind, seq, rootPub, rootDeviceId, successors, recoveryPub, threshold}` — both `sig` fields excluded.
**The signer is identified by PUBLIC KEY, not deviceId**, because the recovery key has no device. That is
the one deliberate difference from roster/control ops, which identify a device and verify against
`room.ownerPub`; here the verifier looks the key up in `head.successors ∪ {head.recoveryPub}` and verifies
directly. `succeed-root` carries a second signature, `sigSelf`, over the same body verified against the
new `rootPub`.

---

## 4. Rules the implementation must obey

### 4.1 Adoption is verify-outside, apply-inside

Same split as today (`roster.ts:150-200`, `control.ts:242-280`): `verifyRootLink` calls `crypto.subtle`
and MUST run outside any Dexie transaction ("Transaction committed too early" — found by execution,
twice); `adoptRootLink` is pure and synchronous and re-checks seq monotonicity plus the structural rules.

### 4.2 Revocation must strip successors — otherwise the fix re-opens revocation

`revokeDevice` today rotates the key (§6.7 step 1-2). It must **also** append a `root-policy` link removing
the revoked device from `successors` (if it was there). Belt and braces, verification checks **both**
`by ∈ head.successors` **and** `by` is a current roster member — so a revoked successor cannot succeed
even if a stale policy still lists it. Without this, "designate a successor" is a hole through revocation.

### 4.3 `rootDeviceId` is self-attested, and that is acceptable

Nothing binds a deviceId to a key cryptographically anywhere in the system (the device id is a minted
UUID; the key is the identity). A link therefore names the new root's deviceId and the deviceId is only
used to compare against `op.signer`. A forger gains nothing: they cannot produce `sigSelf` without the
private key, and the deviceId only selects which key is expected elsewhere.

### 4.4 Split brain: two successors succeed at once

Both links have the same `seq` over the same parent. Deterministic rule so every peer converges on the
same one without talking to anyone:

1. A link whose `seq` is already taken by a different `rootPub` is **not adopted** and the room is marked
   `rootForked` (`stores.ts` already has the precedent: `forked` for ops, §6.4/R4-P0-3).
2. Between two candidates at the same `seq`, the **lexicographically lowest `rootPub`** wins.
3. The loser's device renders "another device took over this room" and must re-pair from the winner.

The rule is arbitrary by design — what matters is that it is *total and local*, so the room cannot stay
split.

### 4.5 A succession requires re-pairing, and that is not a bug

A `succeed-root` link does **not** carry a key. The new owner must, as its first act, mint the next
`roomKey` and hand it out (§6.7 step 4). Until then every member still reads the old generation — which is
exactly why R1 is mandatory. Members that adopt the link render a blocking state before they can keep
minting, reusing the existing "the room moved on" machinery (`stores.ts:248-252` `rotationPending`,
`sync.ts:972` handling for `rotate-key`): the plan is to generalise that flag to
`rePairRequired: {reason: "rotated" | "succeeded", seq?}` rather than add a second, similar field, because
two flags that both mean "stop minting" is how one of them gets forgotten.

### 4.6 The old owner needs no special case

Every owner-only gate compares `room.ownerPub` to the local key (`rooms.ts:432,493`;
`control.ts:221,239`; `roster.ts:106`). Once the head moves, the old owner's device fails all of them by
construction — D-c (plain member) falls out of the design with zero code. It keeps read/write because it
still holds the room key until the rotation completes, which is the honest consequence of R1 being a
*second* step.

### 4.7 A lost identity is not a dead device — the case this design must not miss

Reported from a real browser session: *"user clears out user data and then creates a new profile
WITHOUT refreshing the page, so after refreshing it produces this behaviour — and only with that one
profile"*. The cause is fixed (code-vs-plan §5.6 Follow-up 4: the id and keypair were cached for the
life of the page, so the room was stamped with an identity the reload no longer had). The **state**
it leaves behind is a succession case, and a nastier one than the dead phone §0 describes:

| | Owner device destroyed (§0) | Owner identity lost, device alive (this case) |
| --- | --- | --- |
| Local data | gone with the device | **all of it is still here** |
| `roomKey` | members still hold it | still held, still valid |
| `ownerPub` (`K.pub`) | pinned, nothing can sign | pinned, and `K.priv` no longer exists anywhere |
| Roster | names the owner | names the owner — who is now a **ghost**: an id that will never connect |
| This device | n/a | is **not on the roster at all** (its new id was never admitted) |
| User experience | "the owner is gone" | "this shelf belongs to someone else" — about their own shelf |

**What still works, verified in code:** content keeps converging. `admitRemoteOp` applies ops without a
roster check (`sync.ts:1104`), because §6.7's access primitive is the room key, not the roster — so the
ghost device reads and writes with peers normally. **What is dead, permanently:**

1. `admitDevice` / `revokeDevice` / `mintRotateKey` / `rehome` all compare `room.ownerPub === keys.pub`
   (`rooms.ts:432,493`) → nothing can be admitted, removed, rotated or rehomed. `admitPeer`'s silent
   self-heal (`sync.ts:~1351`) fails the same way, so a peer who *also* re-installs never gets back on.
2. **The ghost cannot be removed, and must not be.** Read precisely: `revokeDevice` stops at
   `room.ownerPub !== keys.pub → not-the-owner` (`rooms.ts:494`) *before* it ever looks at the target,
   because the key that would sign the new epoch and the rotation is gone.
   `cannot-remove-the-owner` (`rooms.ts:495`) is a **different** guard — it fires when a live owner
   names *itself* — so it is not what protects the ghost; the missing key is. The roster is therefore
   pinned to an id nobody holds, for ever. Consequence for the UI: never offer "remove" for it, and
   never describe re-pairing as the fix — re-pairing as the new id would admit a *member* to a room
   whose owner is still dead, i.e. one more permanent ghost.
3. The only honest local escape is `leaveRoom`, which **does** work here: the device is not a member,
   so the owner guard (`rooms.ts:565`) does not fire, and the purge plus the signed leave statement
   proceed. That is "delete this unusable shelf from this device", not a repair.

**What this means for the design, in this order:**

1. **Succession must be arranged while the key is alive, and the ghost case proves it is not
   optional.** §3.2's constraint was already "successors come from an owner who can still sign"; this
   case is the common way that window closes — a wipe, a cleared browser, a reinstall — not a dramatic
   one. It argues for moving the successor/recovery **setup into the create flow** (§5.1's phrase is
   currently a step-7 item, and §5.2 already warns that step 7 can quietly invalidate this design).
2. **"Remove the ghost owner" is a succession operation, not a revocation.** The first act of a
   succeeding root is to drop the dead `rootDeviceId` from the roster and rotate; it cannot be done
   before, by anyone, by any number of peers agreeing.
3. **A room without a successor and without a phrase is unrecoverable, and the UI must say so once,
   at create, rather than after the wipe.** Step 7's *export* is not a substitute: it carries the room
   key, not the owner private key, so a re-import restores the data as a room nobody can manage.
4. **Detection is local and cheap; removal is not.** Three facts are readable without a peer:
   `room.roster` has no member matching this device's id; `ownerPub` matches no keypair on this device;
   the roster's owner has no `lastSeen` entry. Together they name the orphan state, which is what the
   share dialog and the profile card should render instead of "shared with you by its owner". They must
   **not** trigger automatic pruning: a device that has never been contacted is also just a device that
   has never been online since, and `lastSeen` (`room.lastSeen`, `touchPeer`) is a hint, never a verdict.

**A second feature needed the same field (2026-11-24).** The owner chose
"owner + named recovery devices" as the authority for an in-room *restore*
(code-vs-plan §5.7), and that rule was unverifiable for the same reason this design's
was: `RosterMember` was `{deviceId, role, addedAt}` with **no signing key**, and every
control op was checked against `room.ownerPub` alone.

**Resolved 2026-11-30: roster v2 shipped.** A member now carries `pub` in the signed
epoch (`roster.ts`, `canonical.ts`), roles are `owner | manager | writer | reader`, and
`recovery` is a flag on a member. `mayAuthorizeReset(room, deviceId)` is the predicate
the restore will use; `authorizeEpochChange` is what keeps a manager from granting it.
What this section still owes is unchanged: succession's root chain and the queue claim
are now *buildable* on the pinned key, not built — see `owlshelf-code-vs-plan.md`
§5.10.1 for what shipped and what deliberately did not.

**What this design therefore owes:** an `orphaned` room state in `syncErrors.ts`/`syncHealth.ts` (local
facts only, no new protocol), the copy for it, and the two exits it may offer — `leaveRoom`, or "keep
this copy read-only and wait for the owner's recovery" — plus a §7 test that a room whose owner id has
no local key renders that state and offers **no** destructive control that claims to fix it.

**Implemented (2026-11-24), and where it deviates from the line above.** The state exists — as
`RoomInfo.orphaned`, computed in `host.ts` from three local facts, rendered by `ShareRoomDialog.tsx`
with `leaveRoom` as the only action — but it is **not** in `syncErrors.ts`/`syncHealth.ts`, because
those answer "how is syncing" from `(status, lastClose, peers, running, shared)` and the orphan flag is
a *room* fact that must survive a disconnected relay. It also needed one new persisted field that this
design did not anticipate:

| Piece | Change |
| --- | --- |
| `stores.ts` | `Room.createdBy?: string` — the device id that created the room **in this store**. Set by `createRoom` and by the migration's staging; **never** by `joinRoom` |
| `rooms.ts`, `migrate.ts` | record it at creation |
| `host.ts` | `orphaned = createdBy is set && createdBy !== deviceId && deviceId ∉ roster && no local keypair matches ownerPub`. The key row is read directly, not via `getDeviceKeys`, which MINTS — a 1.5 s poll must never write |
| `ShareRoomDialog.tsx` | its own subtitle and explanation; the "not on the roster yet — the owner has to confirm it" hint is suppressed (it would be a second lie); `Leave` stays, with the confirm copy saying it is the only way to remove the shelf; **no re-pair offer** |

**Why `createdBy` had to be persisted rather than inferred.** The middle condition alone — "this device
is not on the roster" — is *also* true of a device that has just joined and is waiting for the owner to
admit it (`joinRoom` deliberately does not roster itself, and `admitPeer` fills the gap). Inferring from
ids, roster size, or which prefix the roomId carries cannot separate the two, and getting it wrong
would tell a healthy new member that its shelf is broken. Recording the creator at write time is the
only non-heuristic answer. Rooms created before the field simply do not report the state — unknown, so
say nothing — which is also the honest default.

**Evidence:** `worker.test.mjs` "a room whose creating identity is gone reports `orphaned`, a joined one
does not" — orphaned true for `createdBy: DEVICE_B` with this device `DEVICE_A` off the roster; **false**
once a keypair matching `ownerPub` exists (the key decides, not the arithmetic); **false** for a joined
room that has no `createdBy`. `rooms.test.mjs`'s wipe test asserts `createRoom` records the creator.

### 4.8 Availability first: the queue IS the fallback (owner decision 2026-11-24)

**Why the earlier objection was overruled.** The argument against "first-added member
inherits" was that it turns patience into ownership. The owner's counter is decisive for
this product: *"we can't trust Dexie and local storage to not fuck up any access to user
data (see Safari policy on mobile devices) so best availability."* On iOS, an origin that
is not installed to the home screen can have its IndexedDB evicted after a period of
non-use; a room whose owner device is simply *gone* is not an edge case, it is Tuesday.
A design that is secure and never recovers is a design that loses shelves.

So: **when the owner named no successor, the succession line is the roster's current
members ordered by `addedAt`, excluding the owner.** `addedAt` lives inside the signed
anchor, so every peer derives the same line and no device can inflate its rank. The
recovery phrase (S1) stays available and is preferred when it exists — it needs no peers
at all — but nothing depends on the owner having planned ahead.

Three mitigations are part of the decision, not optional polish, because they cost
availability nothing:

1. **Disclosure at admit.** The share screen shows the succession line: "If this device
   disappears, <device> takes over." The owner sees the grant at the moment they create
   it, which converts a silent accident into a visible one — and a visible one is
   revocable.
2. **Revocation states its effect.** Removing a device moves everyone behind it up, so the
   confirm copy names the new heir. This is the hidden coupling, made explicit rather
   than removed.
3. **A claim is announced and time-locked.** A member may claim only after the room has
   been without a verifiable owner for the lock period (default 30 days), and the claim is
   broadcast to every known member so a live owner can refute it. The lock is the price of
   availability, and it is the *only* protection a patience attacker faces — state it in
   the UI rather than implying the queue is safe.

**What this deliberately accepts:** the patience attack (a member admitted early may
inherit), and the fact that offline cannot be told from destroyed, so a live-but-silent
owner can lose the room to the queue after the lock. Both are recoverable socially; neither
loses data, because every member holds a full copy. That is the trade: availability of the
*data* over strictness of the *authority*.

**The real availability backstop is not succession at all** — it is the backup (step 7a):
an archive restores with no relay, no peer and no owner. Succession preserves a room's
*sharability*; the export preserves the *data*. Both are needed, which is why 7a ships
first.

---

## 5. What changes, file by file (no code written)

| File | Change |
| --- | --- |
| `src/lib/canonical.ts:248` | `CONTROL_KINDS` gains nothing — root links are their own kind (`"root-link"`), because a control op is room-key-encrypted and a root link must be readable by a device that may not yet have the key |
| `src/lib/rootChain.ts` (**new**) | `mintAnchorLink`, `mintPolicyLink`, `mintSucceedLink`, `verifyRootLink`, `adoptRootLink`, `assertConsistent` — the whole of §3/§4, mirroring `roster.ts`'s shape |
| `src/lib/control.ts:217-239` | authority check resolves through `room.ownerPub` (already derived from the head) — the change is the *derivation*, not this code |
| `src/lib/roster.ts:100-200` | `ownerOf` / `verifyEpoch` / `applyEpoch` / `adoptEpoch` compare to the head's `rootDeviceId`, not the anchor's; `owner-changed` splits into `owner-changed` (a link names an unknown root) vs `stale-root` |
| `src/lib/stores.ts:236-256` | `Room` gains `rootChain`, `successors`, `recoveryPub`, `threshold`, `rootForked`; `ownerPub` documented as derived; `rotationPending` generalised to `rePairRequired` |
| `src/lib/pairing.ts:51-58` | `JoinFragment` v2: anchor + chain head (+ `successors`, `recoveryPub`, `threshold`); new parse refusals; v1 fragments still parse (a v1 room simply has no succession) |
| `src/lib/rooms.ts:432,485-500` | `admitDevice` / `revokeDevice` compare to the head; `revokeDevice` appends the policy link (§4.2) and may remove a **former** owner (`cannot-remove-the-owner` becomes "cannot remove the *current* root") |
| `src/lib/sync.ts`, `outbox.ts`, `catchup.ts` | **R3**: control ops become durable, log-carried entries (the same work item as D4/§5.6); root links ride the same path |
| `src/lib/gc.ts`, snapshot, `roomShare.ts` | the root chain is never collected, must survive compaction like `rosterChain` (§8.2), and must be part of export — a backup without the chain restores a room nobody may own |
| UI | successor picker at create; "manage successors" (owner only); recovery-phrase show-once + verify-back; "this room changed owner" blocking state; forced re-key task for a new owner |
| tests | see §7 |

### 5.1 The recovery phrase, concretely

128 bits of `crypto.getRandomValues`, rendered **two ways** on one screen: a QR (the good path — the user
scans it into the same device later, or photographs it) and 26 Crockford-base32 characters in six groups
(the fallback for typing on a machine that is not the one showing it). No new dependency: a base32 encoder
is ~20 lines and the repo already has `b64url` helpers. The screen requires **verify-back** (re-enter 8 of
the 26 characters at random positions) before it lets the user continue, because a phrase written down
wrong is indistinguishable from no phrase until the day it is needed.

Minting the phrase is a `root-policy` link (it adds `recoveryPub`). Replacing it is another policy link;
withdrawing it sets `recoveryPub: null`.

### 5.2 Step 7 is not built — and that is where this design can be quietly invalidated

Succession's dependency is on the **format** of a restored copy, not on step 7's transport. Three carriers
deliver the same trust-root block, and they must be designed **once**, together:

| Carrier | Today | Must carry |
| --- | --- | --- |
| pairing fragment (§6.7 QR) | anchor only (`pairing.ts:51-58`) | anchor + head (+ successors) |
| export / backup (§8.3, **container built 2026-11-24**) | dev-only `RoomExport` (`roomShare.ts:43-51`): no anchor, no owner, no chain. The real format (`exportFormat.ts`) declares `kind: "backup"` | **Nothing authoritative** — owner decision 2026-11-24: a backup re-roots on restore (fresh roomId, key and anchor signed by the restoring device), because the case it exists for is the owner being GONE. Provenance (`ownerPub`, `ownerDeviceId`) travels for display only; `deviceId`/`deviceKeys`/`roomKey` are refused at write AND read. This row is now the **snapshot/pairing** carriers' obligation, not the backup's |
| snapshot (§8.2, **not built**) | carries `rosterChain` by design | root chain too, pinned against GC |

Why this is blocking rather than tidy:

1. **A rootless restore is a ghost owner.** Today `RoomExport` carries no `ownerPub`, so an import produces a
   room with `unknown-anchor` (`stores.ts:233-235` documents exactly this state). Harmless. But the moment
   succession exists, an **old export of the owner's device** contains the *dead* root and nothing that says
   it is dead — restore it and the device believes the dead owner is current, mints into a dead generation,
   and shows a "no owner" room. It cannot actually seize anything (a retired `rootPub` can neither succeed
   nor mint a policy link, §3.3), so this is a support and data-stranding problem, not a breach — but it is
   the kind of problem that looks like a breach.
2. **The chain is what makes a stale root harmless.** A dead owner's key is inert *only because* verifiers
   hold a chain head that has moved past it. An export without the chain hands the verifier no head, so the
   same file that is inert in the room is authoritative on the restoring device.
3. **Unknown `v` must refuse the whole import.** Partial import of a trust root is worse than no import: a
   future backup restored into an older app would be read as "the owner is whoever the file says" with none
   of the rules that made that safe.

Rules this forces:

- **One shared `TrustRoot` block** (`anchor`, `head`, `successors`, `threshold`) used by the fragment, the
  export and the snapshot. Do not write it twice.
- **An import lands as a MEMBER, always.** It may not install owner authority from a file: the restoring
  device has a different device key, so it could never exercise it, and pretending otherwise is the ghost
  in (1). A restore that finds itself at a head it does not hold is marked `rootUnverified` and is told to
  get a code from the current owner. This holds for pre-succession backups **and** for the dev hand-off.
- **An export never carries device private keys.** Today's `RoomExport` does not (§5 table), and it must not
  start: a backup with `meta.deviceKeys` is a root bearer credential sitting in a file — the recovery
  phrase's threat model, imported by accident.
- **GC and compaction pin both chains.** A snapshot that drops root links makes the head unverifiable after
  compaction, which is the same class of bug as dropping `rosterChain` (§8.2).

**Ordering, therefore:** design the `TrustRoot` block with succession (it is cheap and it is the whole
point), and let step 7 reuse it for transport. The one order that must not happen is the reverse — an export
schema that omits the chain, shipped *before* succession, because then every backup ever taken is a
downgrade vector rather than a backup.

---

## 6. What triggers a handover

**Nothing automatic. The trigger is a human decision on a device that already holds the room, and the
client's only job is to supply evidence and consequences.** Three candidate triggers are structurally
impossible or unsafe, and each is worth naming because each is the first thing a reviewer proposes:

- **The relay cannot be the trigger.** It carries no owner identity and no notion of a transfer (R7, §6.7).
  A `succeed`-shaped frame arriving from the server must be ignored by construction, not by a check.
- **Time cannot be the trigger.** `hlc.ts` is a hybrid logical clock for *ordering writes*; there is no
  trusted wall clock anywhere in the design. And with `threshold = 1` a window guards nothing: a successor
  may succeed at any moment, so a clock check would be superstition, not a control.
- **An auto-firing rule is the S4 trap** (§3, rejected): it fires on a *living* owner's silence — a
  holiday, a broken laptop in a drawer — and hands the room to whoever happens to be online.

What the successor's own state can observe, and therefore what the UI may show:

| Trigger (human) | Signal the client actually has | The surface |
| --- | --- | --- |
| **The owner says so** — new phone, handing the shelf over | none needed | owner-side **Transfer ownership** on the member row, next to remove. Mints the link **and** re-keys in one flow. This is the primary path and the only unambiguous one |
| **The owner is gone** — dead, wiped, lost | `lastSeen[ownerDeviceId]` stale (`stores.ts:216-220` — last *authenticated* contact), no owner ops in the log, no owner device in presence | successor-side: "The owner of this shelf was last seen on <date>. Take ownership?" — a **display**, never a gate |
| **The owner is compromised** — device stolen | identical signal to the above | the same button with different copy. Urgency, not mechanism — which is why the button must not hide behind a "my owner is dead" wizard |
| **The relay is being retired** | `rehome` refused `not-the-owner`, plus the operator's notice | "This relay is going away; a successor has to take over to move the room" — `rehome` is owner-only, so without a handover the room dies with the host |
| **Recovery phrase entered** (if S1 ships) | the phrase verifies against `head.recoveryPub` | "Make this device the owner", then the same re-key task |

Rules that follow:

- **The confirmation names the cost**, because it is irreversible: everyone re-pairs with a new code, and the
  old owner becomes a plain member.
- **Never auto-fire, never refuse on a date.** A successor that ignores the dormancy hint is not rejected —
  the protocol has no window to reject it with (§3.3).
- **One precondition IS checkable, and must be enforced:** the successor has to hold the room **and be at
  the current chain head**. Behind the head, its link names a stale parent and is refused as `stale` (§4.1),
  so the UI shows "catching up" instead of a button that cannot work.
- **The owner's return does not undo a handover** (R5) and does not re-arm the button for that root: a
  retired `rootPub` cannot be installed again (§3.3).
- **Never trust a peer that says the owner is gone.** Only the local log and local `lastSeen` count; a
  peer's claim is not evidence, and it must not be able to provoke a takeover prompt ahead of the real one.

### The flows

1. **Create** — after the room is bound and pairable: "Keep this room recoverable" with two independent
   choices: *add a device* (a second device of yours: it must join first, then the owner designates it) and
   *save a recovery phrase*. Both are skippable, and skipping shows the honest warning: *if this device is
   lost, no one can admit a new device to this room.*
2. **Manage successors** (owner only) — list with device names, add, withdraw. Withdrawing the last one
   while `recoveryPub` is null re-shows that warning (it is a real regression of the room's future).
3. **Succeed** — on a designated member's device: "Take ownership of this room?" with the reason (the
   owner is gone). Confirming mints `succeed-root`, then forces the re-key task: *generate the new code and
   re-pair every member*.
4. **Use the recovery phrase** — an "I've lost my device" entry point on any device that holds the room:
   type/scan the phrase, pick the device that should become the owner (default: this one), confirm. Same
   re-key task afterwards.
5. **Everyone else** — a blocking banner "This room changed owner — re-pair with <new owner>'s code",
   minting paused, plus the existing re-pair path. No silent divergence.
6. **The old owner returns** — it is a member; it sees the same banner if the rotation happened, and the
   new owner may remove it with the ordinary revoke.

---

## 7. Tests this design owes (written before it is called done)

- `harness/suites/rootChain.test.mjs` — anchor mint/parse; policy link keeps the root; policy link cannot
  move the root; succeed by a successor; succeed by the recovery key; succeed by a non-successor
  (`not-authorized`); succeed without `sigSelf` (`bad-sig`); stale seq; replay; a link naming a retired
  root; the same-`seq` fork tiebreak (§4.4) converging on the lowest `rootPub`.
- `harness/suites/rooms.test.mjs` (extension) — a revoked successor cannot succeed (§4.2); a revoked
  **former owner** can be removed (today `cannot-remove-the-owner`).
- `harness/suites/pairing.test.mjs` (extension) — v2 fragment round-trip; v1 still parses; a fragment whose
  chain does not reach its head is refused.
- `harness/suites/worker.test.mjs` / `integration.test.mjs` — end-to-end on two in-process devices: owner
  designated a successor, owner's engine stopped, successor succeeds, re-keys, re-pairs, both converge;
  the old owner's device ends up as a plain member with all owner actions refused.
- **Step-7 interaction (§5.2), once export exists** — restore a pre-succession backup *after* a succession:
  it lands as a member marked `rootUnverified`, mints nothing, and is told to get a code from the current
  owner. Restore the new owner's own backup on a fresh device: the chain verifies, the room still lands as a
  member with no owner authority, and re-pairing completes it. Plus: an export payload that carries device
  keys is refused at import, and an unknown `v` refuses the whole file.
- A relay-blindness assertion (R7): the succession scenario runs with the relay recording frames, and no
  frame contains an owner identity, a `succeed` string, or a key.

All of this is testable locally with two browser profiles or the in-process harness — no relay change, no
Gate G work. That is the strongest argument for (a) over (b) as a mechanism.

---

## 8. What must not change

- **Exactly one authority at a time.** Nothing but a root-chain link moves it: no broadcast, no client-side
  "I am the new owner" op, no DB flag.
- **The epoch-1 anchor stays immutable.** Succession appends; it never rewrites. Rewriting would make every
  previously issued invite forgeable, which is the attack the pin exists to stop.
- **Revocation stays rotation-shaped.** Succession must not become a general "change trust state" path.
- **The relay stays blind** (R7).
- **`roomId` stays stable across a transfer.** A transfer that changes the room id is S5 wearing a costume
  and loses the history the fix is for.
- **The roster chain stays owner-signed** — signed by the root *for that epoch*, which is the head's root.
  A succession does not retroactively re-sign old epochs; each epoch is verified against the root that was
  in force when it was minted, resolved by `seq` ordering against the root chain.
- **A file never carries a private key, and an import never installs owner authority** (§5.2). The
  restoring device has a different device key, so authority in a file is always a ghost; refusing it at the
  boundary is cheaper than detecting it later.

---

## 9. Build order and honest effort

| # | Step | Depends on | Size |
| --- | --- | --- | --- |
| 1 | **R3** — control ops become durable log entries | — | **L** (the biggest item; also closes D4/§5.6) |
| 2 | `rootChain.ts` + the shared `TrustRoot` block (§5.2) + `Room` fields + adopted in `verifyEpoch`/`adoptEpoch` | 1 | M |
| 3 | `root-policy` + `succeed-root` mint/verify/apply, authority rewiring | 2 | M |
| 4 | Successor designation UI (create + manage) | 3 | M |
| 5 | Recovery phrase: mint, show-once, verify-back, use-to-succeed | 3 | M |
| 6 | Forced re-key + `rePairRequired` + the "changed owner" banner | 3, 5 | M |
| 7 | Revocation strips successors; former-owner revoke | 2 | S |
| 8 | Chain in snapshot / export / GC / catch-up — **the format step 7 reuses**; step 8 must land before step 7's export schema is frozen, not after (§5.2) | 2 | S-M |
| 9 | Tests (§7) | 1-8 | M |

Steps 2-8 are all client work; nothing on the relay moves. Item 1 is the only part that touches the log
format, and it was already owed.

**The one cross-plan ordering rule:** `TrustRoot` (§5.2) is designed here, but it is *frozen* by whichever of
step 7 or succession ships first. Whichever it is, the block must already be in it — a backup format that
omits the chain is not a backup once ownership can move.

---

## 10. Verification log

- Claims about today's behaviour: read from
  `frontend/owlshelf/src/lib/{stores,control,roster,rooms,pairing,canonical,keys,roomShare}.ts` on
  2026-11-24; the line numbers in §0 are the cited ones.
- No test was run and no code was changed: this document is the deliverable.
- The relay was not inspected beyond confirming that the authority decision lives entirely in the client
  (§6.7); R7 is a design constraint, not yet a test.
- Untested claims flagged as such: fragment size for a multi-link chain (§5, R4) has not been measured
  against QR capacity; §4.4's tiebreak is a design decision, not a proven-necessary rule.
