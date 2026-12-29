<div align="center">
  <img src="assets/banner.jpg" alt="mandrill — powerful CLI companion for developers" width="100%"/>
</div>

Powerful CLI companion for developers — automate · streamline · boost productivity.

## Quick start

Needs Node 22.12 or later and git.

```bash
npm install -g mandrill-cli       # the command is mandrill
mandrill update                   # later: the latest version (/update in the TUI, which says when there is one)
```

`mandrill update` installs over the copy you run, wherever npm put it. The TUI asks npm for the latest
version at most once a day; `NO_UPDATE_NOTIFIER=1` turns that off. From source: `npm install && npm run build`,
then `npx mandrill`.

```bash
npx mandrill init                 # optional: .mandrill/config.json and review-rules.md, to fill in; overwrites nothing
npx mandrill describe             # Chimp reads the code and writes what the project is; add your own words after it
npx mandrill index --dry-run      # what Tarsier would summarize (no model calls)
npx mandrill index                # Tarsier summarizes new/changed files into .mandrill/index/
npx mandrill review               # Howler reviews your uncommitted changes (uses the index map)
npx mandrill review --staged      # only staged changes
npx mandrill review --base main   # commits on HEAD since it left main
npx mandrill review --patch x.diff --json
npx mandrill review --no-index    # review without the repository map
npx mandrill do "add input validation to parseConfig" -w "src/**" -w "test/**" -g "npm test"
                                  # Capuchin implements, gates check, Macaque repairs failures
npx mandrill plan "add rate limiting to the API"   # Silverback plans a graph of nodes
npx mandrill run --yes            # Troop runs the newest plan; result on branch mandrill/<plan>
npx mandrill status [plan]        # plans, or one plan's node states
npx mandrill                      # the TUI: talk with Mandrill; live plan graph, /commands (/model picks the model), !shell, ctrl+o or /verbose for every tool call, /status for a panel with the setup, settings, usage and plan
npx mandrill ask "how does the cache work?"        # Bonobo answers from the code, or names the command for the job
npx mandrill chat "rename the flag to --quiet"     # one turn of that conversation, without a screen
npx mandrill -c                   # the TUI, continuing the last conversation here (/resume picks any)
npx mandrill stats [--since 7d] [--plan <id>]      # cost, tokens, gate and repair rates
npx mandrill agents               # the agent roster
```

In the TUI, selecting text with the mouse copies it. On Windows that needs Node 22.17 or later (or 24.2); with an older one the
terminal selects by itself, and the wheel does not scroll. `npm uninstall -g mandrill-cli` removes the command; close Mandrill first.

### Talking with Mandrill

Type what you want, in the TUI or the desktop app. Mandrill is one agent that keeps the whole conversation: it answers,
reads, changes files in your folder and runs commands, much as Claude Code and OpenCode do.

- The answer appears as it is written, a changed file as a diff, a command with its output (ctrl+o shows all of it).
- Type while it works to steer it: it reads that after its next step. Until then the message is grey, with `Queued` under it: `ctrl+enter`, or `ctrl+x ctrl+s` where
  the terminal does not tell it from enter, stops what it is at and sends it now, and `↑` on an empty line takes it back to edit. While `/plan`, `/do` or `/run` is at work
  it waits for the end; what you say while a plan is made goes into the plan. `esc` stops it; what it did stays,
  and it remembers.
- `/btw <question>` asks something beside the work, also while it goes on. The answer comes from what was said and seen so far, without tools,
  and neither it nor the question enters the conversation. `/btw` alone shows the last answer again.
- A turn of five seconds or more ends with how long it took (`Baked for 1m 6s`). When you come back after three minutes away, a recap of a line or two says where
  things stand, from your third message on, and once until you say something again. `chat.recap` turns that off; `/recap` asks for one at any time. The terminal has to say when its window is looked at, as most do.
- It asks before a command it does not know, by the rules under "Commands agents run", and about every git command that changes
  something. It does not ask before editing a file: `/undo` takes back your last message, the files edited for it and
  what was said since, and puts the message back into the input. What commands or the crew changed stays.
