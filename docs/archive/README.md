# archive — historical design and audit documents

**Do not start here.** The current state, the rules that must not be re-derived, and the
release checklist live in [`../../owlshelf-sync.md`](../../owlshelf-sync.md) (under 350 lines). These
files are kept because they contain the *reasoning* — the fight over a decision, the defect
that forced a mechanism, the procedure for a real-world gate — and that reasoning is easy to
discard and expensive to re-derive.

| File | Still useful for | Superseded by |
| --- | --- | --- |
| `owlshelf-sync-plan.md` | the design spec: protocol, platform rules, capacity model, the §15 interface appendix (bytes, records, state machines), §13's gate definitions | `owlshelf-sync.md` §2–§3 for what exists; this file for what was specified |
| `owlshelf-code-vs-plan.md` | every divergence with Plan/Code/Why, and the audit-4 defect narratives (a rejected op freezing its author, the overflow absorb that split rooms) | `owlshelf-sync.md` §3, one line per rule |
| `owlshelf-gate-backlog.md` | the `RW-*` **procedures** — environments, steps, pass criteria. Still authoritative for *how* to run a gate | `owlshelf-sync.md` §5.2 for the list |
| `owlshelf-next-work.md` | the sitting-by-sitting working plan that produced the current state | `owlshelf-sync.md` §1 |
| `owlshelf-dexie-migration-+-peer-sync-spec-gaps.md` | the spec-gap review, including the retracted premise that the deployed app used Dexie | `owlshelf-sync.md` §1, step 2 |
| `owlshelf-ownership-succession.md` | succession design: owner death, recovery devices, the open decisions | nothing yet — succession is unbuilt |
| `backend-RELAY-GAPS.md` | the relay review ledger's narratives: how each of G1–G7 was reproduced and fixed | the G1–G7 table in [`backend/README.md`](../backend/README.md) |

Nothing in here is a statement about the current code. Where an archived document and
`owlshelf-sync.md` disagree, the latter is right — that is what moving a document here means.
