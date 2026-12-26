#!/usr/bin/env node
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { AgentError, howler } from "./agents/howler.js";
import { bonobo, INTENTS, type Intent } from "./agents/bonobo.js";
import { collect, explicitFlag } from "./cli-helpers.js";
import { ROSTER } from "./agents/roster.js";
import { describeProject } from "./agents/describe.js";
import { supportedModels, traceTools } from "./agents/sdk.js";
import { chimp } from "./agents/chimp.js";
import { mandrill, mandrillKeep, mandrillRescue } from "./agents/mandrill.js";
import { externalModels } from "./agents/openai.js";
import { gibbon } from "./agents/gibbon.js";
import { baboon, orangutan } from "./agents/plan-reviewers.js";
import { silverback, silverbackQuestions, type Interview } from "./agents/silverback.js";
import { tarsier } from "./agents/tarsier.js";
import { runWorker } from "./agents/worker.js";
import { checkModels, ConfigError, loadConfig } from "./core/config.js";
import { initProject } from "./core/init.js";
import { memoryAccess } from "./memory/access.js";
import { describe } from "./memory/describe.js";
import { loadDescription } from "./memory/store.js";
import { finishedDo, finishedRun, remember } from "./memory/remember.js";
import { providerKey, providers } from "./core/providers.js";
import { ScanError } from "./index/files.js";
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
import { configureLedger, enterCtx, fileSink, type Ctx } from "./obs/ledger.js";
import { StatsInputError, statsCommand } from "./obs/command.js";
import { IndexStoreError } from "./index/store.js";
import { findRepoRoot, mandrillPaths, type MandrillPaths } from "./core/paths.js";
import { DiffError, type DiffSource } from "./review/diff.js";
import { SEVERITIES, type Severity } from "./review/findings.js";
import { renderReport } from "./review/render.js";
import { ReviewInputError, runReview } from "./review/review.js";
import { runCommandGate } from "./work/gates.js";
import { renderRun } from "./work/render.js";
import { permissions } from "./work/shell.js";
import { asker } from "./cli-ask.js";
import { update, UpdateError } from "./core/update.js";
import { dirtyPaths, runWork, WorkInputError } from "./work/run.js";

/** Exit codes: 0 = ok / gate passed, 1 = gate failed, 2 = usage or runtime error. */
const EXIT_GATE_FAILED = 1;
const EXIT_ERROR = 2;

// The desktop app runs this file with its own program as Node; what gates and agents start must not become Node too.
delete process.env.ELECTRON_RUN_AS_NODE;

const { name: packageName, version } = createRequire(import.meta.url)("../package.json") as { name: string; version: string };

/** Finds the repository; for commands that run agents, also starts recording to the ledger. */
function repoPaths(command?: Ctx["command"]): MandrillPaths {
  const root = findRepoRoot(process.cwd());
  if (!root) throw new UsageError("Not inside a git repository.");
  const paths = mandrillPaths(root);
  // These compare against the last commit; fail before any agent runs, not after.
  if (command === "do" || command === "run" || command === "review") headCommit(root);
  if (command) {
    configureLedger(fileSink(paths.ledger));
    enterCtx({ command });
  }
  return paths;
}

class UsageError extends Error {}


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
    checkModels(config, "review");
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
      else console.log(`Nothing to review: ${outcome.label} is empty.`);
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
    if (!flags.dryRun) checkModels(config, "index");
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
  .action(async (message: string[], flags: { intents: string; situation?: string; conversation?: string; json?: boolean }) => {
    const intents = flags.intents.split(",").map((i) => i.trim());
    const unknown = intents.filter((i) => !(INTENTS as string[]).includes(i));
    if (unknown.length) throw new UsageError(`Unknown intent ${unknown.join(", ")}; use ${INTENTS.join(", ")}.`);
    const text = message.join(" ").trim();
    if (!text) throw new UsageError("Give a question or a request.");
    const paths = repoPaths("ask");
    const config = loadConfig(paths.config);
    checkModels(config, "ask");
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    const memory = memoryAccess(paths, config);
    const { intent, answer, context } = await bonobo({
      cwd: paths.root,
      message: text,
      intents: intents as Intent[],
      situation: flags.situation,
      conversation: flags.conversation,
      repoMap: planningMap(paths, config.ask.mapBytes, (e) => console.error(e)),
      memory: memory?.brief(text),
      recall: memory?.recall,
      model: config.ask.model ?? config.model,
      effort: config.ask.effort,
      maxTurns: config.ask.maxTurns,
      signal: ac.signal,
    });
    if (flags.json) console.log(JSON.stringify({ intent, answer, context }));
    else if (intent === "answer") console.log(answer);
    else console.log(`This is work for mandrill ${intent}. Nothing was changed.`);
  });

