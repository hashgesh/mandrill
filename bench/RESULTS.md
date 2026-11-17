# Mandrill benchmark — 2026-11-16 20:19 UTC

Model: `claude-opus-5-5` for every agent of every system · 3 run(s) per task and system · judged by hidden acceptance tests only.

Systems:
- **mandrill**: Mandrill plan + run: Silverback plans a graph, Troop schedules it deterministically, Capuchin works each node in its own worktree under a writes contract, gates (the task's commands, then Howler) check it, Macaque repairs; no agent has a shell.
- **team**: Role-based team (baseline): an LLM lead delegates to planner, developer and reviewer subagents through the Agent tool; everyone shares the working tree and has shell access; the team decides itself when it is done.

## Summary

| system | passed | mean cost | cost per pass | median time | tokens in / out | cache hit | errors |
|---|---|---|---|---|---|---|---|
| mandrill | 12/12 (100%) | $0.35 | $0.35 | 96s | 1.40M / 103k | 75% | 0 |
| team | 12/12 (100%) | $0.53 | $0.53 | 149s | 2.57M / 176k | 84% | 0 |

## Per task

| task | mandrill: passed · cost (min–max) · time | team: passed · cost (min–max) · time | Mandrill vs team, cost / time |
|---|---|---|---|
| add-slugify | 3/3 · $0.23 (0.22–0.24) · 64s | 3/3 · $0.58 (0.51–0.64) · 181s | -60% / -65% |
| fix-csv | 3/3 · $0.37 (0.33–0.41) · 117s | 3/3 · $0.63 (0.61–0.65) · 193s | -41% / -39% |
| rename-api | 3/3 · $0.29 (0.29–0.30) · 88s | 3/3 · $0.43 (0.41–0.44) · 128s | -32% / -31% |
| three-modules | 3/3 · $0.51 (0.50–0.51) · 110s | 3/3 · $0.48 (0.47–0.48) · 137s | +7% / -20% |

## What it shows

- **Same quality:** both systems passed all 12 runs, judged only by the hidden tests.
- **Mandrill is cheaper where there is less to coordinate.** 60% cheaper on a single
  change, 41% on debugging, 32% on the multi-file rename. The team pays for a full
  planner, developer, reviewer round even on small work.
- **On the parallel task the cost is a draw** (Mandrill 7% more expensive): Mandrill
  plans three nodes and reviews each, which costs about what it saves.
- **Mandrill is faster on every task**, 20–65%: no conversation between agents, and
  independent nodes run in parallel.
- **Stable:** costs vary little between repeats (ranges in the table), so the ordering
  is not noise at this scale; it is still only four small tasks.
- No Mandrill run needed Macaque: every node passed its gates on the first attempt.
  Of Mandrill's cost, Capuchin (the work) was half, Howler (review) a third and
  Silverback (planning) a sixth.

## Runs

| task | system | run | result | cost | time | agent calls | notes |
|---|---|---|---|---|---|---|---|
| add-slugify | mandrill | 1 | ✔ pass | $0.22 | 56s | 3 | 1/1 nodes passed |
| add-slugify | team | 1 | ✔ pass | $0.51 | 138s | 1 | 6 lead turns |
| fix-csv | mandrill | 1 | ✔ pass | $0.33 | 106s | 3 | 1/1 nodes passed |
| fix-csv | team | 1 | ✔ pass | $0.61 | 174s | 1 | 2 lead turns |
| rename-api | mandrill | 1 | ✔ pass | $0.30 | 89s | 3 | 1/1 nodes passed |
| rename-api | team | 1 | ✔ pass | $0.41 | 124s | 1 | 7 lead turns |
| three-modules | mandrill | 1 | ✔ pass | $0.50 | 111s | 7 | 3/3 nodes passed |
| three-modules | team | 1 | ✔ pass | $0.48 | 154s | 1 | 2 lead turns |
| add-slugify | mandrill | 2 | ✔ pass | $0.24 | 67s | 3 | 1/1 nodes passed |
| add-slugify | team | 2 | ✔ pass | $0.60 | 199s | 1 | 8 lead turns |
| fix-csv | mandrill | 2 | ✔ pass | $0.41 | 129s | 3 | 1/1 nodes passed |
| fix-csv | team | 2 | ✔ pass | $0.65 | 208s | 1 | 8 lead turns |
| rename-api | mandrill | 2 | ✔ pass | $0.29 | 90s | 3 | 1/1 nodes passed |
| rename-api | team | 2 | ✔ pass | $0.42 | 117s | 1 | 4 lead turns |
| three-modules | mandrill | 2 | ✔ pass | $0.51 | 116s | 7 | 3/3 nodes passed |
| three-modules | team | 2 | ✔ pass | $0.48 | 144s | 1 | 7 lead turns |
| add-slugify | mandrill | 3 | ✔ pass | $0.23 | 70s | 3 | 1/1 nodes passed |
| add-slugify | team | 3 | ✔ pass | $0.64 | 206s | 1 | 2 lead turns |
| fix-csv | mandrill | 3 | ✔ pass | $0.38 | 117s | 3 | 1/1 nodes passed |
| fix-csv | team | 3 | ✔ pass | $0.64 | 197s | 1 | 7 lead turns |
| rename-api | mandrill | 3 | ✔ pass | $0.29 | 84s | 3 | 1/1 nodes passed |
| rename-api | team | 3 | ✔ pass | $0.44 | 142s | 1 | 7 lead turns |
| three-modules | mandrill | 3 | ✔ pass | $0.51 | 102s | 7 | 3/3 nodes passed |
| three-modules | team | 3 | ✔ pass | $0.47 | 113s | 1 | 6 lead turns |

## Caveats

- Small sample: a few tasks and runs say little about variance; repeat with `--repeat` before drawing conclusions.
- The role-based baseline is Mandrill's own implementation of that pattern (an LLM lead delegating to planner, developer and reviewer subagents with full tool and shell access), not any particular product.
- Costs are the Agent SDK's estimates, recorded in the same ledger for every system.

## Earlier measurement (before the fix, 1 run per task)

| system | passed | mean cost | cost per pass | median time | tokens in / out | cache hit | errors |
|---|---|---|---|---|---|---|---|
| mandrill | 3/4 (75%) | $0.33 | $0.43 | 95s | 420k / 31k | 74% | 0 |
| team | 4/4 (100%) | $0.54 | $0.54 | 149s | 825k / 56k | 81% | 0 |

On that first run Mandrill failed `rename-api`; the cause was fixed before the run above.

### What failed and why

- **rename-api / mandrill failed on one hidden test.** The rename itself was right
  (the other two acceptance tests pass), but Capuchin added `test/users.test.js`,
  which calls the deprecated `fetchUser` alias to test it. The goal said nothing in
  the repository may use `fetchUser` any more, so the run counts as failed. The
  node's own gates passed: the project's tests could not see this rule, and Howler
  did not flag it. The acceptance test was left as it is, not loosened after the fact.
- **The gap closes on parallel work.** On `three-modules`, the one task Mandrill split
  into three nodes, the two systems cost the same; Mandrill's advantage is largest on
  single-change tasks, where the team still pays for a full planner, developer,
  reviewer round.
- With one run per task, none of these differences is statistically meaningful yet.

### The fix

The `rename-api` failure had two causes, both fixed:

1. **Silverback relaxed the user's constraint.** Its node goal added an exception the
   task did not allow ("add a test that `fetchUser` still delegates… only this test may
   reference `fetchUser`"). Single-node plans did not pass the original request on, so
   Capuchin and Howler only saw the relaxed version. Now every node goal carries the
   user's original request, which wins on conflict, and the planners are told never to
   relax or add exceptions to stated constraints.
2. **Howler did not see the task.** It reviewed the diff against the code alone. It now
   gets the node's goal (with the original request) and treats a violated stated
   requirement or constraint as at least major.

Checks: the new Howler, given the task, flags the earlier failing diff as major
(`test/users.test.js` calls `fetchUser`). A rerun of `rename-api` with Mandrill passed
($0.31, 88 s), with the constraint carried into the node goal unchanged. This is one
rerun of one task, not a new benchmark; the table above is still the first measurement.
