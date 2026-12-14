// Reproduces the clock rows of the round-3 verification log in
// audit-history.md (§5, this folder).
//
// The plan's hlcNow/hlcReceive read Date.now() directly. These copies take the wall
// clock as a parameter so the 24-hour window can be exercised without waiting.
//
// A FAIL line is a defect in the plan, not a bug in this harness. See README.md.

const results = [];
const rec = (name, ok, detail) => results.push({ name, ok, detail });

const MAX_COUNTER = 2 ** 31 - 1;
const MAX_SKEW_MS = 24 * 3600_000;

// plan L276-282
function hlcNow(clock, wall) {
  if (wall > clock.ts) {
    clock.ts = wall;
    clock.counter = 0;
  } else clock.counter += 1;
  if (clock.counter > MAX_COUNTER) throw new Error("CounterOverflow");
  return { ts: clock.ts, counter: clock.counter };
}

// plan L284-295
function hlcReceive(clock, r, wall) {
  if (
    !Number.isInteger(r.ts) ||
    !Number.isInteger(r.counter) ||
    r.counter < 0 ||
    r.counter > MAX_COUNTER ||
    r.ts > wall + MAX_SKEW_MS
  )
    return "reject";
  const ts = Math.max(clock.ts, wall, r.ts);
  clock.counter =
    ts === clock.ts && ts === r.ts
      ? Math.max(clock.counter, r.counter) + 1
      : ts === clock.ts
      ? clock.counter + 1
      : ts === r.ts
      ? r.counter + 1
      : 0;
  clock.ts = ts;
  return { ts, counter: clock.counter };
}

const now = Date.now();

// P0-3 — the counter must not wrap.
{
  const clock = { ts: 5000, counter: MAX_COUNTER };
  let threw = false;
  try {
    hlcNow(clock, 5000);
  } catch {
    threw = true;
  }
  rec("hlcNow: counter overflow throws instead of wrapping (P0-3)", threw, "threw=" + threw);
}

// P0-3 — the receive rule must not ignore a remote counter.
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: now, counter: 900 }, now);
  rec("hlcReceive: equal ts, remote counter 900 -> 901 (P0-3)", out.counter === 901, JSON.stringify(out));
}
{
  const clock = { ts: now, counter: 5 };
  const out = hlcReceive(clock, { ts: now, counter: 3 }, now);
  rec("hlcReceive: equal ts, local counter higher -> 6 (P0-3)", out.counter === 6, JSON.stringify(out));
}
{
  const clock = { ts: now - 5000, counter: 0 };
  const out = hlcReceive(clock, { ts: now - 1000, counter: 900 }, now);
  rec(
    "hlcReceive: remote ts in past, local wall dominates (P0-3)",
    out.ts === now && out.counter === 0,
    JSON.stringify(out)
  );
}
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: now + 60_000, counter: 7 }, now);
  rec(
    "hlcReceive: remote ts in future within skew -> 8 (P0-3)",
    out.ts === now + 60_000 && out.counter === 8,
    JSON.stringify(out)
  );
}
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: now + MAX_SKEW_MS + 1, counter: 0 }, now);
  rec("hlcReceive: far-future ts rejected (P0-3)", out === "reject", String(out));
}
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: 1.5, counter: 0 }, now);
  rec("hlcReceive: fractional ts rejected (P0-3)", out === "reject", String(out));
}

// N5 — the receive rule can emit a counter above its own bound.
{
  const clock = { ts: now, counter: 0 };
  const out = hlcReceive(clock, { ts: now, counter: MAX_COUNTER }, now);
  rec(
    "hlcReceive: counter at MAX stays within MAX_COUNTER (N5)",
    out.counter <= MAX_COUNTER,
    "counter=" + out.counter + " > MAX_COUNTER=" + MAX_COUNTER
  );
}

// N5 — one accepted op can block local mints for the whole skew window.
{
  const clock = { ts: now, counter: 0 };
  const hostile = { ts: now + 23 * 3600_000, counter: MAX_COUNTER };
  const recv = hlcReceive(clock, hostile, now);
  rec("hostile op rejected by hlcReceive (N5)", recv === "reject", JSON.stringify(recv));

  const mintAt = (offset) => {
    try {
      hlcNow(clock, now + offset);
      return null;
    } catch (e) {
      return e.message;
    }
  };

  rec("local mint still works 1s later (N5)", mintAt(1000) === null, "threw: " + mintAt(1000));
  rec("local mint still works 12h later (N5)", mintAt(12 * 3600_000) === null, "threw: " + mintAt(12 * 3600_000));
  rec(
    "local mint still works 23h later (N5)",
    mintAt(23 * 3600_000 - 1) === null,
    "threw: " + mintAt(23 * 3600_000 - 1)
  );
  rec(
    "local mint recovers after the poisoned ts (N5)",
    mintAt(23 * 3600_000 + 1) === null,
    "recovered"
  );
}

// The counter-only case is a 1 ms stall, not a lockout: the wall clock moves past it.
{
  const clock = { ts: now, counter: 0 };
  hlcReceive(clock, { ts: now, counter: MAX_COUNTER }, now);
  let err = null;
  try {
    hlcNow(clock, now + 1);
  } catch (e) {
    err = e.message;
  }
  rec("counter-only overflow stalls 1ms, not 24h", err === null, "threw: " + err);
}

// ---- report ----
const failed = results.filter((r) => !r.ok);
console.log("\nclock.mjs");
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
console.log(`\n${failed.length} failed / ${results.length} checks`);
process.exitCode = failed.length ? 1 : 0;