program
  .command("do")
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
  .option("--questions", "only ask what needs settling before the change; changes nothing")
  .option("--json", "print the run record (or the questions) as JSON")
  .action(
    async (
      task: string[],
      flags: { writes?: string[]; gate?: string[]; reads?: string[]; review: boolean; maxRepairs?: number; allowDirty?: boolean; questions?: boolean; json?: boolean },
      cmd: Command,
    ) => {
      const paths = repoPaths("do");
      const config = loadConfig(paths.config);
      checkModels(config, "do");
      const ac = new AbortController();
      process.once("SIGINT", () => ac.abort());
      const log = (line: string) => {
        if (!flags.json) console.error(line);
      };

      if (flags.questions) {
        printQuestions(
          await planQuestions(paths, config, silverbackQuestions, { goal: task.join(" "), purpose: "do", signal: ac.signal, onEvent: (e) => console.error(e) }),
          flags.json,
        );
        return;
      }
      const { record, recordPath } = await runWork(
        paths,
        config,
        { worker: runWorker, reviewer: howler, command: runCommandGate, permissions: permissions(paths.root, asker()) },
        {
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
        },
      );

      if (flags.json) console.log(JSON.stringify(record, null, 2));
      else console.log(renderRun(record, path.relative(paths.root, recordPath), undefined, runPoints(paths, record)));
      if (record.status !== "passed") process.exitCode = record.status === "failed" ? EXIT_GATE_FAILED : EXIT_ERROR;
      await remember(paths, config, chimp, () => finishedDo(paths, record), { signal: ac.signal, onEvent: log });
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
    if (flags.save) {
      const graph = loadDraft(paths, flags.save);
      savePlan(paths, graph);
      if (flags.json) console.log(JSON.stringify(graph, null, 2));
      else console.log(`Wrote plan ${graph.id}: ${path.relative(paths.root, path.join(graphDir(paths, graph.id), "plan.md"))}\nRun it with: mandrill run ${graph.id}`);
      return;
    }
    checkModels(config, "plan");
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
  .description("Merge a finished plan's branch mandrill/<plan> into the branch checked out, then delete it.")
  .argument("[plan]", "plan id (default: the newest plan)")
  .action((planId: string | undefined) => {
    const paths = repoPaths(); // no agents, so nothing for the ledger
    const id = planId ?? listGraphs(paths)[0];
    if (!id) throw new UsageError('No plans yet. Create one with mandrill plan "<goal>".');
    const r = mergePlan(paths, id);
    console.log(`Merged ${r.branch} into ${r.into} (${r.commit.slice(0, 9)}); the plan branch is deleted.`);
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
    checkModels(config, "run");
    const id = planId ?? listGraphs(paths)[0];
    if (!id) throw new UsageError('No plans yet. Create one with mandrill plan "<goal>".');
    const graph = loadGraph(paths, id);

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
    const result = await runGraph(paths, runConfig, graph, { worker: runWorker, reviewer: howler, command: runCommandGate, permissions: permissions(paths.root, asker()), explorer: gibbon, staffer: mandrill, rescuer: mandrillRescue }, {
      allowDirty: flags.allowDirty,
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
    await remember(paths, config, chimp, () => finishedRun(paths, result.graph, state), after);
    await updateKept(paths, config, mandrillKeep, result.graph, state, after);
  });

program
  .command("describe")
  .description("Write what the project is: Chimp reads the code and writes .mandrill/memory/DESCRIPTION.md, which planning starts from.")
  .argument("[about...]", "what you want it to say, in your own words: purpose, users, rules the code does not show")
  .action(async (about: string[]) => {
    const paths = repoPaths("describe");
    const config = loadConfig(paths.config);
    checkModels(config, "describe");
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    console.log(await describe(paths, config, describeProject, { about: about.join(" ").trim() || undefined, signal: ac.signal, onEvent: (e) => console.error(e) }));
  });

program
  .command("memory")
  .description("What the project remembers: where it stands, or the notes that match some words. Asks no model.")
  .argument("[words...]", "what to look for (default: the description, the project page, open plans, newer commits and the latest notes)")
  .action((words: string[]) => {
    const paths = repoPaths();
    const memory = memoryAccess(paths, loadConfig(paths.config));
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
  const paths = mandrillPaths(findRepoRoot(process.cwd()) ?? process.cwd());
  if (planId) loadGraph(paths, planId); // fail here, with the usual message, on an unknown id
  // Loaded only here, so other commands don't pay for React.
  const { runTui } = await import("./tui/app.js");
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
    console.log(await update({ name: packageName, current: version, packageDir: path.dirname(createRequire(import.meta.url).resolve("../package.json")), checkOnly: flags.check }));
  });

program
  .command("stats")
  .description("What agents, gates and runs cost and how they ended, from the ledger.")
  .option("--since <when>", 'only events since, e.g. "7d", "12h" or an ISO date')
  .option("--plan <id>", "only events of one plan, with a per-node table")
  .option("--json", "print the numbers as JSON")
  .action((flags: { since?: string; plan?: string; json?: boolean }) => {
    const out = statsCommand(repoPaths().ledger, flags);
    console.log(out.stdout);
    if (out.stderr) console.error(out.stderr);
  });

program
  .command("models")
  .description("The models the agents can use: Claude's, as Claude Code offers them to this account, or those of another provider.")
  .argument("[provider]", "list this provider's models (see mandrill providers)")
  .option("--json", "print them as JSON")
  .action(async (name: string | undefined, flags: { json?: boolean }) => {
    if (name) {
      const root = findRepoRoot(process.cwd());
      if (root) loadConfig(mandrillPaths(root).config);
      const provider = providers().find((p) => p.name === name);
      if (!provider) throw new UsageError(`There is no provider "${name}". Known: ${providers().map((p) => p.name).join(", ")}.`);
      const ids = (await externalModels(provider)).map((id) => `${name}/${id}`);
      console.log(flags.json ? JSON.stringify(ids, null, 2) : ids.join("\n"));
      return;
    }
    const models = await supportedModels(process.cwd());
    if (flags.json) console.log(JSON.stringify(models, null, 2));
    else for (const m of models) console.log(`${m.value.padEnd(22)} ${m.displayName.padEnd(22)} ${m.description}`);
  });

program
  .command("providers")
  .description('Model providers beside Claude, and whether their API key is set. Use a model as "<provider>/<model id>".')
  .action(() => {
    const root = findRepoRoot(process.cwd());
    if (root) loadConfig(mandrillPaths(root).config);
    for (const p of providers()) {
      const key = p.keyEnv === null ? "no key needed" : `${p.keyEnv} ${providerKey(p) === undefined ? "is not set" : "is set"}`;
      console.log(`${p.name.padEnd(12)} ${p.baseUrl.padEnd(58)} ${key}`);
    }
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
  const known = [UsageError, ConfigError, DiffError, ReviewInputError, AgentError, IndexStoreError, ScanError, WorkInputError, PlanError, GraphStoreError, GitError, StatsInputError, UpdateError].some((E) => err instanceof E);
  console.error(`mandrill: ${known ? (err as Error).message : (err as Error).stack ?? String(err)}`);
  if (err instanceof PlanError) for (const p of err.problems) console.error(`  - ${p}`);
  process.exitCode = EXIT_ERROR;
}
