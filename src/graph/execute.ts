import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { ExploreRunner } from "../agents/gibbon.js";
import type { RescueRunner, StaffRunner } from "../agents/mandrill.js";
import type { MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { buildRepoMap } from "../index/map.js";
import { memoryAccess } from "../memory/access.js";
import { attemptsOf } from "../memory/remember.js";
import { record, withCtx } from "../obs/ledger.js";
import { IndexStoreError, loadIndex } from "../index/store.js";
import type { Finding } from "../review/findings.js";
import { runReview } from "../review/review.js";
import { dirtyPaths, runWork, type RunRecord, type WorkAgents } from "../work/run.js";
import { addWorktree, branchExists, deleteBranch, git, headCommit, identityArgs, removeWorktree, removeWorktreesOf, revParse, worktreesRoot } from "./git.js";
import { applyExpansion, nodeDepth, type ExpansionLimits } from "./expand.js";
import { agentFor, reassign, staffNodes, tidyAgent } from "./crew.js";
import { agentNotes } from "./open.js";
import { keptForStaffing } from "./kept.js";
import { describeDefaultGates } from "./plan.js";
import { validateGraph, type AgentSpec, type Crew, type Graph, type GraphState, type TaskNode } from "./schema.js";
import { graphDir, GraphStoreError, loadState, saveGraph, saveState } from "./store.js";
import { freshNodeState, resetForRun, runTroop, summarize, type NodeExecutor, type NodeOutcome } from "./troop.js";

/**
 * Runs a plan with Troop. Every node gets its own git worktree, branched from
 * the plan's branch (`mandrill/<plan id>`) as it is when the node starts, so it
 * sees the work of the nodes it depends on. A passed node is committed and
 * merged into the plan branch. The user's own checkout is never touched; the
 * result is the plan branch, to review and merge.
 */

export interface GraphRunOptions {
  /** Run even when the checkout has uncommitted changes (nodes start from HEAD and will not see them). */
  allowDirty?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: string) => void;
  now?: () => Date;
}

export interface GraphRunResult {
  state: GraphState;
  branch: string;
  /** The graph as it ended, including nodes added by explore nodes. */
  graph: Graph;
}

/** Work agents, plus Gibbon for explore nodes and Mandrill for the nodes they add and for stuck ones. */
export interface GraphAgents extends WorkAgents {
  explorer?: ExploreRunner;
  staffer?: StaffRunner;
  rescuer?: RescueRunner;
}

export function expansionLimits(config: MandrillConfig): ExpansionLimits {
  return { maxTotalNodes: config.explore.maxTotalNodes, maxNewNodes: config.explore.maxNewNodes, maxDepth: config.explore.maxDepth };
}

/** One line per node, for an explorer deciding what its new nodes depend on. */
export function graphOutline(graph: Graph, state: GraphState | null): string {
  return graph.nodes
    .map((n) => {
      const status = state?.nodes[n.id]?.status ?? "pending";
      const deps = n.dependsOn.length ? ` after ${n.dependsOn.join(", ")}` : "";
      const writes = n.writes.length ? ` writes ${n.writes.join(", ")}` : "";
      return `- ${n.id} [${n.kind}, ${status}]${deps}${writes}: ${firstLine(n.goal)}`;
    })
    .join("\n");
}

function firstLine(s: string): string {
  const line = s.split("\n")[0] ?? "";
  return line.length > 72 ? `${line.slice(0, 69)}...` : line;
}

/** Whether a worker (not its reviewer) used up its turns: the one way of dying that another agent may avoid. */
const ranOut = (message: string | null): boolean => /^(?!Howler ).*error_max_turns/.test(message ?? "");

