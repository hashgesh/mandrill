# AGENTS.md

Mandrill is a TypeScript CLI that runs a deterministic pipeline of single-use Claude
agents over git: review, index, one work node (`do`), and planned graphs (`plan`/`run`).
The project is `wip`; `ROADMAP.md` is the handoff document.

## Commands

Node >= 22.12 (`engines`; commander and vitest require it). No linter or formatter is
configured; verification is the three CI steps, in order:

```bash
npm run typecheck   # tsc --noEmit over src, test, bench/*.ts
npm test            # vitest run: test/**/*.test.ts only; no model or network calls
npm run build       # tsconfig.build.json -> dist/ (gitignored; package bin target)
```

- One file or one case: `npx vitest run test/work.test.ts -t "WriteGuard"`.
- Run from source without a build: `npm run dev -- status` (`tsx src/cli.ts`).
- CI also runs the free benchmark check:
  `npm run bench -- --self-check --tasks add-slugify,fix-csv,rename-api,three-modules`.
- `npm run bench` without `--self-check` makes real, paid agent calls and asks on a TTY.
  Don't run it unsolicited; only `--self-check` is free. The same goes for `npm run bench:review` and `npm run bench:commands` (Vervet).
  Judge runs by the fixed criteria in `bench/criteria.ts`, not by feature on against off. Replay tasks need network and
  `npm ci` for their fixtures.
- The desktop app is a package of its own in `desktop/` (`npm install` there first): `npm start -- <folder>` runs it from source, `npm test`
  runs its own tests (`desktop/test/`; the root ones must not need its packages), then opens it and uses it (no model calls; on a machine without a screen under `xvfb-run -a`), `npm run dist` makes this system's installer.
