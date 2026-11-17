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
and a reference solution in `solution/`.

## Caution

The baseline runs agents with shell access, in temporary directories. Run the
benchmark in a container or another disposable environment.
