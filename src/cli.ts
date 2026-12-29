import { route } from "./core/routing.js";
import { changeFact, facts, formatFact } from "./memory/facts.js";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { AgentError, howler } from "./agents/howler.js";
import { bonobo, INTENTS, type Intent } from "./agents/bonobo.js";
import { collect, explicitFlag } from "./cli-helpers.js";
import { ROSTER } from "./agents/roster.js";
import { describeProject } from "./agents/describe.js";
import { traceTools } from "./agents/sdk.js";
import { traceWorking } from "./agents/working.js";
import { modelSources } from "./agents/models.js";
import { chimp } from "./agents/chimp.js";
import { mandrill, mandrillKeep, mandrillRescue } from "./agents/mandrill.js";
import { externalModels } from "./agents/openai.js";
import { gibbon } from "./agents/gibbon.js";
import { baboon, orangutan } from "./agents/plan-reviewers.js";
import { silverback, silverbackQuestions, type Interview } from "./agents/silverback.js";
import { tarsier } from "./agents/tarsier.js";
import { runWorker } from "./agents/worker.js";
import { skillList } from "./agents/skill.js";
import { vervet } from "./agents/vervet.js";
import { addGuide, addRules, changePermissions, readPermissions, removeRule, RULE_KINDS, SHELL_MODES, type RuleKind, type ShellMode, setTopic } from "./core/permissions.js";
import { DECISIONS, GUIDE_LINE, LEVELS, TOPICS, topicSays, TOPIC_WORDS } from "./core/topics.js";
import { readLooks } from "./work/looks.js";
import { plain } from "./work/plain.js";
import { runSkill } from "./skills/run.js";
import { addMarket, loadMarkets, removeMarket, type Market } from "./skills/market.js";
import { SkillError } from "./skills/source.js";
import { addedSources, addSkills, findSkill, installPlugin, loadSkills, removeSkills } from "./skills/store.js";
import { effortOf, ConfigError, loadConfig, readyModels } from "./core/config.js";
import { CHECKOUT, holderOf, inTurn, MEMORY, sayHolder, takeLock } from "./core/lock.js";
import { ignoreState, initProject } from "./core/init.js";
import { memoryAccess } from "./memory/access.js";
import { describe } from "./memory/describe.js";
import { loadDescription } from "./memory/store.js";
import { finishedDo, finishedRun, remember, type FinishedWork } from "./memory/remember.js";
import { keyNote, modelProblems, providers } from "./core/providers.js";
import { ScanError } from "./index/files.js";
import { changesApart, runApart } from "./graph/apart.js";
import { runGraph } from "./graph/execute.js";
import { GitError, headCommit } from "./graph/git.js";
import { mergePlan } from "./graph/merge.js";
import { PlanError, planningMap, planQuestions, reviewFeedback, runPlan } from "./graph/plan.js";
import { describeResult, loadKept, updateKept } from "./graph/kept.js";
import { openPoints, runPoints } from "./graph/open.js";
import { renderPlan, renderState } from "./graph/render.js";
import { GraphStoreError, graphDir, listGraphs, loadAnyPlan, loadDraft, loadGraph, loadState, savePlan } from "./graph/store.js";
import { summarize } from "./graph/troop.js";
import { runIndex } from "./index/indexer.js";
import { configureLedger, enterCtx, fileSink, SESSION_ENV, type Ctx } from "./obs/ledger.js";
import { StatsInputError, statsCommand } from "./obs/command.js";
import { IndexStoreError } from "./index/store.js";
import { readTyped, saveSetting, settingViews, showValue } from "./core/settings.js";
import { offlineChosen } from "./core/network.js";
import { findRepoRoot, lockedRepo, mandrillPaths, workPaths, type MandrillPaths } from "./core/paths.js";
import { DiffError, type DiffSource } from "./review/diff.js";
import { SEVERITIES, type Severity } from "./review/findings.js";
import { renderReport } from "./review/render.js";
import { ReviewInputError, runReview } from "./review/review.js";
import { runInFolder, type DirectResult } from "./work/direct.js";
import { runCommandGate } from "./work/gates.js";
import { renderRun } from "./work/render.js";
import { permissions } from "./work/shell.js";
import { asker, tellApart, tellWorking } from "./cli-ask.js";
import { newSessionId } from "./tui/session.js";
import { update, UpdateError } from "./core/update.js";
import { dirtyPaths, runWork, WorkInputError, type RunRecord } from "./work/run.js";

/** Exit codes: 0 = ok / gate passed, 1 = gate failed, 2 = usage or runtime error. */
const EXIT_GATE_FAILED = 1;
const EXIT_ERROR = 2;

// The desktop app runs this file with its own program as Node; what gates and agents start must not become Node too.
delete process.env.ELECTRON_RUN_AS_NODE;

const { name: packageName, version } = createRequire(import.meta.url)("../package.json") as { name: string; version: string };

/** Finds the repository, or with `folder` takes any folder; for commands that run agents, also starts recording to the ledger. */
function repoPaths(command?: Ctx["command"], { folder = false } = {}): MandrillPaths {
  const paths = workPaths(process.cwd());
  const { root, plain } = paths;
  // Without git's word on what is ignored or changed, a repository is no folder like any other.
  if (plain && lockedRepo(process.cwd())) throw new UsageError("This is a git repository, but git does not open it. git status says why.");
  if (plain && !folder) throw new UsageError("Not inside a git repository, which this needs. git init makes this folder one; questions, mandrill do and skills work without.");
  if (plain) {
    if (command) {
      configureLedger(fileSink(paths.ledger));
      enterCtx({ command, ...(process.env[SESSION_ENV] ? { session: process.env[SESSION_ENV] } : {}) });
    }
    return paths;
  }
  // These compare against the last commit; fail before any agent runs, not after.
  if (command === "do" || command === "run" || command === "review") headCommit(root);
  if (command) {
    ignoreState(paths);
    configureLedger(fileSink(paths.ledger));
    enterCtx({ command, ...(process.env[SESSION_ENV] ? { session: process.env[SESSION_ENV] } : {}) });
  }
  return paths;
}

class UsageError extends Error {}

const sayDirect = (d: DirectResult): string =>
  [
    d.answer,
    d.notes && `Note: ${d.notes}`,
    d.files.length && (d.before ? `Changed: ${d.files.join(", ")}\nAs they were before: ${d.before}` : `Changed: ${d.files.join(", ")}`),
  ].filter(Boolean).join("\n\n");

/** For work that needs the checkout to itself and cannot be done beside it. The process holds it until it ends. */
function takeCheckout(paths: MandrillPaths, what: string): void {
  const got = takeLock(paths, CHECKOUT, what);
  if ("holder" in got) throw new UsageError(`Another Mandrill is changing files in this checkout: ${sayHolder(got.holder)}. Try again when it is done.`);
}
function takePlan(paths: MandrillPaths, id: string, what: string): void {
  const got = takeLock(paths, id, what);
  if ("holder" in got) throw new UsageError(`Another Mandrill is at work on ${id}: ${sayHolder(got.holder)}.`);
}


interface ReviewFlags {
  staged?: boolean;
  base?: string;
  patch?: string;
  untracked: boolean;
  index: boolean;
  goal?: string;
  failOn?: Severity;
  json?: boolean;
}

