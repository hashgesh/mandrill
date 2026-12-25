# Mandrill benchmark

Measures the claim in [VISION.md](../VISION.md): that contract-based, graph-driven
orchestration does the same work more cheaply and faster than a conversational,
role-based agent team, without doing it worse.

```bash
npm run bench -- --self-check                    # free: proves the hidden tests are right
npm run bench                                    # every task × both systems, asks first
npm run bench -- --tasks fix-csv --repeat 3 --yes
```

Each run writes `bench/results/<time>.json` after every task, and a Markdown report
at the end (`bench/results/` is gitignored).

## How it is fair

- **Same model** for every agent of both systems (`--model`, default `claude-opus-5-5`).
- **Same task text and checks.** Both systems get the task's goal and are told which
  commands must pass.
- **Judged only by hidden acceptance tests** (`tasks/<id>/accept/`), copied in after
  the run. Neither system sees them. `--self-check` shows they fail on the fixture
  and pass with the reference solution (`tasks/<id>/solution/`).
- **Cost and tokens from one ledger.** Every agent call of both systems goes through
  the same SDK wrapper and lands in the same ledger; token counts include subagents.
- **Fresh repository per run**, one run at a time.

## Systems

- **mandrill** — `mandrill init`, then `plan` and `run`, with the task's checks as the
  project's gates: Silverback plans, Troop schedules, Capuchin works each node in its
  own worktree under a writes contract, gates (commands, then Howler) check it,
  Macaque repairs. No agent has a shell. The plan branch is checked out for judging.
- **team** — the baseline: a role-based team in the style most agent-team tools use.
  An LLM lead delegates through the Agent tool to planner, developer and reviewer
  subagents; all share the working tree, the developer and reviewer have a shell,
  and the team decides itself when it is done. This is Mandrill's own implementation
  of the pattern, not a particular product.

## Tasks

| id | kind | what it tests |
|---|---|---|
| `add-slugify` | single change | one function with exact edge cases |
| `three-modules` | parallelizable | two independent modules plus an index over them |
| `rename-api` | multi-file refactor | rename an API at every call site, keep a deprecated alias |
| `fix-csv` | debugging | find and fix three reported parser bugs, with regression tests |

A task is a directory with `task.json` (`id`, `title`, `goal`, `gates`, `accept`,
`tags`, `timeoutSec`), the starting repository in `repo/`, hidden tests in `accept/`
and a reference solution in `solution/`. `mode` picks how Mandrill runs it: `plan`
(default: `plan` + `run`) or `do` (one node with the task's `writes`).

### Replay tasks

Real fixes from other projects, replayed from the commit before the fix (see
[REAL-WORLD.md](REAL-WORLD.md)). Instead of `repo/` and `solution/`, `task.json` has
`replay`: `repo` (URL), `fix` (commit), `acceptFrom` (test files taken from the fix as
hidden tests), `setup` (run once, e.g. `npm ci`) and `shareDirs` (linked into every
run, e.g. `node_modules`). The clone is cached per task in
`~/.cache/mandrill/bench-repos/<id>/`; each run starts from a snapshot without the
history, so the fix is not one `git log` away. The fix is the reference solution.

| id | mode | upstream |
|---|---|---|
| `replay-help-groups` | do | commander.js `46c6f6b`, help option keeps its group |
| `replay-inspector-ipv6` | do | commander.js `6320660`, inspector port for IPv6 hosts (88 KB file) |
| `replay-dual-long` | plan | commander.js `8263b7f`, two long flags (7 files) |
| `replay-help-groups-feature` | plan | commander.js `c324ea3`, help groups (556 lines upstream, hard) |
| `replay-option-implies` | plan | commander.js `d660967`, `Option.implies()` (430 lines upstream, hard) |

These need the network and a few minutes of `npm ci` on first use. `bench/replay.sh`
remains for one-off trials of other fixes.

## What counts as good

Every run gets a verdict from fixed criteria, in the output and the report ([criteria.ts](criteria.ts)):

| criterion | target | if missed |
|---|---|---|
| hidden tests | passed | bad |
| final review (`plan` runs) | passed | bad |
| repairs in the whole run, final repair rounds included | ≤ 1 | weak |
| cost, time | the task's `limits` | weak |
| Mandrill's own calls | ≤ 10% of the cost | weak |

`limits` in `task.json` are three quarters of what the role-based team needed when it was measured; tasks
without that measurement have none. Set a number before the run it judges, and never move one to
make a finished run pass.

`npm run bench:review -- --yes` (paid, about $0.15 a review) judges Howler alone on changes whose right
verdict is known, `reviews/<id>/`: `change.patch` on a task's starting point, and in `case.json` the
known `defect`, or null for a sound change. Targets: at least 90% of known defects found, 90% of them
blocked, 90% of sound changes passed (otherwise bad), at most $0.30 a review. It exits 1 unless the verdict is good.

## Caution

The baseline runs agents with shell access, in temporary directories. Run the
benchmark in a container or another disposable environment.

## Variants

`--config '<json>'` is merged over Mandrill's config in every run, e.g. a cheaper
model for one agent: `--config '{"review":{"model":"claude-haiku-5-5"}}'`.
`--index` makes Mandrill index each repository with Tarsier before planning, so
its cost and the repository map are part of the run. The report names the variant.
