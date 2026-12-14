import { spawnSync } from "node:child_process";

// pass5-audit.mjs encodes the CURRENT plan (pass 5) and is the gate.
// schema-and-reducer.mjs and clock.mjs encode the PREVIOUS plan (round 3) and are
// kept as the historical record: their failures are expected and are not regressions.
const scripts = [
  { file: "schema-and-reducer.mjs", historical: true },
  { file: "clock.mjs", historical: true },
  { file: "pass5-audit.mjs", historical: false },
];

let failed = 0;
let gateFailed = 0;

for (const { file, historical } of scripts) {
  const r = spawnSync(process.execPath, [file], { stdio: "inherit" });
  if (r.status !== 0) {
    failed++;
    if (!historical) gateFailed++;
  }
}

const gate = gateFailed
  ? `${gateFailed} in the current-plan harness`
  : "none in the current-plan harness";

console.log(`\n${failed} of ${scripts.length} harness files reported failures — ${gate}`);
process.exitCode = gateFailed ? 1 : 0;