function diffSourceFrom(flags: ReviewFlags): DiffSource {
  const chosen = [flags.staged && "--staged", flags.base && "--base", flags.patch && "--patch"].filter(Boolean);
  if (chosen.length > 1) throw new UsageError(`Use only one of ${chosen.join(", ")}.`);
  if (flags.staged) return { kind: "staged" };
  if (flags.base) return { kind: "base", ref: flags.base };
  if (flags.patch) return { kind: "patch", file: flags.patch };
  return { kind: "worktree", includeUntracked: flags.untracked };
}

// Progress goes to stderr, so --json output on stdout stays clean.
traceTools((line) => console.error(`  ${line}`));
traceWorking(tellWorking);

const program = new Command()
  .name("mandrill")
  .description("Contract-based, graph-driven agent orchestration for developers.")
  .version(version)
  .exitOverride(); // inherited by subcommands; lets usage errors use EXIT_ERROR instead of 1

program
  .command("init")
  .description("Create the .mandrill/ directory with default config and review rules.")
  .action(() => {
    const paths = repoPaths();
    const { created, skipped } = initProject(paths);
    for (const p of created) console.log(`created  ${path.relative(paths.root, p)}`);
    for (const p of skipped) console.log(`exists   ${path.relative(paths.root, p)}`);
    if (!loadDescription(paths)) console.log('Next, if you like: mandrill describe writes what the project is, for the agents to start from.');
  });

program
  .command("review")
  .description("Run Howler, the review gate, on a diff. Defaults to uncommitted changes.")
  .option("--staged", "review staged changes only")
  .option("--base <ref>", "review the commits on HEAD since it diverged from <ref>")
  .option("--patch <file>", "review a .diff/.patch file ('-' reads stdin)")
  .option("--no-untracked", "leave untracked files out of the default worktree diff")
  .option("--no-index", "do not give Howler the repository map from the index")
  .option("--goal <text>", "what the change was for; Howler also checks its stated requirements and constraints")
  .addOption(
    new Option("--fail-on <severity>", "lowest severity that fails the gate (overrides config)").argParser((v) => {
      if (!(SEVERITIES as readonly string[]).includes(v)) {
        throw new InvalidArgumentError(`Expected one of: ${SEVERITIES.join(", ")}.`);
      }
      return v as Severity;
    }),
  )
  .option("--json", "print the full report as JSON")
  .action(async (flags: ReviewFlags) => {
    const paths = repoPaths("review");
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    await readyModels(config, "review", (l) => console.error(l));
    const source = diffSourceFrom(flags);

    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());

    if (!flags.json) console.error(`Howler is reviewing… (${config.review.model ?? config.model})`);
    const outcome = await runReview(paths, config, howler, {
      source,
      failOn: flags.failOn,
      useIndex: flags.index,
      goal: flags.goal,
      signal: ac.signal,
    });

    if (outcome.kind === "empty") {
      if (flags.json) console.log(JSON.stringify({ empty: true, label: outcome.label }));
      else console.log(outcome.withheld.length ? `Nothing to review: only files that look like secrets changed, and those are not sent to a model (${outcome.withheld.join(", ")}).` : `Nothing to review: ${outcome.label} is empty.`);
      return;
    }
    for (const w of outcome.report.warnings) console.error(`warning: ${w}`);
    if (flags.json) {
      console.log(JSON.stringify(outcome.report, null, 2));
    } else {
      console.log(renderReport(outcome.report));
      console.log(`Saved to ${path.relative(paths.root, outcome.savedTo)}`);
    }
    if (!outcome.report.gate.passed) process.exitCode = EXIT_GATE_FAILED;
  });

program
  .command("index")
  .description("Run Tarsier: summarize new and changed files into .mandrill/index/.")
  .option("--dry-run", "show what would be summarized, without calling the model")
  .option("--force", "re-summarize every file")
  .option("--json", "print the result as JSON")
  .action(async (flags: { dryRun?: boolean; force?: boolean; json?: boolean }) => {
    const paths = repoPaths("index");
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    if (!flags.dryRun) await readyModels(config, "index", (l) => console.error(l));
    // First Ctrl-C: start no new batches, let running ones finish. Second: cancel those too.
    const stop = new AbortController();
    const cancel = new AbortController();
    process.on("SIGINT", () => {
      if (!stop.signal.aborted) {
        console.error("\nStopping: no new batches; running ones finish and are saved. Ctrl-C again to cancel them.");
        stop.abort();
      } else {
        console.error("\nCancelling running batches.");
        cancel.abort();
      }
    });

    const progress = !flags.json && process.stderr.isTTY;
    const result = await runIndex(paths, config, tarsier, {
      force: flags.force,
      dryRun: flags.dryRun,
      stopSignal: stop.signal,
      cancelSignal: cancel.signal,
      onProgress: progress ? ({ done, total }) => process.stderr.write(`\rTarsier: ${done}/${total} files`) : undefined,
    });
    if (progress && !result.dryRun && result.plan.toSummarize.length > 0) process.stderr.write("\n");

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const skipped = result.skipped.filter((s) => s.reason !== "excluded").length;
      const excluded = result.skipped.length - skipped;
      const count = result.dryRun ? result.plan.toSummarize.length : result.summarized.length;
      console.log(
        `${result.dryRun ? "Would summarize" : "Summarized"} ${count} file(s) in ${result.batches} batch(es) ` +
          `with ${result.model}; ${result.plan.unchanged} unchanged, ${result.plan.removed.length} removed, ` +
          `${excluded} excluded, ${skipped} skipped (binary/too large).`,
      );
      if (result.dryRun) for (const p of result.plan.toSummarize) console.log(`  ${p}`);
      for (const f of result.failed) console.error(`  failed  ${f.path}: ${f.error}`);
      if (!result.dryRun) console.log(`Cost: $${result.costUsd.toFixed(4)}`);
      if (result.aborted) console.log("Interrupted; run mandrill index again to finish.");
    }
    if (result.failed.length > 0 || result.aborted) process.exitCode = EXIT_ERROR;
  });

program
  .command("ask")
  .description("Ask about the code, or say what you want: Bonobo answers questions and names the command that a request is for.")
  .argument("<message...>", "a question or a request, in plain words")
  .option("--intents <list>", `what the message may be, of ${INTENTS.join(", ")}`, "answer,do,plan,review")
  .option("--situation <text>", "what the message is about, e.g. the plan being looked at")
  .option("--conversation <text>", "what was said before")
  .option("--json", "print the decision as JSON")
  .action(async (message: string[], flags: { intents: string; situation?: string; home?: boolean; conversation?: string; json?: boolean }) => {
    const intents = flags.intents.split(",").map((i) => i.trim());
    const unknown = intents.filter((i) => !(INTENTS as string[]).includes(i));
    if (unknown.length) throw new UsageError(`Unknown intent ${unknown.join(", ")}; use ${INTENTS.join(", ")}.`);
    const text = message.join(" ").trim();
    if (!text) throw new UsageError("Give a question or a request.");
    const paths = repoPaths("ask", { folder: true });
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    await readyModels(config, "ask", (l) => console.error(l));
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    const memory = paths.plain ? null : memoryAccess(paths, config); // it is about commits
    const skills = intents.includes("skill") ? loadSkills(paths, config) : [];
    const said = await bonobo({
      cwd: paths.root,
      message: text,
      intents: (skills.length ? intents : intents.filter((i) => i !== "skill")) as Intent[],
      skills: skillList(skills) || undefined,
      situation: [paths.plain && "This folder is not a git repository. The user is here to set something up or configure it, on this computer or in this folder, or to work on files. Any wish to have such a thing done is do, however large.", flags.situation].filter(Boolean).join("\n") || undefined,
      conversation: flags.conversation,
      repoMap: paths.plain ? undefined : planningMap(paths, config.ask.mapBytes, (e) => console.error(e)),
      memory: memory?.brief(text),
      recall: memory?.recall,
      model: config.ask.model ?? config.model,
      effort: effortOf(config, "small"),
      maxTurns: config.ask.maxTurns,
      signal: ac.signal,
    });
    const { intent, answer, context } = said;
    const skill = intent === "skill" ? findSkill(skills, said.skill ?? "")?.id : undefined;
    if (intent === "skill" && !skill) throw new AgentError(`Bonobo named a skill there is not: ${said.skill}.`);
    if (flags.json) console.log(JSON.stringify({ intent, answer, context, ...(skill ? { skill } : {}), ...(intent === "settings" ? { command: said.command } : {}) }));
    else if (intent === "answer") console.log(answer);
    else if (intent === "settings") console.log(`In mandrill's own window: ${said.command}`);
    else console.log(`This is work for mandrill ${skill ? `skill run ${skill}` : intent}. Nothing was changed.`);
  });