- After changes the project's checks (`work.gates`) run by themselves; what fails goes back to Mandrill to repair, `work.maxRepairs` times.
- `shift+tab`, or `tab` on an empty line, is plan mode: it looks and proposes, and changes nothing.
- It reads `CLAUDE.md` (with its `@imports`) and `AGENTS.md`, and your own `~/.claude/CLAUDE.md`. `/compact` sums the conversation up when it
  has grown long, `!command` runs one of yours and lets Mandrill see its output, `/clear` starts anew, `/resume` goes back to an earlier one.
- `/theme` shows the colours to choose from (Mandrill, Dracula, Nord, Catppuccin, Gruvbox, Tokyo Night and light ones), each on the whole screen as you move
  through them; `e` makes your own from one. It holds for the terminal and the desktop app (Settings, Look). Your own are files in
  `~/.config/mandrill/themes/`, to give to others; `/theme add <file>` takes one in. A terminal keeps its own background.
- Several conversations at once: in the terminal, `←` on an empty prompt lists those of this folder, the ones that need you first. `enter` opens one,
  `space` looks at it and lets you answer from there, and what you type starts a new one beside the others. `ctrl+x` stops one, `?` shows
  all keys. They go on working behind the one you look at, and stop when you quit. Only one changes your checkout at a time; the others are pointed to a worktree.
- It has a crew and calls on it when the work is worth it, or when you say so: a plan from Silverback, a single checked change from Capuchin,
  a review from Howler. Running a plan, merging a branch and changing Mandrill's settings always wait for your yes.
- When something is open it asks, as Claude Code does: numbered answers with what each means, a row for an answer of your own, several
  questions on tabs with a look over them before they are sent. A number, `↑↓` and `enter`, or just typing answers; `space` ticks where
  several may be picked; `esc` stops. Silverback's questions before a plan and every yes or no look the same.
- With verbose off (`ctrl+o` switches) what an agent reads, searches and runs is one row that changes in place, as in Claude Code:
  "Reading 3 files…" with the file under it, then "Read 3 files".
- While nothing is written yet, the line above the input says what Mandrill is at: waiting for the model, thinking, writing a file. What it thinks
  shows in grey, for models that show it; with verbose on all of it.
- `chat.model` in the settings is its own.
- `/effort` sets how much all agents think: `low`, `medium`, `high`, `xhigh`, `max`, or `auto`, which is `high`, or what Mandrill chooses for an
  agent it writes for a plan. More is slower and costs more. Notes, summaries of files and `mandrill ask` always stay at `low`.
  When a model does not take the level that is set, the next lower one is asked, and Mandrill says so.

### Status line

In the terminal, the line under the input shows the model, the branch, how full the context is, how fast the model wrote in the last turn (waiting for
it included), what the conversation cost and the lines it changed.
A command of yours can print it instead: it gets the JSON that Claude Code gives its `statusLine` command, so what is made for that works here.