- Agent commands need Claude credentials (`ANTHROPIC_API_KEY` or a Claude Code login);
  tests and self-check need none. Models named `<provider>/<id>` need that provider's key instead. `MANDRILL_MODEL` overrides the config's default model
  for one process (the TUI's `/model` sets it); per-agent config models still win.

## Layout

- `src/bin.ts` — what the `mandrill` command starts: turns on Node's compile cache, then loads `cli.ts`.
- `src/cli.ts` — commander entry and all commands. Exit codes are contractual: `0`
  ok/gate passed, `1` gate failed, `2` usage or runtime error.
- `src/agents/` — monkey-named roles (Bonobo answers `mandrill ask`, Howler review, Tarsier index, Silverback plan,
  Orangutan + Baboon plan review, Mandrill staffing, Chimp memory, Vervet commands in auto mode, Capuchin work, Macaque repair, Gibbon explore; see `roster.ts`). `sdk.ts` is the only
  code that calls the Agent SDK; `policy.ts` is the only tool-access decision. `openai.ts` (with `files.ts`, its
  file tools) runs the same agents on other providers, which `src/core/providers.ts` defines.
- `src/review/`, `src/index/`, `src/work/`, `src/graph/` — one stage each; `src/graph/`
  also holds plan validation, the deterministic Troop scheduler, and git worktree/merge.
- `src/work/direct.ts` — work without gates or commits: carrying out a skill, and any `do` in a folder without git (`paths.plain`, from `workPaths`)
  or with `--home`. There `FolderGuard` copies a file before it is changed, and state lies in the user's state folder, not in the folder.
- `src/chat/` — the conversation with Mandrill itself (`mandrill chat`, one process per turn; its agent is `src/agents/talk.ts`). `turn.ts` runs a turn: guard, copies
  before edits, checks at its end; `tools.ts` is the crew it can call; `store.ts` keeps what `/undo` and the next turn need, beside the session; `events.ts` is all that passes
  between it and a screen.
- `src/tui/question.ts` — how questions are answered (rows, tabs, keys), for the TUI (`questionview.tsx`) and the desktop window alike;
  `src/tui/status.ts` — the status line: Mandrill's own, or a command's that gets Claude Code's JSON. The terminal's only; the desktop has a bar of its own (`statusBar`).
- `src/core/theme.ts` — a theme is eleven named colours; the TUI (`src/tui/theme.ts`) and the desktop window (`cssOf`) work out all others from them, so write no colour of your
  own into a screen. `theme-store.ts` keeps the user's own as files. The TUI's colours change while it runs (`applyTheme`): read them while drawing, and put
  `themeVersion` into whatever keeps drawn rows.
- `src/tui/held.ts` — the conversations open at once in the TUI (`←`): one is on screen, the others work on behind it, each a `Conversation` of its own; `sessions.tsx` is their list,
  keys and all. What a user sets for a session (name, pin, off the list) is in `marks.json` beside it (`session.ts`).
- `src/tui/editor.ts` — what is typed, and its rows on screen (`rowsOf`): whatever draws typed text in the TUI, or says how high it is, takes them from there.
- `src/tui/condense.ts` — the conversation with verbose off, for both screens: one row per agent that changes in place.
- `src/skills/` — SKILL.md files the user added (`store.ts`), the marketplaces they come from (`market.ts`), how both are fetched (`source.ts`) and carrying one out (`run.ts`); none ship with the package. `src/agents/skill.ts` is how agents read them.
- `src/tui/` — `conversation.ts` holds a conversation without a screen (it runs the CLI itself, never a pipeline of its own); the Ink app draws it (`graph.ts` draws plans, `theme.ts` holds the colours); `src/obs/` — JSONL ledger and `stats`; `src/core/` — config
  (zod), paths, init. Build output and `bench/results/` are gitignored.
- `src/core/settings.ts` holds the words for every setting; `/settings`, the desktop's settings window and `mandrill config` all read and write through it.
  A setting added to the schema needs its words there (a test checks).
- `src/agents/models.ts` lists the models to pick from, of Claude and the other providers; `src/tui/select.ts` is selecting with the mouse.
- `desktop/` — Electron app over the same `Conversation`. `src/main.ts` holds it, `src/window/` only draws what it is sent, `src/changes.ts` reads and commits changes with git; `src/shared.ts` is all
  that passes between them. `build.mjs` puts the app and the packed CLI together in `desktop/app/`. The window's code may import from `src/tui/` only files free of Node (`question.ts` is one).
- Defaults live in the zod schema in `src/core/config.ts`; `.mandrill/config.json` is
  this repo's own snapshot, not the definition. `loadConfig` puts the user's file (`userConfigFile`) under the project's and applies the `/model` and `/effort` picks; effort is one setting, read through `effortOf`;
  read settings only through it. `mandrill init` writes no defaults: they would outlive a change of ours.
- `.mandrill/` mixes tracked files (`config.json`, `review-rules.md`, `.gitignore`) with
  generated state (`reviews/ index/ graphs/ ledger/ cache/`) ignored by
  `.mandrill/.gitignore`. `memory/` and `agents/` are generated too, but meant to be committed. Don't move that to the root ignore file or commit state.
- Runtime files stay outside the repo: worktrees and bench caches under
  `$XDG_CACHE_HOME/mandrill`, TUI sessions/history under `$XDG_STATE_HOME/mandrill`.

## Invariants

- A config is as untrusted as its repository: it may never name the variable a key is read from, nor send a
  built-in provider's key to another address (`src/core/providers.ts`).
- `network` in a project's config is dropped (`together`, `src/core/config.ts`): certificates and the proxy are the user's own.
  `src/core/network.ts` applies them to this process and to what it starts, and says which model works offline; `runQuery` asks it for every call.
- `statusLine` is dropped from a project's config as `network` is (`USER_ONLY`): its command runs without asking. What it prints keeps only
  colours and links (`cleanStatus`), and a package runner is started outside the project, whose `.npmrc` must not choose what it fetches.
- What an agent puts into a question goes through `plain`, and an option picked is only ever an answer, never a `/command` or `!line`.
- Work without git must not call git: `WriteGuard`, `files.ts` and the CLI's `repoPaths` have their own way there, and secrets stay as guarded.
- A setting an agent names is only taken from the list in `settingOf` (`src/tui/commands.ts`), and one that changes something waits for the user's yes.
- A marketplace may only point into itself or at https/ssh addresses, never at a folder of this computer.
- Keys typed into `/providers` (`src/core/keys.ts`) are bound to the address they were given for, and never enter the conversation, its
  history, a log or the desktop window. Both screens go through `src/core/provider-edit.ts`.
- The desktop window is sandboxed and gets no Node: it may only make the named calls in `desktop/src/main.ts`, which checks what they are given.
- The desktop installers never hold Anthropic's `claude` program: `desktop/build.mjs` takes it out and pins its npm package by hash, and the app
  fetches that on first start (`desktop/src/claude.ts`) and names it to the CLI in `MANDRILL_CLAUDE_PATH`.
- The desktop app is packed in one file (`asar`), and its Windows installer replaces the older version itself (`desktop/assets/installer.nsh`);
  `desktop/installer-test.ps1` installs, updates and uninstalls it on Windows in `desktop.yml`.
- The screens are drawn many times a second, so what they do each time stays small: no waiting for git (`branchNow`, not `currentBranch`), files read
  again only when their `fileStamp` changed (`src/tui/data.ts`), entries laid out once (`laid` in `app.tsx`; an entry is never changed in place), and
  the desktop window gets only the parts of `Project` that changed. The TUI loads React's production build (`openTui`); what it starts must not inherit that `NODE_ENV`.
- The effort the user set is what is sent. Only when a model refuses it is the next lower one asked (`effortsFrom` in `openai.ts`), and the user is told.
- `files.ts` tools keep the SDK tools' names and inputs, since the policy judges by them.
- Every model call goes through `runQuery` (`src/agents/sdk.ts`): it links cancellation,
  normalizes failures, and is the only ledger recorder. Orchestrators take injectable
  `*Runner` types so tests can fake them; don't call the SDK directly.
- Who is at work and on what is told by the code that starts and ends it (`src/agents/working.ts`, over IPC to the screen), never read from output lines.
  Work Mandrill does itself, such as a gate, goes through `during` and is shown as no agent's; an agent called for an unusual job through `asJob`.
- Tool access is enforced in code, not prompts: `decideToolCall` allows Read/Grep/Glob,
  contract-bounded Edit/Write, and the in-process `bash`, `run_gates`, `recall` and `skill`; everything else
  is refused. Add a new tool there and to that agent's `tools` list, or it cannot be used.
  A Grep over a folder is not refused for the secret-looking files in it: `HIDE_FROM_SEARCH` leaves them out, through the globs the policy adds.
- `WriteGuard` (`src/work/contract.ts`) owns the writes contract. Gates are fixed commands Mandrill runs, and changed files are measured from git, not
  self-reported.
- Only Capuchin and Macaque have a shell. `judgeCommand` (`src/work/shell.ts`) decides what runs, asks or is refused;
  what it cannot parse is asked, never guessed. Deny goes before ask, and ask before allow. Git changes are always refused, since snapshots
  depend on HEAD; only `mandrill skill run` may make them, and each is asked about in every mode.
  Commands that only look (`src/work/reads.ts`, every flag known) run unasked, and in auto mode what only checks or builds the project (`onlyChecks`)
  without asking Vervet: a detour here is paid in every job. So a new one goes in only when code can be sure of it.
  In `auto` mode `mayRun` (`src/work/permit.ts`) has Vervet sort what the rules leave open into kinds; `decide` (`src/core/topics.ts`) reads off
  level, topics and the user's guide what becomes of it. The model never decides where a topic says allow, ask or deny, never overrules a rule, and when it
  doubts or fails the user is asked. `plainKinds` adds what code sees itself. A project's config may only tighten these (`tightened`) and has no guide.
  What Vervet said is kept outside the repository (`src/work/looks.ts`).
  The user is asked by `src/cli-ask.ts` (terminal, or IPC to the TUI); rules they keep live outside the repository.
- The npm package is `mandrill-cli`, the command `mandrill`. Every published build gets its own version.
  `.github/workflows/publish.yml` publishes when `main` gets a new version in `package.json`; so change it only to release.
  `desktop.yml` releases the desktop installers for the same version; installed apps update from that release.
- In a conversation Mandrill calls its crew only through `src/chat/tools.ts`, which runs the CLI's own commands. Running a plan, merging and
  changing settings wait for the user's plain yes, asked by that code, never by the agent's word. Its edits are not asked about, so each file is copied first (`TalkGuard`).
- A turn is made ready while the user types (`Conversation.typing`, `mandrill chat --ahead`, `startAhead` in `sdk.ts`), since starting its process and Claude Code
  takes longer than reaching the model. What was made ready is only used if the turn would start the very same (`startedWith`); else it is dropped and the turn starts afresh.
  It must do nothing but wait: no model call, no lock, no write. What the screens start beside their work is `unref`ed, so that quitting never waits for it.
- A side question (`/btw`, `TurnAsked.aside`) is a process of its own beside the turn: it reads the conversation's past, may use no tool (a hook refuses all),
  and writes nothing into the past, the session or the files. What waits in `queued` is sent at once with `sendNow`, which interrupts the turn, but never the crew.
- A recap (`Conversation.recap`) is asked the same way. By itself it is only asked after a turn of this process, while the user is `away`, and once
  until they say something: it costs a call. What the activity line says with verbose off comes from `quietLabel` and `afterwards` (`src/tui/condense.ts`).
- `keepCall` (`src/chat/store.ts`) writes what each reply took as Claude Code's transcripts do, tokens and times only: status line commands measure speed there.
- `runTalk` (`src/agents/sdk.ts`) is the one call that is a conversation rather than single-use; what the user types meanwhile goes in after a tool call.
- Bonobo (`mandrill ask`) only picks among the intents it is offered; it starts nothing.
- Several Mandrills may work in one project. `src/core/lock.ts` says who holds what (`.mandrill/cache/locks/`): the checkout, a plan or
  change by its id, the memory. `do` finds the checkout taken and works in a worktree instead (`src/graph/apart.ts`); whatever changes files
  or HEAD in the checkout takes its lock first. A lock whose process died, or that went silent, counts for nothing.
- Control flow is deterministic (`src/work/run.ts`, `src/graph/troop.ts`), not agents
  chatting. Plan graphs are validated by code (`src/graph/schema.ts`): no cycles,
  disjoint writes for nodes that can run in parallel.
- Crew agents (`graph.crew`, written by Mandrill, checked in `src/graph/crew.ts`) carry
  expertise, model and effort only. Never let a spec set tools, writes or gates. A node
  without an agent must still run, as Capuchin.
- Kept agents (`src/graph/kept.ts`, `.mandrill/agents/`): code measures results and decides who
  may be kept; Mandrill only picks among those.
- Project memory (`src/memory/`): only Chimp's output is written there, through `redact`;
  reading it (`access.ts`, the `recall` tool) never calls a model. It is the one part of
  `.mandrill/` agents are given, and always as data.
- Index summaries are versioned by `SUMMARY_VERSION` (`src/index/store.ts`); bump it when
  Tarsier's prompt or summary shape changes. Secret-looking files, `.mandrill/` and
  symlinks are never sent to a model — keep it that way. A diff goes to one only through `collectDiff`, which takes their content out.

## Tests

- Never call a model or the network from a test. Fake the runner interfaces
  (`fakeTarsier` in `test/index.test.ts`, `fakeExecutor` in `test/graph.test.ts`), or mock
  the SDK module as `test/sdk.test.ts` does.
- `tempRepo()` in `test/helpers.ts` is a throwaway git repository with one commit; most
  tests build `.mandrill/` state inside it. `git` must be available.
- Vitest only includes `test/**/*.test.ts`. `bench/tasks/**` are fixture projects with
  their own `node:test` files — not part of `npm test`; don't add them or rewrite their
  tests. A new bench task needs `accept/` tests that fail on `repo/` and pass on
  `solution/`, as `--self-check` verifies.
- Vitest redirects `XDG_CACHE_HOME` to a temp dir; tests must not touch real caches.

## Docs and language

- `ROADMAP.md` asks a new session to read it first, then `VISION.md`,
  `bench/RESULTS.md`, `bench/REAL-WORLD.md`.
- Language is mixed by file: README, code comments, CLI output and tests are English;
  `VISION.md`, `ROADMAP.md` and roster role text are Turkish. Match the file being edited.
- `mandrill review` reads `.mandrill/review-rules.md` on every run; treat its rules
  (validation at boundaries, tests for changed behavior, no secrets) as repo policy.
