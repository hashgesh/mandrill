import path from "node:path";
import picomatch from "picomatch";
import type { RememberRunner } from "../agents/chimp.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { branchExists, git, headCommit } from "../graph/git.js";
import { nodeRecords } from "../graph/kept.js";
import type { Graph, GraphState } from "../graph/schema.js";
import { summarize } from "../graph/troop.js";
import { keyRefused } from "../agents/openai.js";
import { SECRET_EXCLUDE } from "../index/files.js";
import type { GateResult } from "../work/gates.js";
import type { RunRecord } from "../work/run.js";
import { commitsSince } from "./access.js";
import { currentBlobs, loadNotes, loadProject, redact, saveMemory, type Note } from "./store.js";

/**
 * Writing the project memory: collects what a finished piece of work left on disk,
 * has Chimp turn it into a note and an updated PROJECT.md, and saves both. Memory is
 * never worth failing work over, so problems end as a warning.
 */

export interface FinishedWork {
  id: string;
  kind: Note["kind"];
  status: string;
  /** What Chimp is told. Not whether it is committed or merged: that changes right after, and access.ts reads it live. */
  digest: unknown;
  files: Note["files"];
}

/** Upper bound on what Chimp is sent about one piece of work. */
const MAX_DIGEST_CHARS = 60_000;

function failure(g: GateResult): unknown {
  switch (g.type) {
    case "contract":
      return { gate: "writes contract", violations: g.violations };
    case "command":
      return { gate: g.command, timedOut: g.timedOut, output: g.outputTail.slice(-1500) };
    case "review":
      return { gate: "Howler review", findings: g.blocking.map((f) => `${f.file}: ${f.title}. ${f.detail}`) };
  }
}

/** A run's attempts, with the gates each one passed (agents can't run them, and say so) and what the failed ones said. */
export const attemptsOf = (r: RunRecord) =>
  r.attempts.map((a) => ({
    agent: r.crewAgent ?? a.agent,
    summary: a.summary,
    notes: a.notes,
    passedGates: a.gates.filter((g) => g.passed).map((g) => (g.type === "command" ? g.command : g.type === "review" ? "Howler review" : "writes contract")),
    failedGates: a.gates.filter((g) => !g.passed).map(failure),
  }));

export function finishedDo(paths: MandrillPaths, record: RunRecord): FinishedWork {
  const blobs = currentBlobs(paths.root, record.files);
  return {
    id: record.id,
    kind: "do",
    status: record.status,
    digest: { command: "mandrill do", task: record.node.goal, status: record.status, reason: record.reason, files: record.files, attempts: attemptsOf(record) },
    files: record.files.map((f) => ({ path: f, blob: blobs.get(f) ?? null })),
  };
}

export function finishedRun(paths: MandrillPaths, graph: Graph, state: GraphState): FinishedWork {
  const sum = summarize(state);
  const status = !sum.done ? "unfinished" : state.finalReview?.passed === false ? "final review failed" : "passed";
  let files: Note["files"] = [];
  if (branchExists(paths.root, state.branch)) {
    const changed = git(paths.root, ["diff", "--name-only", "-z", `${state.baseCommit}...${state.branch}`]).stdout.split("\0").filter(Boolean);
    const tree = git(paths.root, ["ls-tree", "-r", "-z", state.branch]).stdout;
    const blobs = new Map(tree.split("\0").filter(Boolean).map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/[ \t]/)[2]!] as const));
    files = changed.map((f) => ({ path: f, blob: blobs.get(f) ?? null }));
  }
  return {
    id: graph.id,
    kind: "run",
    status,
    digest: {
      command: "mandrill run",
      plan: graph.id,
      status,
      goal: graph.goal,
      summary: graph.summary,
      decisions: graph.decisions,
      mustNot: graph.mustNot,
      finalReview: state.finalReview,
      files: files.map((f) => f.path),
      findings: graph.expansions.map((e) => e.findings),
      nodes: graph.nodes.map((n) => {
        const s = state.nodes[n.id];
        return { id: n.id, goal: n.goal.split("\n")[0], status: s?.status, reason: s?.reason, ...(s?.status === "passed" ? {} : { changes: "not kept: files this node wrote are not in the project" }), attempts: nodeRecords(paths, graph.id, n.id).flatMap(attemptsOf) };
      }),
    },
    files,
  };
}

/** Has Chimp record finished work. Never throws: failing to remember is a warning. */
export async function remember(
  paths: MandrillPaths,
  config: MandrillConfig,
  chimp: RememberRunner,
  collect: () => FinishedWork,
  opts: { /** The work did not pass. */ failed?: boolean; signal?: AbortSignal; onEvent?: (e: string) => void; now?: () => Date } = {},
): Promise<Note | null> {
  if (!config.memory.enabled || opts.signal?.aborted || keyRefused(config.memory.model ?? config.model)) return null;
  opts.onEvent?.(opts.failed ? "Chimp is noting what did not pass…" : "Chimp is updating the project memory…");
  try {
    const work = collect();
    const isSecret = picomatch(SECRET_EXCLUDE, { dot: true });
    const notes = loadNotes(paths);
    const previous = notes.find((n) => n.id === work.id);
    const { output, costUsd } = await chimp({
      work: redact(JSON.stringify(work.digest, null, 1)).slice(0, MAX_DIGEST_CHARS),
      project: redact(loadProject(paths)),
      previousNote: previous && JSON.stringify({ ...previous, files: undefined }, null, 1),
      commits: commitsSince(paths.root, notes[0]?.head).map(redact),
      model: config.memory.model ?? config.model,
      effort: effortOf(config, "small"),
      signal: opts.signal,
    });
    const note: Note = {
      version: 1,
      id: work.id,
      at: (opts.now ?? (() => new Date()))().toISOString(),
      kind: work.kind,
      status: work.status,
      head: headCommit(paths.root),
      title: redact(output.title),
      summary: redact(output.summary),
      decisions: output.decisions.map(redact),
      failed: output.failed.map(redact),
      open: output.open.map(redact),
      files: work.files.filter((f) => !isSecret(f.path)),
    };
    saveMemory(paths, note, redact(output.project));
    opts.onEvent?.(`Remembered in ${path.relative(paths.root, paths.memory)}/ ($${costUsd.toFixed(4)}).`);
    return note;
  } catch (err) {
    opts.onEvent?.(`warning: the project memory was not updated: ${(err as Error).message}`);
    return null;
  }
}