/** Serializes merges into the plan branch. */
function mutex() {
  let tail = Promise.resolve();
  return <T>(fn: () => Promise<T> | T): Promise<T> => {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * The goal a node's agents (and its review) work from: the planner's node goal,
 * plus the user's original request. The planner rewrites goals into node-sized
 * pieces and can lose or soften a constraint on the way, so the original wins
 * wherever the two conflict.
 */
export function nodeGoal(graph: Graph, node: TaskNode): string {
  // The plan's checks for this node and its guardrails, so the worker (and Howler) hold it to them.
  const block = (head: string, items: string[] | undefined) => (items?.length ? `\n\n${head}\n${items.map((c) => `- ${c}`).join("\n")}` : "");
  const checks = block("Done when these checks pass:", node.acceptance) + block("The plan must not:", graph.mustNot);
  if (graph.nodes.length === 1 && node.goal.trim() === graph.goal.trim()) return node.goal + checks;
  const others = graph.nodes.filter((n) => n.id !== node.id);
  // Without the list, the original request makes another node's part look missing here (e.g. docs in a later node).
  const part = others.length
    ? [
        `This is one node ("${node.id}") of a larger plan. The other nodes and what they do:`,
        ...others.map((n) =>
          n.kind === "explore"
            ? `- ${n.id} (explores, then adds the work nodes it finds are needed; they cover what it investigates): ${n.goal.split("\n")[0]}`
            : `- ${n.id} (writes ${n.writes.join(", ") || "nothing"}): ${n.goal.split("\n")[0]}`,
        ),
        `Do only this node's part: it may change only ${node.writes.join(", ") || "nothing"}. A part of the request another node covers is not missing here.`,
        "",
        "",
      ].join("\n")
    : "";
  return [
    node.goal + checks,
    "",
    `${part}The user's original request is below. Its requirements and constraints take precedence over the wording above wherever they conflict; never treat the wording above as an exception to them.`,
    "<original_request>",
    graph.goal,
    "</original_request>",
  ].join("\n");
}

/**
 * The node that fixes a failed final review: its findings as the goal, after every other node. Its writes
 * are the files the findings are in, the existing files their text names ("the same applies to
 * src/b.ts"), and what the nodes that own those files may write: a fix often needs a test beside it. null when no finding names a file to fix.
 */
export function finalRepairNode(graph: Graph, findings: Finding[], exists: (rel: string) => boolean): TaskNode | null {
  const named = (f: Finding) => [f.title, f.detail, f.suggestion ?? ""].join(" ").match(/[\w.-]+(?:\/[\w.-]+)*\.\w+/g) ?? [];
  const files = [...new Set(findings.flatMap((f) => [f.file, ...named(f).filter(exists)]).filter(Boolean))];
  if (!files.length) return null;
  const owned = graph.nodes.filter((n) => n.writes.length && files.some((f) => picomatch(n.writes, { dot: true })(f))).flatMap((n) => n.writes);
  let id = "final-review-fixes";
  for (let n = 2; graph.nodes.some((x) => x.id === id); n++) id = `final-review-fixes-${n}`;
  return {
    id,
    kind: "work",
    goal: [
      "Fix these findings from Howler's review of the whole plan's change. Make the smallest change each one asks for and keep everything else, including behavior the other nodes built, as it is:",
      ...findings.map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} ${f.title}: ${f.detail}${f.suggestion ? ` Fix: ${f.suggestion}` : ""}`),
    ].join("\n"),
    dependsOn: graph.nodes.map((n) => n.id),
    writes: [...new Set([...files, ...owned])],
    reads: files,
    acceptance: [],
    gates: { commands: null, review: null },
  };
}

function repoMapFor(paths: MandrillPaths, config: MandrillConfig, focus: string[]): string | undefined {
  try {
    const index = loadIndex(paths.index);
    return index && Object.keys(index.entries).length ? buildRepoMap(index, focus, config.plan.mapBytes).text : undefined;
  } catch (err) {
    if (err instanceof IndexStoreError) return undefined;
    throw err;
  }
}

function focusFor(paths: MandrillPaths, node: TaskNode): string[] {
  if (node.reads.length === 0) return [];
  try {
    const index = loadIndex(paths.index);
    if (!index) return [];
    const match = picomatch(node.reads, { dot: true });
    return Object.keys(index.entries).filter((p) => match(p));
  } catch (err) {
    if (err instanceof IndexStoreError) return [];
    throw err;
  }
}

export async function runGraph(
  paths: MandrillPaths,
  config: MandrillConfig,
  graph: Graph,
  agents: GraphAgents,
  opts: GraphRunOptions = {},
): Promise<GraphRunResult> {
  const now = opts.now ?? (() => new Date());
  const root = paths.root;
  const branch = `mandrill/${graph.id}`;
  const log = opts.onEvent ?? (() => {});

  // graph.json may have been edited by hand since it was planned.
  const problems = validateGraph(graph.nodes, { maxNodes: Number.MAX_SAFE_INTEGER });
  if (problems.length) throw new GraphStoreError(`Plan ${graph.id} is not runnable:\n  - ${problems.join("\n  - ")}`);

  const dirty = dirtyPaths(root);
  if (dirty.length > 0 && !opts.allowDirty) {
    throw new GraphStoreError(
      `The checkout has ${dirty.length} uncommitted change(s). Nodes start from the last commit and would not see them. ` +
        `Commit first, or pass --allow-dirty to run without them.`,
    );
  }

  let state = loadState(paths, graph.id);
  if (!state) {
    const base = headCommit(root);
    if (!branchExists(root, branch)) git(root, ["branch", "-q", branch, base]);
    state = {
      version: 1,
      graphId: graph.id,
      branch,
      baseCommit: base,
      updatedAt: now().toISOString(),
      nodes: Object.fromEntries(graph.nodes.map((n) => [n.id, freshNodeState()])),
    };
    saveState(paths, state);
  } else if (!branchExists(root, branch)) {
    throw new GraphStoreError(`The plan's branch ${branch} no longer exists, so its finished nodes are gone. Plan again.`);
  }
  // A rerun must not show the previous run's final review as if it covered this one.
  if (state.finalReview) {
    state = { ...state, finalReview: null };
    saveState(paths, state);
  }

  const wtRoot = path.join(worktreesRoot(root), graph.id);
  const integration = path.join(wtRoot, "_integration");
  mkdirSync(wtRoot, { recursive: true });
  if (existsSync(integration)) removeWorktree(root, integration);
  addWorktree(root, integration, { branch });
  const serialize = mutex();

  const limits = expansionLimits(config);

  /** Runs Gibbon in a fresh worktree of the plan branch; the worktree only serves reading. */
  const explore = async (node: TaskNode, dir: string, live: () => Graph, signal: AbortSignal, nodeLog: (e: string) => void): Promise<NodeOutcome> => {
    const current = live();
    const recordPath = path.join(graphDir(paths, graph.id), "nodes", node.id, "explore.json");
    const relRecord = path.relative(root, recordPath);
    if (!agents.explorer) {
      return { status: "failed", reason: "No explorer is configured for explore nodes.", runRecord: null, commit: null, costUsd: 0 };
    }
    const base = {
      cwd: dir,
      planGoal: current.goal,
      node,
      graphOutline: graphOutline(current, loadState(paths, graph.id)),
      repoMap: repoMapFor(paths, config, focusFor(paths, node)),
      defaultGates: describeDefaultGates(config),
      maxNewNodes: limits.maxNewNodes,
      allowExplore: nodeDepth(current, node.id) + 1 < limits.maxDepth,
      model: config.explore.model ?? config.model,
      effort: config.explore.effort,
      maxTurns: config.explore.maxTurns,
      signal,
    };
    let costUsd = 0;
    let previousErrors: string[] | undefined;
    let previousNodes: TaskNode[] | undefined;
    const attempts: unknown[] = [];
    const save = (extra: Record<string, unknown>) => {
      mkdirSync(path.dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify({ node: node.id, costUsd, attempts, ...extra }, null, 2) + "\n");
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      nodeLog(attempt === 1 ? "Gibbon is exploring…" : "Gibbon is fixing its nodes…");
      let run: Awaited<ReturnType<ExploreRunner>>;
      try {
        run = await agents.explorer({ ...base, previousErrors, previousNodes });
      } catch (err) {
        // Keep what earlier attempts cost and found, whatever happened to this one.
        const message = (err as Error).message;
        save({ status: signal.aborted ? "cancelled" : "failed", error: message });
        return { status: signal.aborted ? "cancelled" : "failed", reason: message, runRecord: relRecord, commit: null, costUsd };
      }
      costUsd += run.costUsd;
      // Checked against the live graph: a parallel explore node may have grown it meanwhile.
      const check = applyExpansion(live(), node.id, run.output.nodes, { findings: run.output.findings, costUsd, at: "" }, limits);
      attempts.push({ findings: run.output.findings, nodes: run.output.nodes, problems: check.problems });
      if (check.problems.length === 0) {
        let staffed: Awaited<ReturnType<typeof staffNodes>>;
        try {
          staffed = await staffNodes(config, agents.staffer, {
            cwd: dir,
            goal: current.goal,
            nodes: run.output.nodes,
            known: live().crew,
            kept: keptForStaffing(paths),
            repoMap: base.repoMap,
            recall: memoryAccess(paths, config)?.recall,
            event: "Mandrill is staffing its nodes…",
            signal,
            onEvent: nodeLog,
          });
        } catch (err) {
          const message = (err as Error).message;
          save({ status: "cancelled", error: message });
          return { status: "cancelled", reason: message, runRecord: relRecord, commit: null, costUsd };
        }
        costUsd += staffed.costUsd;
        save({ status: "passed" });
        const n = run.output.nodes.length;
        return {
          status: "passed",
          reason: n ? `Found ${n} node(s) of work.` : "Found no further work.",
          runRecord: relRecord,
          commit: null,
          costUsd,
          expansion: { nodes: run.output.nodes, findings: run.output.findings, crew: staffed.crew },
        };
      }
      previousErrors = check.problems;
      previousNodes = run.output.nodes;
    }
    save({ status: "failed" });
    return {
      status: "failed",
      reason: `Gibbon's nodes were still invalid after a retry: ${(previousErrors ?? []).join(" ")}`,
      runRecord: relRecord,
      commit: null,
      costUsd,
    };
  };

  /** Every node runs in its own ledger context and ends with a node event. */
  const execute: NodeExecutor = (node, signal, live) =>
    withCtx({ planId: graph.id, nodeId: node.id }, async () => {
      const started = Date.now();
      const outcome = await executeNode(node, signal, live).catch((err: Error): NodeOutcome => ({
        status: signal.aborted ? "cancelled" : "failed",
        reason: err.message,
        runRecord: null,
        commit: null,
        costUsd: 0,
      }));
      record({
        type: "node",
        kind: node.kind,
        status: outcome.status,
        costUsd: outcome.costUsd,
        durationMs: Date.now() - started,
        ...(outcome.expansion ? { added: outcome.expansion.nodes.length } : {}),
      });
      return outcome;
    });

  /** Agents given to stuck nodes that Troop has not put into the graph yet, so two at once never share a name. */
  const rescued: AgentSpec[] = [];
  const nameRescued = (crew: Crew | undefined, nodeId: string, agent: AgentSpec): AgentSpec => {
    const known = [...(crew?.agents ?? []), ...rescued.filter((r) => !crew?.agents.some((a) => a.name === r.name))];
    const named = reassign({ agents: known, assignments: [] }, nodeId, agent).agent;
    rescued.push(named);
    return named;
  };

  /** Mandrill's view of a node whose repairs ran out: why, and an agent to try it with once more, if one would help. */
  const rescue = async (node: TaskNode, dir: string, goal: string, agent: AgentSpec | undefined, failed: RunRecord, live: () => Graph, signal: AbortSignal, nodeLog: (e: string) => void) => {
    const last = failed.attempts.at(-1);
    // Only what an agent did wrong: a gate that could not run would fail the next one too.
    if (!agents.rescuer || !config.crew.enabled || failed.status !== "failed" || (last && !ranOut(failed.reason) && last.changed.length > 0 && last.gates.every((g) => g.passed))) return null;
    nodeLog("Mandrill is rethinking its agent…");
    try {
      const { output, costUsd } = await agents.rescuer({
        cwd: dir,
        goal,
        node,
        agent,
        reason: failed.reason ?? "",
        attempts: JSON.stringify(attemptsOf(failed), null, 1).slice(0, 60_000),
        models: config.crew.models,
        recall: memoryAccess(paths, config)?.recall,
        model: config.crew.model ?? config.model,
        effort: config.crew.effort,
        maxTurns: config.crew.maxTurns,
        signal,
      });
      nodeLog(`Mandrill: ${output.diagnosis}`);
      return { diagnosis: output.diagnosis, costUsd, agent: output.agent && nameRescued(live().crew, node.id, tidyAgent(output.agent, config.crew.models)) };
    } catch (err) {
      nodeLog(`warning: no advice from Mandrill: ${(err as Error).message}`);
      return null;
    }
  };

  const executeNode: NodeExecutor = (node, signal, live) => tryNode(node, signal, live, agentFor(live(), node.id), config.crew.rescues);

  const tryNode = async (node: TaskNode, signal: AbortSignal, live: () => Graph, agent: AgentSpec | undefined, rescues: number): Promise<NodeOutcome> => {
    const dir = path.join(wtRoot, node.id);
    const nodeBranch = `${branch}--${node.id}`;
    const recordPath = path.join(graphDir(paths, graph.id), "nodes", node.id, "run.json");
    const relRecord = path.relative(root, recordPath);
    const nodeLog = (e: string) => log(`  [${node.id}] ${e}`);
    const fail = (status: NodeOutcome["status"], reason: string | null, costUsd: number, record: string | null): NodeOutcome => {
      if (!config.run.keepFailedWorktrees || status === "cancelled") {
        removeWorktree(root, dir);
        deleteBranch(root, nodeBranch);
      } else {
        nodeLog(`worktree kept for inspection: ${dir}`);
      }
      return { status, reason, runRecord: record, commit: null, costUsd };
    };

    // A leftover from an earlier, interrupted run is replaced.
    await serialize(() => {
      if (existsSync(dir)) removeWorktree(root, dir);
      removeWorktreesOf(root, nodeBranch); // also one left elsewhere by an older run
      deleteBranch(root, nodeBranch);
      addWorktree(root, dir, { branch: nodeBranch, create: revParse(root, branch) });
    });

    if (node.kind === "explore") {
      try {
        return await explore(node, dir, live, signal, nodeLog);
      } finally {
        removeWorktree(root, dir); // nothing to inspect: explorers write no files
        deleteBranch(root, nodeBranch);
      }
    }

    for (const d of config.run.shareDirs) {
      const src = path.join(root, d);
      const dest = path.join(dir, d);
      if (existsSync(src) && !existsSync(dest)) {
        mkdirSync(path.dirname(dest), { recursive: true });
        symlinkSync(src, dest, "dir");
      }
    }
    for (const cmd of config.run.setup) {
      nodeLog(`setup: ${cmd}`);
      const res = await agents.command(cmd, dir, config.work.gateTimeoutSec * 1000, signal);
      if (signal.aborted) return fail("cancelled", "Interrupted.", 0, null);
      if (!res.passed) return fail("failed", `Setup command "${cmd}" ${res.timedOut ? "timed out" : `exited with ${res.exitCode}`}.`, 0, null);
    }

    const goal = nodeGoal(live(), node);
    const { record } = await runWork({ ...paths, root: dir }, config, agents, {
      goal,
      agent,
      writes: node.writes,
      commands: node.gates.commands ?? undefined,
      review: node.gates.review ?? undefined,
      allowDirty: true, // a fresh worktree; snapshots tell the agent's changes from shared-dir symlinks
      recordPath,
      mapFocus: focusFor(paths, node),
      contextGlobs: node.reads,
      signal,
      onEvent: nodeLog,
    }).catch((err: Error) => {
      if (signal.aborted || !ranOut(err.message)) throw err;
      const record = JSON.parse(readFileSync(recordPath, "utf8")) as RunRecord;
      record.status = "failed"; // the agent's own failure, not a broken run
      writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
      return { record };
    });

    if (record.status !== "passed") {
      const help = rescues > 0 ? await rescue(node, dir, goal, agent, record, live, signal, nodeLog) : null;
      const spent = record.costUsd + (help?.costUsd ?? 0);
      if (signal.aborted) return fail("cancelled", "Interrupted.", spent, relRecord);
      if (help?.agent) {
        const again = help.agent;
        nodeLog(`trying again with ${again.name}`);
        let n = 1;
        while (existsSync(path.join(path.dirname(recordPath), `run-${n}.json`))) n++;
        renameSync(recordPath, path.join(path.dirname(recordPath), `run-${n}.json`)); // the next try writes run.json
        const next = await tryNode(node, signal, live, again, rescues - 1).catch((err: Error) =>
          fail(signal.aborted ? "cancelled" : "failed", err.message, 0, null),
        );
        return { ...next, agent: next.agent ?? again, costUsd: next.costUsd + spent };
      }
      return fail(record.status === "cancelled" ? "cancelled" : "failed", [record.reason, help?.diagnosis].filter(Boolean).join(" Mandrill: ") || null, spent, relRecord);
    }

    const identity = identityArgs(dir);
    let commit: string;
    try {
      // A path an agent created and a later attempt deleted is neither on disk nor tracked; skip it.
      const stageable = record.files.filter(
        (f) => existsSync(path.join(dir, f)) || git(dir, ["cat-file", "-e", `HEAD:${f}`], { ok: [0, 1, 128] }).status === 0,
      );
      if (stageable.length) git(dir, ["add", "-A", "--", ...stageable.map((f) => `:(literal)${f}`)]);
      if (git(dir, ["diff", "--cached", "--quiet"], { ok: [0, 1] }).status === 0) {
        // Gates passed but the agents' changes cancel out: nothing to merge.
        removeWorktree(root, dir);
        deleteBranch(root, nodeBranch);
        return { status: "passed", reason: "No net changes to commit.", runRecord: relRecord, commit: null, costUsd: record.costUsd };
      }
      git(dir, [
        ...identity,
        "commit",
        "-q",
        "--no-verify",
        "-m",
        `mandrill(${node.id}): ${firstLine(node.goal)}\n\nPlan ${graph.id}, node ${node.id}.`,
      ]);
      commit = revParse(dir, "HEAD");
    } catch (err) {
      return fail("failed", `Committing the node's changes failed: ${(err as Error).message}`, record.costUsd, relRecord);
    }

    const merged = await serialize(() => {
      const res = git(integration, [...identity, "merge", "--no-ff", "--no-verify", "-q", "-m", `mandrill: merge ${node.id}`, nodeBranch], {
        ok: [0, 1, 128],
      });
      if (res.status !== 0) {
        git(integration, ["merge", "--abort"], { ok: [0, 128] });
        return `Merging into ${branch} failed: ${(res.stdout + res.stderr).trim().split("\n").slice(-3).join(" ")}`;
      }
      return null;
    });
    if (merged) return fail("failed", merged, record.costUsd, relRecord);

    removeWorktree(root, dir);
    deleteBranch(root, nodeBranch); // its commit lives on in the plan branch
    return { status: "passed", reason: null, runRecord: relRecord, commit, costUsd: record.costUsd };
  };

  let finalGraph = graph;
  const troop = (g: Graph, s: GraphState) =>
    runTroop(g, s, {
      concurrency: config.run.concurrency,
      execute,
      signal: opts.signal,
      expansionLimits: limits,
      onGraphChange: (changed) => {
        finalGraph = changed;
        saveGraph(paths, changed); // before the state that mentions the new nodes
      },
      onChange: (changed) => saveState(paths, changed),
      onEvent: log,
      now,
    });
  try {
    state = await troop(graph, state);
    for (let repairs = 0; config.run.finalReview && !opts.signal?.aborted && summarize(state).done; repairs++) {
      log("final review: Howler is checking the whole plan");
      let blocking: Finding[] = [];
      try {
        const outcome = await runReview({ ...paths, root: integration }, config, agents.reviewer, {
          source: { kind: "base", ref: state.baseCommit },
          goal: finalGraph.goal,
          checks: [...new Set(finalGraph.nodes.flatMap((n) => (n.kind === "work" ? (n.gates.commands ?? config.work.gates) : [])))],
          notes: agentNotes(paths, finalGraph, state).map((n) => `${n.from}: ${n.text}`),
          signal: opts.signal,
        });
        if (outcome.kind === "reviewed") blocking = outcome.report.gate.blocking;
        state = {
          ...state,
          finalReview:
            outcome.kind === "empty"
              ? { passed: true, reportPath: null, findings: 0, costUsd: 0, error: null }
              : {
                  passed: outcome.report.gate.passed,
                  reportPath: path.relative(root, outcome.savedTo),
                  findings: outcome.report.gate.blocking.length,
                  costUsd: outcome.report.costUsd,
                  error: null,
                },
        };
      } catch (err) {
        state = {
          ...state,
          finalReview: { passed: false, reportPath: null, findings: 0, costUsd: 0, error: (err as Error).message },
        };
      }
      saveState(paths, state);
      if (state.finalReview?.passed || repairs >= config.run.finalRepairs) break;
      // A failed final review is fixed like a failed gate: by a node added to the graph, then the review again.
      const fix = finalRepairNode(finalGraph, blocking, (rel) => !rel.startsWith("..") && existsSync(path.join(integration, rel)));
      if (!fix) break;
      log(`final review: ${blocking.length} blocking finding(s); added ${fix.id} to fix them`);
      // Who wrote the file knows it best: the repair goes to its node's agent, when it has one.
      const owner = finalGraph.nodes.find((n) => agentFor(finalGraph, n.id) && picomatch(n.writes, { dot: true })(blocking[0]!.file));
      const crew = owner && finalGraph.crew ? { crew: { ...finalGraph.crew, assignments: [...finalGraph.crew.assignments, { node: fix.id, agent: agentFor(finalGraph, owner.id)!.name }] } } : {};
      finalGraph = { ...finalGraph, nodes: [...finalGraph.nodes, fix], ...crew };
      saveGraph(paths, finalGraph); // before the state that mentions the new node
      state = resetForRun(finalGraph, state);
      saveState(paths, state);
      state = await troop(finalGraph, state);
    }
  } finally {
    removeWorktree(root, integration);
  }
  return { state, branch, graph: finalGraph };
}
