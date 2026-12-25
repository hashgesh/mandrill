# Real-world trial: replaying commander.js fixes

A first check outside the benchmark's small fixtures: two bugs that
[commander.js](https://github.com/tj/commander.js) (≈160 JS files, 1430 tests) fixed
upstream, replayed with `mandrill do` on a local clone. Nothing was sent to the
project; its [AI policy](https://github.com/tj/commander.js/blob/master/AI_POLICY.md)
asks for no AI-generated pull requests.

Method, per fix:

1. A local worktree at the commit *before* the fix; `mandrill init`, with the project's
   own checks as gates: `node --test`, `npm run check:type`, `eslint`, `prettier --check`.
   `node_modules` shared via `run.shareDirs`. No index.
2. `mandrill do` gets only a bug report written from the user's side (symptoms and
   expected behaviour), not the fix or its tests, with `writes` `lib/**`, `tests/**`,
   `typings/**`.
3. Judged by the test file the real fix changed, taken from the fix commit. Those
   tests fail on the code before the fix (checked: 2 failures each).

| upstream fix | area | real fix's tests | full suite + checks | gates | cost | time |
|---|---|---|---|---|---|---|
| `46c6f6b` help option keeps its group when flags conflict | `lib/help.js` | 29/29 ✔ | ✔ | all green first try | $0.34 | 109 s |
| `6320660` inspector port bump for IPv6 hosts | `lib/command.js` (88 KB) | 18/18 ✔ | ✔ | all green first try | $0.31 | 101 s |

How the fixes compare with upstream:

- **Help groups:** same root cause and the same fix (pass the original help option's
  group to the reduced copy). Upstream changed two expressions; Mandrill restructured
  the surrounding branch, a larger diff than needed.
- **IPv6 inspector:** the same regular expression change as upstream
  (`(\[[^\]]+\]|[^:]+)` for the host), factored into one shared pattern; plus six
  regression tests covering more forms than upstream's two.

## Trial 3: a multi-file feature with `plan` / `run`

Upstream `8263b7f` *Add support for dual long options when no short option* (7 files),
replayed from its parent with `mandrill plan` + `run` and the project's checks of that
time as gates (1204 Jest tests, type check, eslint, prettier). Judged by a 16-test
behavioural acceptance test (upstream's tests only check exact error wording, which a
feature request cannot fairly ask for); it fails 8 tests before the feature and passes
16/16 with upstream's code.

- **First run: failed, and found a Mandrill bug.** Silverback planned one node close to
  upstream's change; Capuchin implemented it; the Jest gate failed; Macaque made no
  change and explained why: plan worktrees lived under `.git/`, and Jest skips every
  path containing `/.git/`, so no test ran at all. Fixed by moving worktrees to
  `~/.cache/mandrill/worktrees/` (this would never have shown with `node --test` or `do`).
- **Resumed run: passed every gate** (1263 tests incl. the new ones, type check, eslint,
  prettier, Howler). Acceptance: **15/16**. The one failure, `'--both, -b'` accepted, is a
  behaviour upstream added in the same commit but the feature request did not ask for:
  that form was rejected before, and the request said unsupported forms must stay
  rejected. Mandrill followed the request; the acceptance test borrowed that case from
  upstream's list by mistake.
- **Cost: $2.92** (planning $0.19, the failed first attempt $1.30, the resumed node
  $1.43), 38–41 turns per Capuchin attempt in an 88 KB file; 256 lines added (147 of them
  a new test file) against upstream's 61.

Observations: in trials 1 and 2 every gate passed first time; in trial 3 Macaque was
called once and rightly declined to change code for an environment problem. The tool policy refused one content Grep over
a directory and Capuchin worked around it with `files_with_matches` and Read, as
intended. Three replays are anecdotes, not a measurement.

## The three trials as benchmark tasks (2026-11-17)

The trials above now run from `npm run bench` as replay tasks (`bench/tasks/replay-*`,
see `bench/README.md`), for both systems. Differences from the trials: the bug reports
were rewritten from the upstream commits (the originals were not kept); each run starts
from a snapshot without history; `dual-long`'s acceptance test no longer counts
`'--both, -b'` as required (the mistake noted above), so it has 15 cases.

| task | mode | mandrill | team |
|---|---|---|---|
| `replay-help-groups` | do | ✔ $0.36 · 70 s | ✔ $0.87 · 220 s |
| `replay-inspector-ipv6` | do | ✔ $0.45 · 101 s | ✔ $0.98 · 279 s |
| `replay-dual-long` | plan | ✔ $1.31 · 273 s (1 node, no repair) | ✔ $2.30 · 533 s |

One run each, so anecdotes again; Mandrill was about half the team's cost and time on all three.

**Cost of the "smallest change" rule (ROADMAP #1).** `help-groups` with `do`, after the
rule: $0.52 (the earlier trial), $0.48 and $0.40 (bench, 2 repeats), $0.36 (the run
above) — mean **$0.44**, against **$0.34** for the single run before the rule. Diffs stayed
small: `lib/help.js` +6/−2 (same as upstream) in one run, +10/−4 in another. Not
conclusive: one baseline run, and the bug report text differs from the original.

**Hard tasks (ROADMAP #3), first attempt (2026-11-17): cut short by the plan's 5-hour usage
limit.** Only one run finished: `replay-help-groups-feature` with Mandrill, ✔ passed,
$4.73, 943 s (Silverback planned 2 nodes, both passed without repair; Capuchin $3.64,
Howler $0.76). The team's first run stopped at $0.43 when the limit hit; every later run
failed at the first agent call. These are not results of either system; rerun.

**Hard tasks, rerun (2026-11-18, 1 run each):**

| task | mandrill | team |
|---|---|---|
| `replay-help-groups-feature` (c324ea3) | ✘ $4.99 · 923 s | ✔ $4.81 · 1157 s |
| `replay-option-implies` (d660967) | ✔ $1.51 · 235 s (2 nodes) | ✔ $1.94 · 515 s |

- **The first task where the two differ, and the cause was a Mandrill bug.** Silverback
  planned two nodes: the implementation (writes `lib/`, `typings/`, tests) and, after it, the
  Readme. The implementation node's Howler review was given the user's whole request, which
  it must treat as overriding the node goal, so it blocked the node because the Readme was
  not documented: the next node's part. Macaque was called twice (the first real repair
  record, ROADMAP #4): each time it rightly refused to work around the contract and said
  why, and on the way fixed a second, real problem Howler had raised (`helpOption(true)`
  after `optionsGroup` moved the parent's shared help option too). The node failed after 2
  repairs, the Readme node was blocked. The cut-short run of the day before (also 2 nodes)
  passed; its plan was not kept, so whether it split the work the same way is unknown.
  Fixed in `nodeGoal` (each node's goal now lists the other nodes and says their parts are
  not missing here); not yet re-measured.
- On `option-implies` Mandrill was cheaper (−22%) and faster (−54%); the diffs were of the
  same size (Mandrill +135/−16, the team +142/−8, both without the hidden test file;
  upstream +430/−25 including its tests and examples).

**The crew, on and off (2026-12-25, `replay-help-groups-feature`, 2 runs each, side by side on one
machine).** Model `claude-opus-5-5`, `work.format` set to prettier, only `crew.enabled` differs. $14.37 in all.

| run | hidden tests | final review | cost | time | repairs |
|---|---|---|---|---|---|
| crew 1 | ✔ | failed | $4.79 | 1182 s | 3 |
| crew 2 | ✔ | failed | $3.85 | 923 s | 0 |
| no crew 1 | ✔ | passed | $2.75 | 585 s | 0 |
| no crew 2 | ✔ | passed | $2.98 | 525 s | 0 |

- **No gain in quality was seen, at $4.32 against $2.86 on average.** Most of the gap is the repair node the final
  review asked for in both crew runs. Without that round (its node, and the review after it) the
  means are about $3.20 and $2.86; Mandrill's own calls are about $0.22 of that. The main node cost
  the same: $1.44 and $1.29 with the crew, $1.39 and $1.33 without, no repairs in any.
- **The final reviews differ by severity, not by what they saw.** Howler reported the same real defect
  in all four runs (a subcommand's `helpOption(true)` after `optionsGroup` moves the parent's help
  option too), as major in the crew's final reviews and minor in the others. Howler is not told who
  did the work, so this may be chance; two runs cannot tell. Upstream's own fix has the defect as well.
- Crew run 2 is the only result without the defect: its repair node fixed it. In run 1 the fix was written
  but dropped, because the finding also asked for a test in a file the repair node could not write. The
  repair node now may write what the node owning the file may; not yet seen live.
- Limits: one task, two runs each. A large difference would show, a small one would not.

**Howler's severity, repeated (2026-12-25, $2.78).** The final reviews of crew run 1 and no-crew run 1 were
asked again with the same input, 3 times each: with the two recorded ones, the shared defect was
found in 8 of 8 reviews and called major in 2, one on each side. So the repair round above was
Howler's inconsistency, not the crew's doing. The severity rule went by how plausible a case is;
it now goes by whether a supported use gives a wrong result. Judged with `npm run bench:review`,
targets set before the run: known defects found and blocked 7/7 (that one 5/5, and 2/2 for one in
`fix-csv`'s own reference solution, not known when the rule was written), sound changes passed 6/6, $0.15 a review.
**Good** by the criteria. Five cases are few; add one whenever a verdict turns out wrong.

From here on runs are judged by fixed criteria (`criteria.ts`), not on against off. By them both crew
runs above are **bad**: the hidden tests passed, but the final review failed, and cost ($4.79, $3.85 against
$3.61) and time (1182 s, 923 s against 868 s) were over. The limits were written after these two runs, from the
team baseline's numbers. The causes found are fixed; not yet run again.

**The crew after those fixes (2026-12-25, `replay-help-groups-feature`, 2 runs side by side, $11.32): weak, weak.**

| run | hidden tests | final review | repairs (≤ 1) | cost (≤ $3.61) | time (≤ 868 s) | staffing (≤ 10%) |
|---|---|---|---|---|---|---|
| 3 | ✔ | ✔ | ✘ 2 | ✘ $4.71 | ✘ 1100 s | ✔ 5% |
| 4 | ✔ | ✔ | ✘ 2 | ✘ $6.61 | ✘ 1417 s | ✔ 4% |

- The work is now acceptable: neither result has the shared-help defect, checked by running both. Howler
  blocked it at the first node, and in run 4 the final repair, by the crew agent, passed at the first try.
- What it took is too much, and most of it was avoidable in the plan. Both plans named the defect under risks and
  accepted it, so the first attempt built it and a repair took it out. And plans asked agents, who have
  no shell, to run the Readme's example with node: that check cost run 3 its other repair (and run 1 one).
  Silverback and the plan reviewers now may not accept such a risk or ask for such a check; not yet run again.
- In run 4 the first repair broke a stated constraint (a second repair), and the final review found one more
  real gap. These are the task's own difficulty, not a known Mandrill fault.

**The crew after the planning fix (2026-12-25, same task, 2 runs side by side, $7.38): good, weak.**

| run | hidden tests | final review | repairs (≤ 1) | cost (≤ $3.61) | time (≤ 868 s) | staffing (≤ 10%) |
|---|---|---|---|---|---|---|
| 5 | ✔ | ✔ | ✔ 0 | ✔ $3.07 | ✔ 665 s | ✔ 6% |
| 6 | ✔ | ✔ | ✔ 1 | ✘ $4.31 | ✘ 985 s | ✔ 5% |

- Both plans now carried the behavior that prevents the shared-help defect, with a test, and asked no agent to run
  anything. Every planned node passed at its first attempt.
- Run 6 paid for one final repair round. Its plan decided that `helpOption()` without arguments stays out of the
  group, because the code's own lazy call looks the same; the goal's words cover that call. The plan reviewers let
  it through and the final review blocked it. Decisions may now only settle what the goal leaves open, and
  Orangutan checks each against the goal; not yet run.
- Final repair rounds were not counted as repairs before; they are now. Runs 1, 2, 4 and 6 get one more than
  printed at the time (4, 1, 3, 1); no verdict changes.
- Two runs of one task, the one these fixes were made on: the next check should use another task.

**Another task (2026-12-25, `replay-option-implies`, 2 runs side by side with the crew, $4.05): weak, weak.**
None of the fixes above were made on this task; its limits were set before these runs.

| run | hidden tests | final review | repairs (≤ 1) | cost (≤ $1.46) | time (≤ 386 s) | staffing (≤ 10%) |
|---|---|---|---|---|---|---|
| 7 | ✔ | ✔ | ✔ 0 | ✘ $1.85 | ✔ 323 s | ✔ 9% |
| 8 | ✔ | ✔ | ✔ 1 | ✘ $2.20 | ✔ 312 s | ✘ 15% |

- The work is right in both, and the final review found nothing blocking. Only the cost is too high.
- Both plans split one change into code with tests, and typings with Readme, because the files do not overlap. The
  second node cost $0.26 and $0.42, and an agent to write. One change is now one node, documentation included.
- Run 8 staffed twice: Mandrill's first answer was a stub that assigned nobody. The output schema now refuses that,
  so the same session has to correct it; the reason is shown in the run's output.
- Run 8's repair was for a doc comment that left out points the plan, not the user, had dictated. Plans now leave
  wording to the agent. None of this has been run yet. Planning alone, reviews and staffing included, was $0.67 and
  $0.82, about half the limit, so these fixes may not be enough.
