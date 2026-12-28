# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Commands, layout, invariants and test rules are in AGENTS.md; edit them there, not here.

@AGENTS.md

## How a run flows

- **A conversation** (`src/chat/turn.ts`): plain text in the TUI or the desktop app starts `mandrill chat` (`Conversation.talkTo`), one process per turn over an IPC
  channel. Mandrill works in the user's own folder and calls the stages below as tools; at the end of the turn code runs `work.gates` if files changed.
- **`plan`** (`src/graph/plan.ts`): Silverback drafts a graph, `validateGraph` checks it, then
  Orangutan (against the goal) and Baboon (against the repo) review it; Silverback revises for
  up to `plan.reviewRounds` rounds. Nothing is saved as a plan until the user accepts it.
- **Staffing** (`src/graph/crew.ts`): after that review Mandrill (`src/agents/mandrill.ts`) writes an
  agent for each work node into `graph.crew`; `runWork` adds its expertise to Capuchin's and
  Macaque's prompts. Nodes grafted on by an explore node are staffed mid-run.
- **`run`** (`src/graph/execute.ts`): `runTroop` (`troop.ts`) only schedules; `execute.ts`
  supplies the executor. Each work node is a `runWork` call, the same code as `mandrill do`, in
  its own worktree branched from `mandrill/<plan>`; a passed node is committed and merged back
  there. The user's checkout is never touched.
- **One node** (`src/work/run.ts`): Capuchin edits and may run commands (`shell.ts`), then gates run in order (writes contract,
  commands, Howler; `work.format` runs on its files after the contract check); Macaque repairs failures up to `work.maxRepairs` times.
- **Explore nodes**: Gibbon proposes new nodes mid-run; `applyExpansion` (`expand.ts`)
  validates them and grafts them onto the graph.
- **Final review**: after all nodes pass, Howler reviews the whole branch against the goal. A
  failure adds a `final-review-fixes` node and reviews again, up to `run.finalRepairs` times. So
  "all nodes passed" does not mean the plan is done: check `state.finalReview` too. What did not block
  (agents' notes, minor findings) is listed after the run by `openPoints` (`src/graph/open.ts`).
- **Stuck nodes and kept agents**: when a node's repairs run out, `tryNode` (`execute.ts`) asks Mandrill
  for another agent and starts the node again, `crew.rescues` times; the earlier try's record becomes
  `run-<n>.json`. After `run`, `updateKept` (`src/graph/kept.ts`) saves the agents worth keeping.
- **Description** (`src/memory/describe.ts`): `mandrill describe` has Chimp read the repository and write
  `DESCRIPTION.md`; `memoryAccess` puts it first in what planners get.
- **Memory** (`src/memory/`): after `do` and `run` the CLI calls `remember`, where Chimp writes a
  note and `PROJECT.md`; `memoryAccess` feeds both to planners, Mandrill and workers.
- Rerunning a plan keeps passed nodes and resets the rest (`resetForRun`).