program
  .command("chat")
  .description("Talk with Mandrill: it answers, changes files, runs commands and calls on its crew. Plain `mandrill` does this on a screen.")
  .argument("[message...]", "what you want, in plain words")
  .option("--session <id>", "the conversation to go on with; a new name starts one")
  .option("--plan-mode", "look and think, but change nothing")
  .addOption(new Option("--ahead", "get ready for a message that a screen will send").hideHelp())
  .action(async (message: string[], flags: { session?: string; planMode?: boolean; ahead?: boolean }) => {
    const text = message.join(" ").trim();
    const screen = !text && !!process.send && !!flags.session;
    if (!text && !screen) throw new UsageError("Say what you want, or type mandrill alone for a conversation.");
    const paths = repoPaths("chat", { folder: true });
    const config = loadConfig(paths.config);
    await readyModels(config, "chat", (l) => console.error(l));
    // Loaded only here: it brings the crew's tools along.
    const { chatInTerminal, chatThroughScreen } = await import("./chat/cli.js");
    try {
      if (screen) await chatThroughScreen(paths, config, flags.session!, flags.ahead ? { planMode: !!flags.planMode } : null);
      else await chatInTerminal(paths, config, flags.session ?? newSessionId(), { text, talk: "", since: "", planMode: flags.planMode });
    } finally {
      if (process.connected) process.disconnect(); // else listening to the screen keeps this process
    }
  });

program
  .command("route")
  .description("Preview the configured models for a task before network checks. No model calls.")
  .argument("<task...>", "the task you would give mandrill do")
  .option("--model <name>", "worker model or auto for task routing")
  .action((task: string[], flags: { model?: string }) => {
    const paths = repoPaths();
    const config = loadConfig(paths.config);
    if (flags.model !== undefined && !flags.model.trim()) throw new UsageError("Name a model.");
    route(config, paths.ledger, task.join(" "), flags.model?.trim());
    for (const role of ["work", "review", "memory", "plan", "index", "ask"] as const) {
      console.log(role.padEnd(8) + (role === "memory" && !config.memory.enabled ? "off" : config[role].model ?? config.model));
    }
  });

program
  .command("do")
  .option("--model <name>", "worker model or auto for task routing")
  .description("Run one work node: Capuchin implements the task, gates check it, Macaque repairs failures.")
  .argument("<task...>", "what to do, in plain words")
  .option("-w, --writes <glob>", "file glob the agents may create or modify; repeatable (default: config work.writes)", collect)
  .option("-g, --gate <command>", "shell command that must exit 0, e.g. \"npm test\"; repeatable (default: config work.gates)", collect)
  .option("-r, --reads <glob>", "file glob to put into the worker's prompt up front; repeatable (work.contextBytes must be above 0)", collect)
  .option("--no-review", "skip the Howler review gate")
  .addOption(
    new Option("--max-repairs <n>", "Macaque attempts after a failed gate run").argParser((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 10) throw new InvalidArgumentError("Expected an integer from 0 to 10.");
      return n;
    }),
  )
  .option("--allow-dirty", "run even with uncommitted changes (gates also see them)")
  .option("--worktree", "work on a branch of its own beside the checkout, as happens by itself while another Mandrill changes files here")
  .option("--on <id>", "go on with a change that is on a branch of its own")
  .option("--home", "do it in your home folder, apart from any project: for setting up or configuring something on this computer")
  .option("--conversation <text>", "what was said before; only used with --home or outside a repository")
  .option("--questions", "only ask what needs settling before the change; changes nothing")
  .option("--json", "print the run record (or the questions) as JSON")
  .action(
    async (
      task: string[],
      flags: { model?: string; writes?: string[]; gate?: string[]; reads?: string[]; review: boolean; maxRepairs?: number; allowDirty?: boolean; worktree?: boolean; on?: string; home?: boolean; conversation?: string; questions?: boolean; json?: boolean },
      cmd: Command,
    ) => {
      if (flags.home) process.chdir(homedir()); // before anything of the project is read: this is not about it
      const paths = repoPaths("do", { folder: true });
      const config = loadConfig(paths.config);
      if (flags.model !== undefined && !flags.model.trim()) throw new UsageError("Name a model.");
      route(config, paths.ledger, task.join(" "), flags.model?.trim());
      await readyModels(config, "do", (l) => console.error(l));
      const ac = new AbortController();
      process.once("SIGINT", () => ac.abort());
      const log = (line: string) => {
        if (!flags.json) console.error(line);
      };

      if (paths.plain || flags.home) {
        const needs = [flags.gate && "--gate", flags.reads && "--reads", flags.worktree && "--worktree", flags.on !== undefined && "--on", flags.questions && "--questions"].filter(Boolean);
        if (needs.length) throw new UsageError(`${needs.join(", ")} works on a git repository, and ${flags.home ? "--home is apart from any" : "this folder is in none"}.`);
        if (!task.join(" ").trim()) throw new UsageError("Say what to do.");
        console.error("Capuchin is working…");
        const done = await runInFolder(paths, config, { worker: runWorker, command: runCommandGate, permissions: permissions(paths.root, asker()), look: vervet }, { task: task.join(" "), writes: flags.writes, conversation: flags.conversation, signal: ac.signal, onEvent: (e) => console.error(e) });
        console.log(flags.json ? JSON.stringify(done, null, 2) : sayDirect(done));
        return;
      }
      if (flags.questions) {
        printQuestions(
          await planQuestions(paths, config, silverbackQuestions, { goal: task.join(" "), purpose: "do", signal: ac.signal, onEvent: (e) => console.error(e) }),
          flags.json,
        );
        return;
      }
      let apart = flags.worktree || flags.on !== undefined;
      if (apart && flags.allowDirty) throw new UsageError("--allow-dirty is about the changes in the checkout; a worktree does not have them.");
      if (!apart) {
        const got = takeLock(paths, CHECKOUT, "mandrill do");
        if ("holder" in got) {
          // It builds on changes that are only in the checkout, so it cannot go elsewhere.
          if (flags.allowDirty) throw new UsageError(`Another Mandrill is changing files in this checkout: ${sayHolder(got.holder)}. This work goes on from the uncommitted changes there; try again when it is done.`);
          log(`Another Mandrill is changing files in this checkout (${sayHolder(got.holder)}), so this is done beside it, in a worktree.`);
          apart = true;
        }
      }
      const agents = { worker: runWorker, reviewer: howler, command: runCommandGate, permissions: permissions(paths.root, asker()), look: vervet };
      const work = {
        goal: task.join(" "),
        writes: flags.writes,
        commands: flags.gate,
        contextGlobs: flags.reads,
        // Only an explicit --no-review overrides config work.review.
        review: explicitFlag(cmd, "review", flags.review),
        maxRepairs: flags.maxRepairs,
        allowDirty: flags.allowDirty,
        signal: ac.signal,
        onEvent: log,
      };
      const done: { record: RunRecord; recordPath: string; finished?: () => FinishedWork } = apart ? await runApart(paths, config, agents, work, flags.on) : await runWork(paths, config, agents, work);
      const { record, recordPath } = done;
      if (record.apart) tellApart(record.apart.id);

      if (flags.json) console.log(JSON.stringify(record, null, 2));
      else console.log(renderRun(record, path.relative(paths.root, recordPath), undefined, runPoints(paths, record)));
      if (record.status !== "passed") process.exitCode = record.status === "failed" ? EXIT_GATE_FAILED : EXIT_ERROR;
      const finished = done.finished ?? (() => finishedDo(paths, record));
      await inTurn(paths, MEMORY, "mandrill do", () => remember(paths, config, chimp, finished, { failed: record.status !== "passed", signal: ac.signal, onEvent: log }), { signal: ac.signal });
    },
  );

