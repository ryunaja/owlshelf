/**
 * syncErrors.test.mjs — the sentences a user sees when sync stops (§6.6).
 *
 * The defect this suite exists for: sync failed SILENTLY. The engine retried
 * with backoff, the only place a close code appeared was the dev panel behind
 * `?sync=1`, and everyone else saw a shelf that stopped updating with no code
 * and no next step. These tests pin that every close path has words, that the
 * code survives into the text, and that "Try again" is offered only where it can
 * possibly help.
 */

import { CLOSE } from "../../src/lib/sync.ts";
import { CLOSE_REASON, describeClose, healthOf } from "../../src/lib/syncErrors.ts";
import { assert, assertEqual } from "../lib/assert.mjs";

export default {
  name: "syncErrors — every close has a sentence, and the code survives (§6.6)",
  tests: [
    {
      name: "the codes the relay actually sends are all named",
      async run() {
        const cases = [
          [1006, "network", "Can't reach the relay"],
          [1008, "policy", "Disconnected by the relay"],
          [1011, "network", "Relay error"],
          [CLOSE.TRY_LATER, "capacity", "Relay is full"],
          [CLOSE.ORIGIN_REFUSED, "config", "This address isn't allowed"],
          [CLOSE.HANDSHAKE_TIMEOUT, "config", "Relay didn't answer properly"],
          [CLOSE.ROOM_CAP, "capacity", "Shelf is full"],
          [CLOSE.GENERATION_MISMATCH, "rotation", "Shelf moved to a new key"],
        ];
        for (const [code, kind, title] of cases) {
          const trouble = describeClose(code);
          assertEqual(trouble.code, code, `code ${code} is kept`);
          assertEqual(trouble.kind, kind, `kind for ${code}`);
          assertEqual(trouble.title, title, `title for ${code}`);
          assert(trouble.detail.length > 20, `a real sentence for ${code}`);
        }
      },
    },
    {
      name: "retrying is offered only where it can help",
      async run() {
        // 4401 is a deployment mismatch and 4404 needs a new invite: a button
        // that cannot work teaches the user the app is broken.
        assertEqual(describeClose(CLOSE.ORIGIN_REFUSED).retryable, false, "4401");
        assertEqual(describeClose(CLOSE.GENERATION_MISMATCH).retryable, false, "4404");
        assertEqual(describeClose(CLOSE.ROOM_CAP).retryable, false, "4403");
        assertEqual(describeClose(1006).retryable, true, "1006");
        assertEqual(describeClose(CLOSE.TRY_LATER).retryable, true, "1013");
      },
    },
    {
      name: "the relay's own reason wins over the generic sentence",
      async run() {
        const budget = describeClose(1008, CLOSE_REASON.BYTE_BUDGET);
        assert(
          budget.detail.includes("budget"),
          `a byte-budget close explains the budget: ${budget.detail}`,
        );
        const policy = describeClose(1008);
        assert(
          !policy.detail.includes("budget"),
          "and the generic 1008 does not claim one",
        );

        const join = describeClose(1008, CLOSE_REASON.JOIN_REFUSED);
        assert(join.detail.includes("add this shelf"), "a refused join says so");
      },
    },
    {
      name: "an unknown code still reports the code rather than a shrug",
      async run() {
        const trouble = describeClose(4999);
        assertEqual(trouble.code, 4999, "the number is kept");
        assertEqual(trouble.kind, "network", "unknown closes as a network problem");
        assert(trouble.detail.length > 10, "with a sentence");
      },
    },
    {
      name: "health: a running, synced shelf with peers is ok",
      async run() {
        const health = healthOf("synced", null, ["c1", "c2"], true);
        assertEqual(health.tone, "ok", "tone");
        assert(health.label.includes("2 online"), `peers named: ${health.label}`);
        assertEqual(health.trouble, null, "no trouble");
      },
    },
    {
      name: "health: a failure keeps its code visible and names the trouble",
      async run() {
        const health = healthOf("offline", { code: 1006, reason: "" }, [], true);
        assertEqual(health.tone, "error", "tone");
        assertEqual(health.trouble?.code, 1006, "trouble carried");
        assert(health.label.includes("Can't reach"), `label: ${health.label}`);
        assert(health.detail.includes("1006"), `the code is in the detail: ${health.detail}`);
      },
    },
    {
      name: "health: a live session outranks a remembered failure",
      async run() {
        // The engine retries automatically. While it is connecting or syncing,
        // the badge must not keep shouting the previous error.
        const connecting = healthOf("connecting", { code: 1006, reason: "" }, [], true);
        assertEqual(connecting.tone, "busy", "connecting");
        assertEqual(connecting.label, "Connecting…", "label");
        const syncing = healthOf("syncing", { code: 1006, reason: "" }, [], true);
        assertEqual(syncing.tone, "busy", "syncing");
      },
    },
    {
      name: "health: a shelf with no engine says so instead of claiming offline-by-fault",
      async run() {
        const health = healthOf("offline", null, [], false);
        assertEqual(health.tone, "busy", "not an error yet");
        assertEqual(health.label, "Not connected yet", "label");
      },
    },
    {
      name: "health: a shelf nobody else has joined is 'Local only', never a spinner",
      async run() {
        // The reported defect: a profile that was never shared showed "Syncing…"
        // forever (the engine asked ITSELF for catch-up and nobody answered).
        // The words have to say why there is nothing to wait for.
        const health = healthOf("synced", null, [], true, false);
        assertEqual(health.tone, "ok", "calm, not busy");
        assertEqual(health.label, "Local only", "label");
        assert(health.detail.includes("only on this device"), "the detail says why");
        assertEqual(health.trouble, null, "no code to show");
      },
    },
    {
      name: "health: an unshared shelf that is not connected is not an outage",
      async run() {
        // Red "Offline" on a shelf with no other end implies a failure the user
        // should act on. There is nothing to act on.
        const stopped = healthOf("offline", null, [], true, false);
        assertEqual(stopped.tone, "ok", "not an error");
        assertEqual(stopped.label, "Local only", "label");
        const never = healthOf("offline", null, [], false, false);
        assertEqual(never.tone, "ok", "and not a spinner either");
        assertEqual(never.label, "Local only", "label without an engine");
      },
    },
    {
      name: "health: a real failure still outranks 'Local only'",
      async run() {
        const health = healthOf("offline", { code: 1006, reason: "" }, [], true, false);
        assertEqual(health.tone, "error", "a failure is a failure");
        assert(health.detail.includes("1006"), "the code survives");
      },
    },
    {
      name: "health: a shared shelf with nobody online is not 'Local only'",
      async run() {
        const health = healthOf("synced", null, [], true, true);
        assertEqual(health.label, "Up to date", "still shared");
        assert(health.detail.includes("no other device"), "the detail names the state");
      },
    },
    {
      name: "health: a live peer proves the shelf is shared, even with a stale roster",
      async run() {
        // The roster is owner-signed, so a room paired through the dev hand-off
        // can list only the owner while a member is connected. "Local only"
        // there would be the same lie in the other direction.
        const health = healthOf("synced", null, ["c1"], true, false);
        assertEqual(health.label, "Up to date · 1 online", "the peer wins");
      },
    },
    {
      name: "health: an unanswered catch-up says 'No peer to sync' or 'Waiting for a peer'",
      async run() {
        // The two cases need different sentences: nobody is there at all, or
        // somebody is there and silent. Both were "Syncing…" forever.
        const alone = healthOf("waiting-peer", null, [], true, true);
        assertEqual(alone.label, "No peer to sync", "nobody connected");
        assertEqual(alone.tone, "ok", "nothing is broken");
        assert(alone.detail.includes("stay on this device"), "says where the data is");

        const silent = healthOf("waiting-peer", null, ["c1"], true, true);
        assertEqual(silent.label, "Waiting for a peer", "a peer is there");
        assertEqual(silent.tone, "warn", "and that is worth a warning");
        assertEqual(silent.canRetry, true, "Try again re-asks");

        // An unshared shelf is simply local, whatever the transport is doing.
        assertEqual(healthOf("waiting-peer", null, [], true, false).label, "Local only", "local");

        // A leftover socket from THIS device is a connection hash, not a
        // device: the roster (owner-signed) is the only claim strong enough to
        // say somebody else is in the room. One device listed, one phantom
        // connection, and the old code said "Waiting for a peer".
        assertEqual(
          healthOf("waiting-peer", null, ["phantom"], true, false).label,
          "Local only",
          "the roster wins over a phantom connection",
        );
      },
    },
    {
      name: "health: a scheduled retry is 'Reconnecting…', not a red flash",
      async run() {
        const health = healthOf("reconnecting", { code: 1006, reason: "" }, [], true, true);
        assertEqual(health.tone, "busy", "not an error while the ladder lives");
        assertEqual(health.label, "Reconnecting…", "label");
        assertEqual(health.trouble?.code, 1006, "the code is still carried");
        assert(health.detail.includes("1006"), "and readable in the tooltip");
        assert(health.detail.includes("keeps trying"), "says what happens next");
      },
    },
    {
      name: "health: a browser with no network is 'No network', not a relay failure",
      async run() {
        // A phone in a lift never reached the relay, so a 1006 there blamed the
        // wrong party. The device state has its own word and its own advice.
        const health = healthOf("device-offline", null, [], true, true);
        assertEqual(health.tone, "warn", "a warning, not an outage");
        assertEqual(health.label, "No network", "label");
        assert(health.detail.includes("Changes stay on it"), "says the data is safe");
        assertEqual(health.trouble, null, "nothing to quote");
        // And an unshared shelf in the same state is simply local.
        assertEqual(healthOf("device-offline", null, [], true, false).label, "Local only", "local");
      },
    },
    {
      name: "health: a spent retry ladder offers Try again and keeps the last code",
      async run() {
        const health = healthOf("exhausted", { code: 1006, reason: "" }, [], true, true);
        assertEqual(health.tone, "error", "tone");
        assertEqual(health.label, "Couldn't reconnect", "label");
        assertEqual(health.canRetry, true, "the retry lever is offered");
        assert(health.detail.includes("1006"), "the last code survives");
        assert(health.detail.includes("Try again"), "and the sentence names the lever");
        // No code at all still offers the lever.
        assertEqual(healthOf("exhausted", null, [], true, true).canRetry, true, "no code needed");
      },
    },
    {
      name: "health: attention is a warning, not a failure",
      async run() {
        const health = healthOf("attention", null, [], true);
        assertEqual(health.tone, "warn", "tone");
        assertEqual(health.trouble, null, "no code");
      },
    },
    {
      name: "health: a gap names the remedy, and a rotation names its own",
      async run() {
        // `attention` has two causes and they need different advice. A user told
        // "pending notice — open it" about missing history hunts for a dialog
        // that does not exist; the gap's remedy is a backup or an invite.
        const gap = healthOf("attention", null, [], true, true, "gap");
        assertEqual(gap.label, "Missing history", "the gap says what it is");
        assert(gap.detail.includes("backup"), "and names the backup path");
        assert(gap.detail.includes("invite"), "and the re-pair path");
        assertEqual(gap.trouble, null, "no close code to quote");

        const rotation = healthOf("attention", null, [], true, true, "rotation");
        assert(rotation.detail.includes("invite"), "a rotation asks for a fresh invite");
        assert(!rotation.detail.includes("backup"), "and does not send them to a backup");

        const vague = healthOf("attention", null, [], true, true);
        assertEqual(vague.label, "Needs attention", "an unknown cause keeps the old word");
        assert(vague.detail.includes("pending notice"), "and the old sentence");
      },
    },
    {
      name: "health: a rotation is reported as such, never as a network problem",
      async run() {
        const health = healthOf("attention", { code: 4404, reason: "generation" }, [], true);
        assertEqual(health.tone, "warn", "a rotation is a prompt, not an outage");
        assertEqual(health.trouble?.kind, "rotation", "kind");
        assertEqual(health.trouble?.retryable, false, "retrying cannot fix it");
      },
    },
  ],
};
