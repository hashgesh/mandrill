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