program
  .command("plan")
  .description("Silverback plans a goal as a graph of work nodes, Orangutan and Baboon review it, Mandrill gives each node its agent; nothing runs yet.")
  .argument("[goal...]", "what to achieve, in plain words (with --revise: what to change)")
  .option("--questions", "only ask what Silverback needs to know first; plans nothing")
  .option("--revise <plan>", "change this plan (or draft) as the words say")
  .option("--save <draft>", "write a reviewed draft as a plan (graph.json and plan.md)")
  .option("--no-review", "skip the Orangutan and Baboon plan review")
  .option("-y, --yes", "write the plan without asking")
  .option("--json", "print the plan (or the questions) as JSON; the plan stays a draft until --save")
  .action(async (words: string[], flags: { json?: boolean; questions?: boolean; revise?: string; save?: string; review: boolean; yes?: boolean }) => {
    const paths = repoPaths("plan");
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    if (flags.save) {
      const graph = loadDraft(paths, flags.save);
      savePlan(paths, graph);
      if (flags.json) console.log(JSON.stringify(graph, null, 2));
      else console.log(`Wrote plan ${graph.id}: ${path.relative(paths.root, path.join(graphDir(paths, graph.id), "plan.md"))}\nRun it with: mandrill run ${graph.id}`);
      return;
    }
    await readyModels(config, "plan", (l) => console.error(l));
    const goal = words.join(" ");
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    const dirty = dirtyPaths(paths.root).length;
    if (dirty > 0 && !flags.json) {
      console.error(`warning: ${dirty} uncommitted change(s). Silverback sees them, but the run starts from the last commit; commit before mandrill run.`);
    }
    if (flags.questions) {
      const interview = await planQuestions(paths, config, silverbackQuestions, {
        goal,
        signal: ac.signal,
        // Progress goes to stderr even with --json (stdout stays the JSON), so the TUI can show Silverback at work.
        onEvent: (e) => console.error(e),
      });
      printQuestions(interview, flags.json);
      return;
    }
    const revising = flags.revise ? loadAnyPlan(paths, flags.revise) : undefined;
    const graph = await runPlan(paths, config, silverback, {
      goal,
      ...(revising ? { revise: { ...revising, feedback: goal } } : {}),
      reviewers: flags.review ? [orangutan, baboon] : [],
      staffer: mandrill,
      draft: true,
      signal: ac.signal,
      onEvent: (e) => console.error(e),
    });
    if (flags.json) return void console.log(JSON.stringify(graph, null, 2));
    console.log(renderPlan(graph));
    if (graph.review) console.log(`\n${graph.review.approved ? "Orangutan and Baboon approved the plan." : `Not approved after ${graph.review.rounds} review round(s):\n${reviewFeedback(graph.review.verdicts)}`}`);
    let write = flags.yes === true;
    if (!write && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      write = /^y(es)?$/i.test((await rl.question(`\nWrite plan ${graph.id}? [y/N] `)).trim());
      rl.close();
    }
    if (!write) return void console.log(`\nKept as a draft. Write it with: mandrill plan --save ${graph.id}`);
    savePlan(paths, graph);
    console.log(`\nWrote ${path.relative(paths.root, path.join(graphDir(paths, graph.id), "plan.md"))}. Run it with: mandrill run ${graph.id}`);
  });

program
  .command("merge")
  .description("Merge the branch mandrill/<plan> of a finished plan, or of a change made in a worktree, into the branch checked out, then delete it.")
  .argument("[plan]", "plan id (default: the newest plan)")
  .action((planId: string | undefined) => {
    const paths = repoPaths(); // no agents, so nothing for the ledger
    const id = planId ?? listGraphs(paths)[0];
    if (!id) throw new UsageError('No plans yet. Create one with mandrill plan "<goal>".');
    takePlan(paths, id, "mandrill merge");
    takeCheckout(paths, "mandrill merge");
    const r = mergePlan(paths, id);
    console.log(`Merged ${r.branch} into ${r.into} (${r.commit.slice(0, 9)}); that branch is deleted.`);
  });