- `/statusline ccstatusline` uses [ccstatusline](https://github.com/sirmalloc/ccstatusline); run `npx -y ccstatusline@latest` in a terminal to choose what it shows.
- `/statusline claude` takes the one set in Claude Code, `/statusline <command>` any other; `/statusline default`, `off` and `on` do as they say.
- `statusLine.padding` and `statusLine.refreshInterval` in the settings are as in Claude Code. A project can never set any of this: the command runs without asking.
- The status line is the terminal's. The desktop app has a status bar of its own, with the branch, the context, the speed, the cost and the changed lines.
- The speed that ccstatusline shows is read from a transcript. Of other providers' models Mandrill keeps one in its form, with what each reply took and no text.
- What a command cannot know stays empty, such as how much another provider's model can hold.

### Settings

Mandrill's defaults, then yours for every project in `~/.config/mandrill/config.json` (on Windows too, under your user folder), then the project's in
`.mandrill/config.json`: each file sets only what it changes. The CLI, the TUI and the desktop app all read them this way.
A project's value that equals Mandrill's default counts as not set, since `mandrill init` used to write all of them out.
What a project says never loosens your own `work.shell` mode and refusals, nor redirects a provider of yours.
`/model` keeps its pick for the project it was made in, for the plain CLI as well, and makes it your default for projects that choose none.
`/effort` holds for all your projects, also over what a project's file says in the project it was typed in.

`/settings` shows every one of them, for you or for the project: a screen in the TUI, a window of its own in the desktop app
(also ctrl+, or `Settings` in the corner). `mandrill config` does the same on the command line:

```bash
mandrill config                                # all of them, and who set what
mandrill config work.gates "npm test" "npm run lint" --project
mandrill config work.gates --unset --project
```

### Certificates, proxy and working offline

Under `Connection` in the settings, or as `network` in your own config. A project's config cannot set these, since whoever picks
the certificates and the proxy can read what is sent.

- `caFile`: a PEM file of certificates to trust besides the usual ones, as a company's network may need.
  `systemCertificates` also trusts what your computer's own store trusts (Node 22.19 or later). Both reach Claude Code, other providers, npm and
  git; Git for Windows goes by Windows' own store instead, unless it is set to use OpenSSL.
- `proxy`: e.g. `http://proxy.example.com:8080`. For providers other than Claude it needs Node 22.21 or later. One with a password
  goes into `HTTPS_PROXY` in your environment, not into a file.
- `offlineModel`: a model on your computer or network, such as `ollama/qwen3-coder`. When the internet does not answer, it does the
  work of every agent, and Mandrill says so. Without one, work simply needs a connection.
- `mode`: `offline` never tries the internet: no updates, no downloads, no models that are not at hand. `online` never goes over to
  the offline model. Commands you allow agents to run still use the network if they can.

`Try the connection` in that window (ctrl+t in the TUI) says whether the model in use can be reached this way.

### Without a project

Mandrill also works in a folder that is no git repository, to set up or configure things: open your home folder, or
`Set something up, without a project` in the desktop app. There Capuchin does the work directly: no plans, checks, commits or
review. Commands are put to you by the same rules, and each file it edits is copied first (it says where to), since git cannot bring it
back. What commands change is not copied.

In a project, plain words such as "install Docker" do the same in your home folder, apart from the project; `/setup <task>` and
`mandrill do --home "<task>"` say it outright.

### Desktop app

The same conversation in a window: plans as a live graph beside it, commands agents want to run as a question with
buttons, earlier conversations in the sidebar. What changed is shown file by file and can be committed there; a finished plan has
buttons for its changes and its merge. While its window is in the background it notifies you when an agent asks or the work ends. Files dropped on it are mentioned. It shares conversations, settings and plans with the TUI, and needs git and the same
credentials. From source:

```bash
npm install && cd desktop && npm install
npm start -- ~/code/my-project    # or without a folder, to pick one
npm run dist                      # an installer for this system, in desktop/release/
```

Installers for macOS (Apple silicon), Windows and Linux are on the releases page, made by the Desktop workflow for each new
version. The installed app looks there for a newer one, fetches it, and offers a restart; quitting installs it too. An unsigned
macOS app cannot replace itself, so it only shows where the new version is. So does any app where a version did not install the first time.

On Windows the installer is `Mandrill-Setup-<version>`: run it once, then start Mandrill from the Start menu. Settings, Apps
uninstalls it, with Claude Code and what it downloaded; conversations and settings, which the TUI shares, stay in `.local` and `.config` in your user folder.

Claude Code, which the agents run on, is not in the installer: the app gets it from npm when it first starts, checks it against
the hash fixed when the installer was made, and keeps it in its own folder. A new version of the app gets it again only when it
needs a newer one. Models of other providers work without it.

**Signing.** Without credentials the installers are unsigned, and macOS and Windows warn before the first start. The workflow
signs once these are set in the repository (Settings, Secrets and variables, Actions); part of a set fails the build:

| System | Secrets | Variables |
|---|---|---|
| macOS: a Developer ID Application certificate and an App Store Connect API key | `MAC_CERTIFICATE` (the `.p12` in base64), `MAC_CERTIFICATE_PASSWORD`, `APPLE_API_KEY` (the `.p8` file's text), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | |
| Windows, with Azure Artifact Signing | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | `AZURE_SIGN_ENDPOINT`, `AZURE_SIGN_ACCOUNT`, `AZURE_SIGN_PROFILE`, `WIN_PUBLISHER_NAME` |
| Windows, with a certificate file | `WIN_CERTIFICATE` (the `.pfx` in base64), `WIN_CERTIFICATE_PASSWORD` | `WIN_PUBLISHER_NAME` |

`WIN_PUBLISHER_NAME` is the name in the certificate, exactly: installed apps then refuse an update signed by anyone else.

`mandrill review` exits `0` when the gate passes, `1` when a finding at or above
`--fail-on` (default `major`) is reported, and `2` on errors. Agents run on Claude unless
you choose [another provider](#model-providers); Claude needs credentials as the Claude
Agent SDK expects them (`ANTHROPIC_API_KEY` or a Claude Code login).

The index is incremental: a file is summarized again only when its content, the
model or the summary format changes, and progress is saved after every batch.
Secret-looking files (`.env*`, keys, `.npmrc`, …) and symlinks are never sent to the model.

`mandrill do` runs one work node: Capuchin makes the change, then the gates run in
order (the writes contract, each `-g` command, then Howler), and Macaque repairs
failures up to `work.maxRepairs` times. It needs a clean working tree (or
`--allow-dirty`), leaves the result uncommitted, and records every step in
`.mandrill/graphs/<run>/run.json`. Exit codes: `0` passed, `1` gates failed, `2` error.
`work.format` holds formatter commands, e.g. `["npx prettier --write --ignore-unknown {files}"]`:
Mandrill runs them on the files the agent changed, before the gates, so formatting
does not cost a repair.

Mandrill can be open more than once in a project: terminals, the TUI, the desktop app. While one `do` changes files in the
checkout, the next one works in a worktree, from your last commit, and commits its change on a branch `mandrill/<id>`;
`mandrill merge <id>` brings it into yours, `mandrill do --on <id> "…"` goes on with it, and `mandrill status` lists those
waiting. `mandrill do --worktree` works that way from the start. The worktree gets your `node_modules`, unless
`run.shareDirs` or `run.setup` say what it needs. Only what has to happen in the checkout itself waits its turn and says so:
merging, running a skill, going on from uncommitted changes, and running one plan twice.

A single tool policy, enforced on every call, limits reads
to the repository (no secrets, no `.git/`) and writes to the `-w` contract.
With `work.agentGateRuns` above 0, Capuchin and Macaque get one more tool,
`run_gates`: it runs the node's own command gates (never a command the agent
chooses), at most that many times per agent session. With `work.contextBytes` above
0, a plan node's `reads` files go into Capuchin's prompt up front, up to that many
bytes; `mandrill do -r <glob>` does the same for a single run. Files are packed by
glob specificity, not alphabetically, and large files and secrets are only named,
never included.

### Commands agents run

Capuchin and Macaque have a shell and ask as Claude Code does. The gate commands and plain reads (`git diff`,
`tail`, …) run at once; for anything else you are shown the command and answer yes, yes from now on
(`npm run lint *`, for this project), or no and what to do instead. In a plan, nodes ask one at a time and the
others go on. Where nobody can be asked (a pipe, CI) such a command is not run.

```json
{ "work": { "shell": { "mode": "ask", "allow": ["npm run lint *"], "deny": ["npm publish *"], "timeoutSec": 300 } } }
```

- Three lists of rules: `deny` goes before `ask`, and `ask` before `allow`. A denied command never runs; one under `ask`
  is always put to you, whatever else allows it. `/permissions` (or `mandrill permissions`) shows and changes yours for
  this project: `/permissions allow npm run lint *`, `/permissions deny npm publish *`, `/permissions mode auto`.
- `"auto"` as the mode has Vervet, a small agent call, sort each command no rule settles into topics. Your settings then say
  what becomes of it, below. It cannot overrule a rule, and it can be wrong: put what must never run under `deny`. `/permissions model <model>` gives it a model of its own for this project, `work.shell.model`
  in your config for all of them; a small, fast one will do.
- `/permissions level` says how much runs unasked in auto mode, and `/permissions topic internet allow` sets one topic by itself:

  | Topic | strict | balanced (usual) | relaxed |
  |---|---|---|---|
  | `edit`: changing files in the project | allow | allow | allow |
  | `build`: tests, builds, running it | Vervet | allow | allow |
  | `packages`: declared / new ones | ask | allow / ask | allow |
  | `delete`: build output / the rest | ask | allow / ask | allow / Vervet |
  | `internet` | deny | ask | Vervet |
  | `services`: Docker, databases, migrations | ask | ask | Vervet |
  | `deploy`: publishing, messages to others | deny | ask | ask |
  | `system`: outside the project | deny | ask | ask |

  Reading runs always. Keys and passwords, git changes and plainly harmful commands (`curl … | sh`) are refused at every level.
  "Vervet" means it decides itself. Of several topics the strictest counts, and what Vervet cannot tell, or what you
  asked for yourself but is refused, is put to you.
- `/permissions guide services: docker compose up is fine` adds your own words on a topic, which go before the table. A project's config
  can make level and topics stricter, never looser, and has no such words.
- When you are asked, you can also allow the whole topic for this project (not deleting, publishing or the system). The same command is not
  looked at twice in a conversation. `/permissions recent` shows what ran, was asked about or refused, and why.
- `"allow"` as the mode runs every command that is not denied without asking, `"off"` gives no shell. `npm test` in a list is that
  command only; `npm test *` takes any arguments. In a line with `&&`, `;` or `|` every part must be allowed.
- What you allow from now on is kept outside the repository; `/config` in the TUI shows it and the file it is in.
- Never run, whatever is allowed: `sudo`, git commands that change anything, commands that name a secret-looking file.
- Commands get your environment without variables named like keys, tokens or passwords.
- The writes contract still holds: a file a command changes outside it fails the task unless the agent undoes it.
- This is not a sandbox. A command you allow can do what you can, including read files and use the network.

### Skills

A skill is a `SKILL.md` that says how some kind of work is done, as Claude Code and OpenCode have them. None come with
Mandrill; add those of a repository, a Claude Code plugin or a folder:

```bash
mandrill skill add hashgesh/skill-hive   # or /skills add … in the TUI and the desktop app
mandrill skill list                      # also: update, remove
mandrill skill run conventional-commit "commit what I changed"
```

- In a conversation, say it: "add the skills of hashgesh/skill-hive". Mandrill shows you the command and runs it when you say yes.
- Marketplaces work as in Claude Code: a repository, the address of a `marketplace.json`, or a folder on your computer.

  ```bash
  mandrill skill marketplace add anthropics/skills   # or ./my-marketplace; add #branch to an address for another branch
  mandrill skill marketplace                         # what each has; also: update, remove
  mandrill skill install document-skills@anthropic-agent-skills
  ```

  In the TUI and the desktop app: `/skills marketplace add …` and `/skills install `, which lists them (`/plugin` works too).
  Plugins given as npm packages are not supported.
- They are kept for you in every project, or with `--project` in `.mandrill/skills/` for everyone who works on this one.
- Capuchin and Macaque see which skills there are and read the one that fits their task. `/skill` has Mandrill carry one
  out, and plain words do too ("commit these changes"). Then every command that changes git is put to you, in any mode.
- Of a plugin only its skills are used, never its hooks, servers or commands. A skill is instructions to an agent, so add
  only those you trust. `"skills": { "off": ["code-quality"] }` in the config leaves some out, `"enabled": false` all.

### Plans

`mandrill plan` asks Silverback (read-only) for a decision-complete plan: a brief
(TL;DR, scope, what it must not do, the decisions taken, risks, success criteria)
and a graph of work nodes, each with its own goal, `dependsOn`, `writes`,
acceptance checks and gates. The graph is checked by code (no cycles, no parallel
nodes writing the same files), then two read-only reviewers check the plan:
Orangutan against the goal (gaps, contradictions, unasked-for work) and Baboon
against the repository (the files it names exist, each node can be started from
its goal, the checks can run). Silverback fixes what they reject, for up to
`plan.reviewRounds` rounds (default 3). The plan is written only when you say so,
under the name Silverback gave it: `.mandrill/graphs/<name>/graph.json` and
`plan.md` (`--yes` writes without asking; `--save <name>` writes a kept draft).
In the TUI just say what you want built, or `/plan` it yourself. For `/plan`, Silverback first interviews you in up to three rounds of questions,
then shows a brief to approve before it plans. `mandrill run` hands it to Troop, a deterministic
scheduler: each node runs as a `mandrill do` in its own git worktree (kept outside
the repository, under `~/.cache/mandrill/worktrees/`), branched from the plan branch so it sees its dependencies' work;
independent nodes run in parallel (`run.concurrency`); a passed node is committed
and merged into `mandrill/<plan>`. Your checkout is never touched. If a node fails,
the nodes behind it are blocked; fix the cause and `mandrill run <plan>` again to
continue where it stopped. After every node passes, Howler reviews the whole plan
branch against the original goal (`run.finalReview`, on by default). If it fails,
Troop adds a `final-review-fixes` node whose goal is the blocking findings and whose
writes are the files they name, runs it like any node (Capuchin, its gates, Macaque),
and reviews again, `run.finalRepairs` times (default 1). If the review still fails,
the branch is left intact, the run exits 1, and `mandrill run <plan>` tries again.
A node's own review never blocks it on a finding in a file outside its writes: no
repair there could reach it, and the final review sees the whole change.
That review also gets the commands that passed and the agents' notes, to look where no
command did; notes and findings that did not block are listed when the run ends (`do` lists its
review's findings the same way).

Once the plan is reviewed, Mandrill, the advisor agent, gives each work node an
agent: it writes specialists for the kinds of work in the plan (expertise, effort,
and a model from `crew.models`, by default none but the project's) and you approve
them with the plan. The specialist does its node and its repairs. It gets expertise
only: the tool policy, the writes contract and the gates are the same for every
agent. Nodes an explore node adds are staffed the same way while the plan runs. If
Mandrill fails to staff a node, or with `crew.enabled` false, Capuchin and Macaque
do the work.

When a node still fails after its repairs, Mandrill looks at what went wrong. If a
different agent would help, the node is tried again from a clean copy with one
(`crew.rescues`, default once); if not, the node fails with the diagnosis. After a run
that passed, Mandrill chooses which of its agents the project keeps, in
`.mandrill/agents/` (up to `crew.maxKept`, meant to be committed): only agents whose
every node passed are offered, their results are measured from the run records, and
later plans are staffed from them first. An agent that starts failing can be retired.
`mandrill agents` lists them with their results.

When part of the work can only be known later (which callers to migrate, which
functions an earlier node chose to write), Silverback adds an *explore* node.
Troop runs it with Gibbon, a read-only agent that looks at the plan branch as
built so far and proposes work nodes; code checks them (ids, dependencies, writes,
`explore.maxNewNodes`, `explore.maxTotalNodes`, `explore.maxDepth`) and grafts them
onto the graph. Nodes that depended on the explore node also wait for the new ones.

Use `run.setup` (e.g. `["npm ci"]`) or `run.shareDirs`
(e.g. `["node_modules"]`) so gate commands work in fresh worktrees.

After every `mandrill do` and `mandrill run`, passed or failed, Chimp records the
work in the project memory, `.mandrill/memory/`: a note (what was done and why,
decisions, what did not work, what is open) and `PROJECT.md`, one page on where the
project stands. Commit it to share it; it is public where the repository is.
`mandrill describe ["what it should say"]` (`/describe` in the TUI) adds `DESCRIPTION.md`: what the
project is, how it is built, its commands and rules, read from the code and from what you say about it.
Run it again when the project has changed; it keeps what you wrote or edited there.
Later work starts from it: Silverback and Mandrill get both pages, the open plans,
newer commits and related notes, workers get the notes on their files, and all of
them can search it with the `recall` tool. Reading is code, not a model call, and a
note whose files have changed since says so. `mandrill memory [words]` shows it to
you. `memory.enabled` false turns it off.

Every agent call, gate and run is appended to a ledger, `.mandrill/ledger/<YYYY-MM>.jsonl`,
tagged with the command, run, plan and node it belongs to. `mandrill stats` reads it:
cost and tokens per agent and command, cache hit rate, how often work passes on the
first try, how often Macaque is needed and how often its repairs get work through,
which gates fail and how long they take, and why runs did not pass.

### User notes

Keep short, shared notes alongside Chimp's automatic history. No model call is needed.

```bash
mandrill memory add decision "Use Prisma for new queries" --source ADR-3
mandrill memory list
mandrill memory search prisma
mandrill memory edit <id> "Use Prisma for application queries only"
mandrill memory forget <id>
```

Categories are `architecture`, `decision`, `convention`, `mistake`, `preference` and `solution`.
The id printed on add identifies a file in `.mandrill/memory/facts/`. Commit it to share it.
Entries include the source and last edit date. Review them when project decisions change.
Up to five entries are included as data in project context and recall, within the memory limit.
Never store secrets. Forget removes the current file only, leaving Git history and earlier conversations intact.
Use `mandrill memory <words>` to search across automatic and user notes.

### Smart routing

Set optional ordered model pools in `.mandrill/config.json`. Use names from `mandrill models` that
you trust with project data. For example, with these models installed locally:

```json
{
  "routing": {
    "index": ["ollama/qwen3:8b"],
    "docs": ["ollama/qwen3:8b"],
    "work": ["ollama/qwen3:32b", "ollama/qwen3:14b"],
    "complex": ["ollama/qwen3:32b"],
    "review": ["ollama/qwen3:14b"]
  }
}
```

Run `mandrill route "update README"` to preview model choices without calling a provider.
Pools apply to CLI index, ask, review, plan, work and memory roles. A configured role model
wins. For `mandrill do`, documentation and typo keywords prefer `docs`, and migration,
architecture, authentication and refactoring keywords prefer `complex` (higher priority).
Both fall back to `work` and then the default model. Use `mandrill do "update README" --model auto`
to override a worker pin for one task, or pass an explicit worker model. Plan nodes with assigned
models keep their assignments. Chat and shell permission checks keep their own models.

The first candidate wins until at least two have three samples each in this project's ledger.
Among those with enough history, compare the latest 30 samples per model for the role by
success rate, then mean call cost (unknown prices rank last), then mean duration.
Workers use completed job outcomes including gates. Other roles use call success, which does
not measure answer quality. History is shared across task categories within a role.
The selected model goes through the usual provider and offline checks.

## Model providers

Any agent can run on another provider's model: name it `<provider>/<model id>` wherever a
model is set (`model`, `review.model`, `work.model`, `crew.models`, `MANDRILL_MODEL`, `/model`).
Any other name is a Claude model. Providers can be mixed, for example a local model for the index:

```json
{ "model": "openrouter/<model id>", "index": { "model": "ollama/<model id>" } }
```

| provider | key | API |
|---|---|---|
| `openai` | `OPENAI_API_KEY` | Responses |
| `openrouter` | `OPENROUTER_API_KEY` | Chat Completions |
| `gemini` | `GEMINI_API_KEY` | Chat Completions |
| `deepseek` | `DEEPSEEK_API_KEY` | Chat Completions |
| `ollama` | none | Chat Completions, `localhost:11434` |

`/providers` in the TUI and the desktop app adds a provider, takes its key and tries whether it answers. The key is kept in
`~/.config/mandrill/keys.json`, readable by you only and not encrypted, and is sent only to the address it was given for; a key in
the environment goes first. `mandrill providers` shows them and whether their keys are set; `mandrill models <provider>`
lists a provider's models, and without a name those of Claude and every provider that can be reached, as `/model` does. Add any other OpenAI-compatible endpoint (vLLM, LM Studio, a company
gateway) in the config:

```json
{ "providers": { "corp": { "baseUrl": "https://llm.corp.example/v1", "prices": { "<model id>": { "input": 1, "output": 4, "cacheRead": 0.1 } } } } }
```

- Its key is the one given in `/providers`, or read from `MANDRILL_CORP_API_KEY`; `"key": false` if it needs none. A config, which
  comes with the repository, cannot name another variable or redirect a built-in provider's key.
  `"api": "responses"` picks the other format.
- `prices` are USD per million tokens. OpenRouter reports its costs itself. For other paid models
  without a price, cost counts as $0; Mandrill warns, and `mandrill stats` says how many calls that is.
- The tool policy, writes contract and gates are the same for every provider. The model must support
  tool calls. Long conversations are not compacted, so it also needs a context window that holds one
  (for Ollama, raise its context length; the default is too small for this work).
- Behind a proxy or a company certificate, see [Certificates, proxy and working offline](#certificates-proxy-and-working-offline).

These paths are tested against a simulated server, not yet against each real provider, and the
benchmark has only been run with Claude.

## Benchmark

`npm run bench` runs a small task suite with Mandrill and with a role-based agent
team baseline (same model, same tasks, judged by hidden tests, costs from the same
ledger). See [bench/README.md](bench/README.md), and [bench/REAL-WORLD.md](bench/REAL-WORLD.md) for a trial on commander.js.

## Status

`wip` — under construction. Status and next steps: [ROADMAP.md](ROADMAP.md).

See [VISION.md](VISION.md) for the design direction (Turkish).
