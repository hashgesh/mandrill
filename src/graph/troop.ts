import { applyExpansion, type ExpansionLimits } from "./expand.js";
import { mergeCrew, reassign } from "./crew.js";
import { writesMayOverlap, type AgentSpec, type Crew, type Graph, type GraphState, type NodeState, type TaskNode } from "./schema.js";

/**
 * Troop — the scheduler. Deterministic, no LLM: it starts every node whose
 * dependencies have passed, up to `concurrency` at a time, never two nodes with
 * overlapping writes at once, and marks nodes behind a failure as blocked.
 * State is handed to `onChange` after every transition, so a run can be resumed:
 * passed nodes are kept, everything else is tried again.
 *
 * An explore node that passes may return new nodes; Troop grafts them onto the
 * graph (applyExpansion), hands the new graph to `onGraphChange`, and schedules
 * them like any other node. A rejected expansion fails the explore node.
 */

export interface NodeOutcome {
  status: "passed" | "failed" | "cancelled";
  reason: string | null;
  runRecord: string | null;
  commit: string | null;
  costUsd: number;
  /** From explore nodes: the work they found is needed. */
  expansion?: { nodes: TaskNode[]; findings: string; crew?: Crew };
  /** The agent Mandrill gave the node after it got stuck, in place of the one assigned. */
  agent?: AgentSpec;
}

/** `graph()` returns the graph as it is right now; it grows as explore nodes finish. */
export type NodeExecutor = (node: TaskNode, signal: AbortSignal, graph: () => Graph) => Promise<NodeOutcome>;

export const DEFAULT_EXPANSION_LIMITS: ExpansionLimits = { maxTotalNodes: 20, maxNewNodes: 6, maxDepth: 2 };

export interface TroopOptions {
  concurrency: number;
  execute: NodeExecutor;
  signal?: AbortSignal;
  onChange?: (state: GraphState) => void;
  onGraphChange?: (graph: Graph) => void;
  expansionLimits?: ExpansionLimits;
  onEvent?: (event: string) => void;
  now?: () => Date;
}

export function freshNodeState(): NodeState {
  return { status: "pending", reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: null, finishedAt: null };
}

/** Prepares a state for (re)running: passed nodes stay passed, the rest go back to pending. */
export function resetForRun(graph: Graph, state: GraphState): GraphState {
  const nodes: GraphState["nodes"] = {};
  for (const n of graph.nodes) {
    const prev = state.nodes[n.id];
    nodes[n.id] = prev?.status === "passed" ? prev : { ...freshNodeState(), costUsd: prev?.costUsd ?? 0 };
  }
  return { ...state, nodes };
}