program
  .command("run")
  .description("Troop runs a plan: each node in its own worktree, results merged into branch mandrill/<plan>.")
  .argument("[plan]", "plan id (default: the newest plan)")
  .option("-y, --yes", "run without asking for confirmation")
  .option("--allow-dirty", "run even with uncommitted changes (nodes start from the last commit and will not see them)")
  .addOption(
    new Option("--concurrency <n>", "nodes running at the same time (overrides config run.concurrency)").argParser((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 8) throw new InvalidArgumentError("Expected an integer from 1 to 8.");
      return n;
    }),
  )
  .option("--json", "print the final state as JSON")
  .action(async (planId: string | undefined, flags: { yes?: boolean; allowDirty?: boolean; concurrency?: number; json?: boolean }) => {
    const paths = repoPaths("run");
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    await readyModels(config, "run", (l) => console.error(l));
    const id = planId ?? listGraphs(paths)[0];
    if (!id) throw new UsageError('No plans yet. Create one with mandrill plan "<goal>".');
    const graph = loadGraph(paths, id);
    takePlan(paths, id, "mandrill run");

    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Not a terminal, so cannot ask. Re-run with --yes to run plan ${id}.`);
      console.log(renderPlan(graph));
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`\nRun ${graph.nodes.length} node(s) of plan ${id}? [y/N] `);
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) {
        console.log("Not run.");
        return;
      }
    }

    // First Ctrl-C: cancel running nodes and stop; finished nodes are kept for a later `mandrill run`.
    const ac = new AbortController();
    process.once("SIGINT", () => {
      console.error("\nStopping: cancelling running nodes. Finished nodes are kept; run again to continue.");
      ac.abort();
    });
    const runConfig = flags.concurrency ? { ...config, run: { ...config.run, concurrency: flags.concurrency } } : config;
    const result = await runGraph(paths, runConfig, graph, { worker: runWorker, reviewer: howler, command: runCommandGate, permissions: permissions(paths.root, asker()), look: vervet, explorer: gibbon, staffer: mandrill, rescuer: mandrillRescue }, {
      // What another Mandrill has changed so far is no change the user forgot to commit.
      allowDirty: flags.allowDirty || holderOf(paths, CHECKOUT) !== null,
      signal: ac.signal,
      onEvent: (e) => {
        if (!flags.json) console.error(e);
      },
    });
    const { state } = result;
    if (flags.json) console.log(JSON.stringify(state, null, 2));
    else console.log(`\n${renderState(result.graph, state, undefined, openPoints(paths, result.graph, state))}`);
    const sum = summarize(state);
    if (state.finalReview?.passed === false) process.exitCode = EXIT_GATE_FAILED;
    else if (!sum.done) process.exitCode = sum.cancelled > 0 || sum.pending > 0 ? EXIT_ERROR : EXIT_GATE_FAILED;
    const after = {
      signal: ac.signal,
      onEvent: (e: string) => {
        if (!flags.json) console.error(e);
      },
    };
    await inTurn(paths, MEMORY, "mandrill run", async () => {
      await remember(paths, config, chimp, () => finishedRun(paths, result.graph, state), after);
      await updateKept(paths, config, mandrillKeep, result.graph, state, after);
    }, { signal: ac.signal });
  });

program
  .command("describe")
  .description("Write what the project is: Chimp reads the code and writes .mandrill/memory/DESCRIPTION.md, which planning starts from.")
  .argument("[about...]", "what you want it to say, in your own words: purpose, users, rules the code does not show")
  .action(async (about: string[]) => {
    const paths = repoPaths("describe");
    const config = loadConfig(paths.config);
    route(config, paths.ledger);
    await readyModels(config, "describe", (l) => console.error(l));
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    console.log(await describe(paths, config, describeProject, { about: about.join(" ").trim() || undefined, signal: ac.signal, onEvent: (e) => console.error(e) }));
  });

program
  .command("memory")
  .description("What the project remembers: where it stands, or the notes that match some words. Asks no model.")
  .argument("[words...]", "what to look for (default: the description, the project page, open plans, newer commits and the latest notes)")
  .option("--source <source>", "origin of a user note")
  .addHelpText("after", "\nUser notes: list | search <words> | add <category> <text> | edit <id> <text> | forget <id>\nCategories: architecture, decision, convention, mistake, preference, solution")
  .action(async (words: string[], flags: { source?: string }) => {
    const paths = repoPaths();
    const config = loadConfig(paths.config);
    const [action, ...args] = words;
    if (action === "add" || action === "edit" || action === "forget") {
      if (!config.memory.enabled && action !== "forget") throw new UsageError("Project memory is off.");
      await inTurn(paths, MEMORY, "mandrill memory", async () => {
        try { console.log(changeFact(paths, action, args, flags.source)); }
        catch (err) { throw new UsageError((err as Error).message); }
      });
      return;
    }
    if (action === "list" || action === "search") {
      if (!config.memory.enabled) throw new UsageError("Project memory is off.");
      const matches = facts(paths, args.join(" "));
      console.log(matches.map((f) => f.id + " " + formatFact(f)).join("\n") || "No matching user notes.");
      return;
    }
    const memory = memoryAccess(paths, config);
    if (!memory) console.log("Nothing remembered yet. mandrill describe writes what the project is; mandrill do and mandrill run add what was done.");
    else console.log(words.length ? memory.recall(words.join(" ")) : memory.brief(""));
  });

program
  .command("status")
  .description("Show plans, or one plan's node states.")
  .argument("[plan]", "plan id (default: list all plans)")
  .option("--json", "print as JSON")
  .action((planId: string | undefined, flags: { json?: boolean }) => {
    const paths = repoPaths();
    if (planId) {
      const graph = loadGraph(paths, planId);
      const state = loadState(paths, planId);
      if (flags.json) console.log(JSON.stringify({ graph, state }, null, 2));
      else if (!state) console.log(`${renderPlan(graph)}\n\nNot run yet: mandrill run ${planId}`);
      else console.log(renderState(graph, state, undefined, openPoints(paths, graph, state)));
      return;
    }
    const ids = listGraphs(paths);
    const rows = ids.map((id) => {
      const graph = loadGraph(paths, id);
      const state = loadState(paths, id);
      const sum = state ? summarize(state) : null;
      return { id, goal: graph.goal, nodes: graph.nodes.length, passed: sum?.passed ?? 0, done: sum?.done ?? false, run: state !== null };
    });
    if (flags.json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (rows.length === 0) console.log('No plans yet. Create one with mandrill plan "<goal>".');
    for (const r of rows) {
      const progress = r.run ? `${r.passed}/${r.nodes} passed${r.done ? " ✔" : ""}` : `not run (${r.nodes} nodes)`;
      console.log(`${r.id}  ${progress.padEnd(18)}  ${r.goal.length > 70 ? `${r.goal.slice(0, 67)}...` : r.goal}`);
    }
    const apart = changesApart(paths);
    if (apart.length) console.log("\nChanges on branches of their own, for mandrill merge <id>:");
    for (const { id, record } of apart) console.log(`${id}  ${record.status.padEnd(9)}  ${record.node.goal.split("\n")[0]!.slice(0, 70)}`);
  });

function printQuestions({ questions, brief }: Interview, json?: boolean): void {
  if (json) return void console.log(JSON.stringify({ questions, brief }));
  if (!questions.length) return void console.log(brief || "No questions; the task is clear enough.");
  questions.forEach((q, i) => {
    console.log(`${i + 1}. ${q.question}`);
    for (const o of q.options) console.log(`   - ${o}`);
  });
}

/**
 * The TUI on a terminal; elsewhere (a pipe, CI) what mandrill status would print.
 * Like Claude Code it opens in any folder; outside a repository it says so and
 * the commands that need git refuse, until !git init.
 */
async function openTui(planId: string | undefined, continueLast = false): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const paths = repoPaths();
    const id = planId ?? listGraphs(paths)[0];
    if (!id) throw new UsageError('No plans yet. Create one with mandrill plan "<goal>".');
    const state = loadState(paths, id);
    console.log(state ? renderState(loadGraph(paths, id), state) : renderPlan(loadGraph(paths, id)));
    return;
  }
  const paths = workPaths(process.cwd());
  if (planId) loadGraph(paths, planId); // fail here, with the usual message, on an unknown id
  // Loaded only here, so other commands don't pay for React.
  // React picks its fast build by NODE_ENV as it loads; the commands started from here must not get that.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const { runTui } = await import("./tui/app.js");
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
  await runTui({ paths, packageName, version, model: loadConfig(paths.config).model, initialPlan: planId, continueLast });
}

program
  .command("tui")
  .description("Watch plans live: node states, gates and agent events. Also what plain `mandrill` opens.")
  .argument("[plan]", "plan id (default: the newest plan)")
  .action((planId: string | undefined) => openTui(planId));

// Plain `mandrill`: the TUI in a terminal, help anywhere else (a pipe, CI).
program
  .option("-c, --continue", "TUI: continue the last conversation in this folder")
  .allowExcessArguments()
  .action(async (flags: { continue?: boolean }) => {
    if (program.args.length) throw new UsageError(`unknown command "${program.args[0]}". See mandrill --help.`);
    if (process.stdin.isTTY && process.stdout.isTTY) await openTui(undefined, flags.continue);
    else program.outputHelp();
  });

program
  .command("update")
  .description("Install the latest version from npm.")
  .option("--check", "only say whether there is a newer version")
  .action(async (flags: { check?: boolean }) => {
    loadConfig(workPaths(process.cwd()).config); // the proxy and certificates npm needs
    if (offlineChosen()) throw new UsageError("Mandrill is set to work offline (network.mode in /settings), so it does not ask npm.");
    console.log(await update({ name: packageName, current: version, packageDir: path.dirname(createRequire(import.meta.url).resolve("../package.json")), checkOnly: flags.check }));
  });

program
  .command("config")
  .description("Every setting: list them, show one, or set one. /settings in the TUI and the desktop app do the same.")
  .argument("[setting]", "its path, e.g. work.gates")
  .argument("[value...]", "what to set it to; for a list, each item as an argument of its own")
  .option("--project", "for everyone who works on this project, rather than for you in every project")
  .option("--unset", "take back what was set")
  .option("--json", "print as JSON")
  .action((setting: string | undefined, value: string[], flags: { project?: boolean; unset?: boolean; json?: boolean }) => {
    const paths = workPaths(process.cwd());
    const views = settingViews(paths);
    const found = views.filter((v) => !setting || v.path === setting || v.path.startsWith(`${setting}.`));
    if (!found.length) throw new UsageError(setting?.endsWith(".effort") ? "Effort is one setting for all agents now: mandrill config effort <level>." : `There is no setting ${setting}. mandrill config lists them.`);
    if (!value.length && !flags.unset) {
      if (flags.json) return console.log(JSON.stringify(found, null, 2));
      const from = { usual: "", user: "  (you)", project: "  (this project)", picked: "  (picked in this project)" };
      for (const v of found) console.log(`${v.path.padEnd(30)} ${showValue(v.value) || "–"}${from[v.from]}${found.length === 1 && v.help ? `\n${v.help}` : ""}`);
      return;
    }
    if (found[0]!.path !== setting) throw new UsageError(`${setting} holds several settings; name one of them.`);
    let said: string;
    try {
      const { kind } = found[0]!;
      said = saveSetting(paths, flags.project ? "project" : "user", setting, flags.unset ? null : readTyped(kind, value.join(kind === "list" ? "\n" : " ")));
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    console.log(said || (flags.unset ? `${setting} is as usual again.` : `${setting} is set.`));
  });

program
  .command("stats")
  .description("What agents, gates and runs cost and how they ended, from the ledger.")
  .option("--since <when>", 'only events since, e.g. "7d", "12h" or an ISO date')
  .option("--plan <id>", "only events of one plan, with a per-node table")
  .option("--json", "print the numbers as JSON")
  .action((flags: { since?: string; plan?: string; json?: boolean }) => {
    const out = statsCommand(repoPaths(undefined, { folder: true }).ledger, flags);
    console.log(out.stdout);
    if (out.stderr) console.error(out.stderr);
  });

program
  .command("models")
  .description("The models the agents can use: Claude's, as Claude Code offers them to this account, and those of the other providers that can be reached.")
  .argument("[provider]", "only this provider's models (see mandrill providers)")
  .option("--json", "print them as JSON")
  .action(async (name: string | undefined, flags: { json?: boolean }) => {
    if (name) {
      loadConfig(workPaths(process.cwd()).config);
      const provider = providers().find((p) => p.name === name);
      if (!provider) throw new UsageError(`There is no provider "${name}". Known: ${providers().map((p) => p.name).join(", ")}.`);
      const ids = (await externalModels(provider)).map((id) => `${name}/${id}`);
      console.log(flags.json ? JSON.stringify(ids, null, 2) : ids.join("\n"));
      return;
    }
    loadConfig(workPaths(process.cwd()).config); // the providers it names
    const read = await Promise.all(
      modelSources(process.cwd()).map(async (s) => {
        if (s.missing) return { name: s.name, models: [], problem: s.missing };
        return s.list().then((models) => ({ name: s.name, models, problem: null }), (err: Error) => ({ name: s.name, models: [], problem: err.message.split("\n")[0]! }));
      }),
    );
    const models = read.flatMap((r) => r.models);
    if (flags.json) console.log(JSON.stringify(models, null, 2));
    else for (const m of models) console.log(`${m.value.padEnd(22)} ${m.displayName === m.value ? "" : `${m.displayName.padEnd(22)} ${m.description}`}`.trimEnd());
    for (const r of read) if (r.problem) console.error(`${r.name}: ${r.problem}`);
    if (!models.length) process.exitCode = EXIT_ERROR;
  });

program
  .command("providers")
  .description('Model providers beside Claude, and whether their API key is set. Use a model as "<provider>/<model id>". /providers in Mandrill\'s own screen adds them and their keys.')
  .action(() => {
    loadConfig(workPaths(process.cwd()).config);
    for (const p of providers()) {
      console.log(`${p.name.padEnd(12)} ${p.baseUrl.padEnd(58)} ${keyNote(p)}`);
    }
  });

const skillCommand = program
  .command("skill")
  .alias("skills")
  .alias("plugin")
  .description("Skills (SKILL.md files, alone or in Claude Code plugins): list them, add a repository's or a folder's, run one.");

skillCommand
  .command("list", { isDefault: true })
  .description("The skills there are, and where they come from.")
  .option("--json", "print them as JSON")
  .action((flags: { json?: boolean }) => {
    const paths = workPaths(process.cwd());
    const config = loadConfig(paths.config);
    const skills = loadSkills(paths, config);
    if (flags.json) return console.log(JSON.stringify(skills, null, 2));
    if (!config.skills.enabled) return console.log('Skills are off ("skills": { "enabled": false } in the config).');
    if (!skills.length) return console.log("No skills yet. Add some from a repository or a folder: mandrill skill add <owner/repo>");
    for (const s of skills) console.log(`${s.id.padEnd(34)} ${s.from === "project" ? "(project) " : ""}${s.description.length > 110 ? `${s.description.slice(0, 109)}…` : s.description}`);
    const sources = [...addedSources(), ...addedSources(paths).map((s) => ({ ...s, name: `${s.name} (project)` }))];
    if (sources.length) console.log("\nAdded:");
    for (const s of sources) console.log(`${s.name.padEnd(34)} ${s.from}${s.commit ? ` at ${s.commit.slice(0, 7)}` : ""}`);
  });

const PROJECT_OPTION = ["--project", "in this project's .mandrill/skills, for everyone who works on it, rather than for you in every project"] as const;
const skillPlace = (flags: { project?: boolean }) => {
  loadConfig(workPaths(process.cwd()).config); // the proxy and certificates git needs
  return flags.project ? repoPaths() : null;
};
const tellAdded = ({ source, skills }: ReturnType<typeof addSkills>) => {
  console.log(`${source.name}: ${skills.length} skill(s) from ${source.from}${source.commit ? ` at ${source.commit.slice(0, 7)}` : ""}`);
  for (const s of skills) console.log(`  ${s.id}`);
};

skillCommand
  .command("add")
  .description("Add the skills of a repository or a folder. Of a plugin only its skills are used, not its hooks, servers or commands.")
  .argument("<source>", "owner/repo on GitHub, a git address, or a folder")
  .option(...PROJECT_OPTION)
  .action((source: string, flags: { project?: boolean }) => tellAdded(addSkills(source, skillPlace(flags))));

skillCommand
  .command("install")
  .description("Add the skills of a plugin in a marketplace you added.")
  .argument("<plugin>", "its name, or name@marketplace")
  .option(...PROJECT_OPTION)
  .action((plugin: string, flags: { project?: boolean }) => tellAdded(installPlugin(plugin, skillPlace(flags))));

skillCommand
  .command("marketplace")
  .alias("market")
  .description("Marketplaces of plugins, as Claude Code has them (.claude-plugin/marketplace.json): list, add, update or remove them.")
  .argument("[what]", "list, add, update or remove", "list")
  .argument("[which]", "add: owner/repo, a git address (with #branch if need be), the address of a marketplace.json, or a folder; else its name")
  .action(async (what: string, which: string | undefined) => {
    loadConfig(workPaths(process.cwd()).config);
    if (!["list", "add", "update", "remove"].includes(what)) throw new UsageError("skill marketplace takes list, add, update or remove.");
    if (!which && (what === "add" || what === "remove")) throw new UsageError(what === "add" ? "Say where it is: owner/repo, a git address or a folder." : "Say which marketplace.");
    const show = (m: Market) => {
      const have = new Set(addedSources().map((s) => s.name));
      console.log(`${m.name}: ${m.plugins.length} plugin(s) from ${m.from}`);
      for (const p of m.plugins) console.log(`  ${have.has(`${p.name}@${m.name}`) ? "✓" : " "} ${p.name.padEnd(28)} ${p.description.length > 100 ? `${p.description.slice(0, 99)}…` : p.description}`);
    };
    if (what === "remove") {
      removeMarket(which!);
      const kept = addedSources().filter((s) => s.name.endsWith(`@${which}`));
      return console.log(`Removed ${which}.${kept.length ? ` What was installed from it stays: ${kept.map((s) => s.name).join(", ")}.` : ""}`);
    }
    if (what === "add") {
      const added = await addMarket(which!);
      show(added);
      return console.log(`\nInstall one: mandrill skill install <plugin>@${added.name}, or /skills install in the window.`);
    }
    const wanted = loadMarkets().filter((m) => !which || m.name === which);
    if (!wanted.length) return console.log(which ? `There is no marketplace ${which}.` : "No marketplaces yet. Add one: mandrill skill marketplace add <owner/repo or folder>");
    for (const m of wanted) show(what === "update" ? await addMarket(m.from) : m);
  });

skillCommand
  .command("update")
  .description("Get the added skills again from where they came.")
  .argument("[name]", "only these, by the name they were added as")
  .option(...PROJECT_OPTION)
  .action(async (name: string | undefined, flags: { project?: boolean }) => {
    const place = skillPlace(flags);
    const wanted = addedSources(place).filter((s) => !name || s.name === name);
    if (!wanted.length) throw new SkillError(name ? `No skills were added as "${name}".` : "No skills were added yet.");
    // What a marketplace says of its plugins may have changed too.
    const markets = new Set(wanted.map((s) => s.name.split("@")[1]));
    for (const m of loadMarkets()) if (markets.has(m.name)) await addMarket(m.from);
    const failed: string[] = [];
    for (const s of wanted) {
      try {
        tellAdded(s.name.includes("@") ? installPlugin(s.name, place) : addSkills(s.from, place));
      } catch (err) {
        failed.push(`${s.name}: ${(err as Error).message}`); // the others are still brought up to date
      }
    }
    if (failed.length) throw new SkillError(failed.join("\n"));
  });

skillCommand
  .command("remove")
  .description("Remove skills that were added.")
  .argument("<name>", "the name they were added as, e.g. skill-hive")
  .option(...PROJECT_OPTION)
  .action((name: string, flags: { project?: boolean }) => {
    removeSkills(name, skillPlace(flags));
    console.log(`Removed ${name}.`);
  });

skillCommand
  .command("run")
  .description("Have Capuchin carry out a skill. Commands that change git are always asked about.")
  .argument("<skill>", "its name, with its plugin if others share it: git-workflow:review")
  .argument("[request...]", "what you want of it, in plain words")
  .option("--conversation <text>", "what was said before")
  .action(async (name: string, request: string[], flags: { conversation?: string }) => {
    const paths = repoPaths("skill", { folder: true });
    const config = loadConfig(paths.config);
    await readyModels(config, "skill", (l) => console.error(l));
    if (!paths.plain) takeCheckout(paths, "mandrill skill run"); // it is about this checkout: its changes, its branch
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    console.error("Capuchin is working…");
    const done = await runSkill(
      paths,
      config,
      { worker: runWorker, command: runCommandGate, permissions: permissions(paths.root, asker()), look: vervet },
      loadSkills(paths, config),
      { skill: name, request: request.join(" "), conversation: flags.conversation, signal: ac.signal, onEvent: (e) => console.error(e) },
    );
    console.log(sayDirect(done));
  });

const permissionsCommand = program
  .command("permissions")
  .description("Which commands agents may run here: allowed, asked about or denied. Deny goes before ask, and ask before allow.");
/** Levels, topics and the guide only count in auto mode. */
const autoHint = () => {
  const { mode } = loadConfig(mandrillPaths(permissionsRoot()).config).work.shell;
  return mode === "auto" ? "" : `; it is used in auto mode, and the mode is ${mode} (mandrill permissions mode auto)`;
};
/** In a folder that is no repository the rules wait for the day it is one. */
const permissionsRoot = () => workPaths(process.cwd()).root;

permissionsCommand
  .command("list", { isDefault: true })
  .description("The mode and the rules that count here, yours and the config's.")
  .action(() => {
    const root = permissionsRoot();
    const config = loadConfig(mandrillPaths(root).config);
    const { shell } = config.work;
    const own = readPermissions(root);
    console.log(`mode   ${shell.mode}${own.mode ? "" : " (from the config)"}`);
    console.log(`model  ${shell.model ?? config.model}${own.model ? "" : shell.model ? " (from the config)" : " (the one the agents use)"}${shell.mode === "auto" ? "" : ", for auto mode"}`);
    const policy = { level: shell.level, topics: shell.topics, guide: [...shell.guide, ...(own.guide ?? [])] };
    console.log(`level  ${shell.level}${own.level ? "" : " (from the config)"}${shell.mode === "auto" ? "" : ", for auto mode (mandrill permissions mode auto)"}`);
    console.log("");
    for (const t of TOPICS) console.log(`${t.padEnd(9)} ${topicSays(policy, t).padEnd(42)} ${TOPIC_WORDS[t].label}${shell.topics[t] === "usual" ? "" : `, set ${own.topics?.[t] ? "by you here" : "in the config"}`}`);
    console.log(`${"".padEnd(9)} ${"deny".padEnd(42)} Keys and passwords, git changes, harmful commands: always\n`);
    for (const g of policy.guide) console.log(`guide  ${g}${own.guide?.includes(g) ? "" : " (from the config)"}`);
    for (const kind of RULE_KINDS) for (const r of new Set([...shell[kind], ...own[kind]])) console.log(`${kind.padEnd(6)} ${r}${own[kind].includes(r) ? "" : " (from the config)"}`);
    console.log(`\nGates and plain reads always run. "npm test" is that command only, "npm test *" also with anything after it.`);
  });

for (const kind of RULE_KINDS) {
  permissionsCommand
    .command(kind)
    .description({ allow: "Run these commands without asking.", ask: "Always ask about these commands, whatever else allows them.", deny: "Never run these commands." }[kind])
    .argument("<rule...>", 'a command, or its start and " *", e.g. "npm run lint *"')
    .action((rule: string[]) => {
      const text = rule.join(" ").trim().replace(/^Bash\((.*)\)$/, "$1").replace(/:\*$/, " *"); // as Claude Code writes them
      if (!text || text === "*") throw new UsageError(`Name a command. For every command there is the mode: mandrill permissions mode <${SHELL_MODES.join("|")}>`);
      addRules(permissionsRoot(), kind satisfies RuleKind, [text]);
      console.log(`${kind} ${text}`);
    });
}
permissionsCommand
  .command("remove")
  .description("Remove one of your rules.")
  .argument("<rule...>", "the rule as it is listed")
  .action((rule: string[]) => {
    if (!removeRule(permissionsRoot(), rule.join(" ").trim())) throw new UsageError(`You have no rule "${rule.join(" ")}" here; rules from a config are changed in its file.`);
    console.log("Removed.");
  });
permissionsCommand
  .command("mode")
  .description("ask: you are asked. auto: Vervet sorts them, and the level and topics say which run, are asked about or refused. allow: everything not denied runs. off: agents have no shell. config: as the config says.")
  .argument("<mode>", [...SHELL_MODES, "config"].join(", "))
  .action((mode: string) => {
    if (mode !== "config" && !(SHELL_MODES as readonly string[]).includes(mode)) throw new UsageError(`Expected one of ${[...SHELL_MODES, "config"].join(", ")}.`);
    changePermissions(permissionsRoot(), ({ mode: _before, ...rules }) => (mode === "config" ? rules : { ...rules, mode: mode as ShellMode }));
    console.log(`mode ${mode}`);
  });
permissionsCommand
  .command("level")
  .description("How much runs unasked in auto mode. strict: you are asked about most. balanced: tests, builds and declared packages run. relaxed: only what reaches others or the system is asked about. config: as the config says.")
  .argument("<level>", [...LEVELS, "config"].join(", "))
  .action((typed: string) => {
    const level = LEVELS.find((l) => l === typed);
    if (!level && typed !== "config") throw new UsageError(`Expected one of ${[...LEVELS, "config"].join(", ")}.`);
    changePermissions(permissionsRoot(), ({ level: _before, ...rest }) => (level ? { ...rest, level } : rest));
    console.log(`level ${typed}${autoHint()}`);
  });
permissionsCommand
  .command("topic")
  .description("What becomes of the commands about one thing in auto mode. usual: as the level says.")
  .argument("<words...>", `one of ${TOPICS.join(", ")}, then ${[...DECISIONS, "usual"].join(", ")}`)
  .action((words: string[]) => {
    const [name, typed, ...more] = words.join(" ").trim().split(/\s+/);
    const topic = TOPICS.find((t) => t === name);
    const decision = DECISIONS.find((d) => d === typed);
    if (!topic || (!decision && typed !== "usual") || more.length) throw new UsageError(`Say which topic and what: mandrill permissions topic <${TOPICS.join("|")}> <${[...DECISIONS, "usual"].join("|")}>`);
    setTopic(permissionsRoot(), topic, decision ?? null);
    console.log(`${TOPIC_WORDS[topic].label}: ${topicSays(loadConfig(mandrillPaths(permissionsRoot()).config).work.shell, topic)}${autoHint()}`);
  });
permissionsCommand
  .command("guide")
  .description("Tells Vervet in your own words what may run in auto mode, topic first. mandrill permissions remove takes a line back.")
  .argument("<line...>", 'e.g. "services: docker compose up is fine"')
  .action((words: string[]) => {
    const line = words.join(" ").trim();
    if (!GUIDE_LINE.test(line)) throw new UsageError(`Start with what it is about, e.g. "services: docker compose up is fine". The topics: ${TOPICS.join(", ")}.`);
    addGuide(permissionsRoot(), line);
    console.log(`guide ${line}${autoHint()}`);
  });
permissionsCommand
  .command("recent")
  .description("What became of the commands Vervet looked at here, newest first, and why.")
  .action(() => {
    const seen = readLooks(permissionsRoot()).slice(-15).reverse();
    if (!seen.length) return console.log("Vervet has not looked at any command here yet; it does in auto mode.");
    for (const e of seen) console.log(plain(`${e.decision === "allow" ? "ran" : e.decision === "deny" ? "refused" : e.answer === "yes" ? "asked, yes" : "asked, no"}`.padEnd(12) + `${e.command.split("\n")[0]!.slice(0, 100)}\n${"".padEnd(12)}${e.label}: ${e.look.reason}`));
    console.log(`\nTo have one go otherwise: mandrill permissions allow|ask|deny <command>, or topic <topic> <allow|ask|deny>.`);
  });
permissionsCommand
  .command("model")
  .description("The model that looks at commands in auto mode. A small, fast one will do. config: as the config says.")
  .argument("<model>", "a model as mandrill models lists it, or config")
  .action((name: string) => {
    const root = permissionsRoot();
    const model = name.trim();
    if (!model) throw new UsageError("Name a model; mandrill models lists them.");
    const config = loadConfig(mandrillPaths(root).config); // knows the providers
    const problems = model === "config" ? [] : modelProblems([model]);
    if (problems.length) throw new UsageError(problems.join("\n"));
    changePermissions(root, ({ model: _before, ...rest }) => (model === "config" ? rest : { ...rest, model }));
    console.log(`model ${model}${config.work.shell.mode === "auto" ? "" : `; it is used in auto mode, and the mode is ${config.work.shell.mode} (mandrill permissions mode auto)`}`);
  });

program
  .command("agents")
  .description("List Mandrill's agent roster, and the agents this project keeps.")
  .action(() => {
    for (const a of Object.values(ROSTER)) {
      const kind = a.llm ? "agent" : "deterministic";
      console.log(`${a.name.padEnd(11)} ${a.status.padEnd(10)} ${kind.padEnd(14)} ${a.role}`);
    }
    const root = findRepoRoot(process.cwd());
    const kept = root ? loadKept(mandrillPaths(root)) : [];
    if (kept.length) console.log("\nKept by this project:");
    for (const k of kept) {
      console.log(`${k.agent.name}${k.retired === null ? "" : ` (retired: ${k.retired})`}\n  ${k.agent.specialty}`);
      for (const r of k.results) console.log(`  ${describeResult(r)}`);
    }
  });

try {
  // "node" said outright: run by the desktop app, commander would take it for an Electron program and miscount the arguments.
  await program.parseAsync(process.argv, { from: "node" });
} catch (err) {
  if (err instanceof CommanderError) {
    // Help and version output exit 0; commander already printed any usage error.
    process.exitCode = err.exitCode === 0 ? 0 : EXIT_ERROR;
    process.exit();
  }
  const known = [UsageError, ConfigError, DiffError, ReviewInputError, AgentError, IndexStoreError, ScanError, WorkInputError, PlanError, GraphStoreError, GitError, StatsInputError, UpdateError, SkillError].some((E) => err instanceof E);
  console.error(`mandrill: ${known ? (err as Error).message : (err as Error).stack ?? String(err)}`);
  if (err instanceof PlanError) for (const p of err.problems) console.error(`  - ${p}`);
  process.exitCode = EXIT_ERROR;
}