export async function runTroop(graph: Graph, initial: GraphState, opts: TroopOptions): Promise<GraphState> {
  const now = opts.now ?? (() => new Date());
  let current = graph;
  const state = resetForRun(current, initial);
  let byId = new Map(current.nodes.map((n) => [n.id, n]));
  const node = (id: string) => state.nodes[id] as NodeState;
  const changed = () => {
    state.updatedAt = now().toISOString();
    opts.onChange?.(state);
  };

  // A child signal per run, so stopping the run cancels every running node.
  const cancel = new AbortController();
  const onAbort = () => cancel.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const running = new Map<string, Promise<void>>();

  const markBlocked = () => {
    let again = true;
    while (again) {
      again = false;
      for (const n of current.nodes) {
        const s = node(n.id);
        if (s.status !== "pending") continue;
        const bad = n.dependsOn.find((d) => ["failed", "blocked"].includes(node(d).status));
        if (bad) {
          s.status = "blocked";
          s.reason = `Depends on "${bad}", which ${node(bad).status === "failed" ? "failed" : "is blocked"}.`;
          again = true;
        }
      }
    }
  };

  const ready = (): TaskNode[] =>
    current.nodes.filter((n) => {
      if (node(n.id).status !== "pending") return false;
      if (!n.dependsOn.every((d) => node(d).status === "passed")) return false;
      for (const r of running.keys()) {
        if (writesMayOverlap(n.writes, (byId.get(r) as TaskNode).writes)) return false;
      }
      return true;
    });

  const start = (n: TaskNode) => {
    const s = node(n.id);
    s.status = "running";
    s.reason = null;
    s.startedAt = now().toISOString();
    s.finishedAt = null;
    changed();
    opts.onEvent?.(`▶ ${n.id}`);
    const p = (async () => {
      let outcome: NodeOutcome;
      try {
        outcome = await opts.execute(n, cancel.signal, () => current);
      } catch (err) {
        outcome = {
          status: cancel.signal.aborted ? "cancelled" : "failed",
          reason: (err as Error).message,
          runRecord: null,
          commit: null,
          costUsd: 0,
        };
      }
      if (outcome.agent) {
        current = { ...current, crew: reassign(current.crew, n.id, outcome.agent).crew };
        opts.onGraphChange?.(current);
      }
      if (outcome.status === "passed" && outcome.expansion) {
        const res = applyExpansion(
          current,
          n.id,
          outcome.expansion.nodes,
          { findings: outcome.expansion.findings, costUsd: outcome.costUsd, at: now().toISOString() },
          opts.expansionLimits ?? DEFAULT_EXPANSION_LIMITS,
        );
        if (res.problems.length) {
          outcome = { ...outcome, status: "failed", reason: `Rejected the explored work: ${res.problems.join(" ")}` };
        } else {
          const { crew } = outcome.expansion;
          current = crew ? { ...res.graph, crew: mergeCrew(res.graph.crew, crew) } : res.graph;
          byId = new Map(current.nodes.map((m) => [m.id, m]));
          for (const id of outcome.expansion.nodes.map((m) => m.id)) state.nodes[id] = freshNodeState();
          opts.onGraphChange?.(current);
          if (outcome.expansion.nodes.length) opts.onEvent?.(`  [${n.id}] added: ${outcome.expansion.nodes.map((m) => m.id).join(", ")}`);
        }
      }
      Object.assign(s, {
        status: outcome.status,
        reason: outcome.reason,
        runRecord: outcome.runRecord ?? s.runRecord,
        commit: outcome.commit,
        costUsd: s.costUsd + outcome.costUsd,
        finishedAt: now().toISOString(),
      });
      running.delete(n.id);
      opts.onEvent?.(`${outcome.status === "passed" ? "✔" : outcome.status === "cancelled" ? "■" : "✘"} ${n.id}: ${outcome.status}${outcome.reason && outcome.status !== "cancelled" ? ` — ${outcome.reason}` : ""}`);
      changed();
    })();
    running.set(n.id, p);
  };

  try {
    changed();
    for (;;) {
      markBlocked();
      if (!cancel.signal.aborted) {
        for (const n of ready()) {
          if (running.size >= opts.concurrency) break;
          // Re-check: a node started in this loop may conflict with the next one.
          if ([...running.keys()].some((r) => writesMayOverlap(n.writes, (byId.get(r) as TaskNode).writes))) continue;
          start(n);
        }
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }
    markBlocked();
    changed();
    return state;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export interface GraphSummary {
  passed: number;
  failed: number;
  blocked: number;
  pending: number;
  cancelled: number;
  costUsd: number;
  done: boolean;
}

export function summarize(state: GraphState): GraphSummary {
  const all = Object.values(state.nodes);
  const count = (s: NodeState["status"]) => all.filter((n) => n.status === s).length;
  return {
    passed: count("passed"),
    failed: count("failed"),
    blocked: count("blocked"),
    pending: count("pending") + count("running"),
    cancelled: count("cancelled"),
    costUsd: all.reduce((sum, n) => sum + n.costUsd, 0),
    done: all.every((n) => n.status === "passed"),
  };
}
