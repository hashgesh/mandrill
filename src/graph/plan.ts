import type { PlanRunner } from "../agents/silverback.js";
import type { MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { buildRepoMap } from "../index/map.js";
import { IndexStoreError, loadIndex } from "../index/store.js";
import { record, withCtx } from "../obs/ledger.js";
import { newRunId } from "../work/run.js";
import { validateGraph, type Graph } from "./schema.js";
import { saveGraph } from "./store.js";

export class PlanError extends Error {
  constructor(
    message: string,
    readonly problems: string[],
  ) {
    super(message);
  }
}

/** The project's default gates, as told to planning agents. */
export function describeDefaultGates(config: MandrillConfig): string[] {
  return [...config.work.gates.map((c) => `command "${c}"`), ...(config.work.review ? ["Howler review"] : [])];
}

/** Asks Silverback for a graph; if code-level checks reject it, asks once more with the problems. */
export async function runPlan(
  paths: MandrillPaths,
  config: MandrillConfig,
  planner: PlanRunner,
  opts: { goal: string; signal?: AbortSignal; now?: () => Date; onEvent?: (e: string) => void },
): Promise<Graph> {
  const goal = opts.goal.trim();
  if (!goal) throw new PlanError('Give the goal as text, e.g. mandrill plan "add rate limiting to the API".', []);
  const now = opts.now ?? (() => new Date());
  const model = config.plan.model ?? config.model;

  let repoMap: string | undefined;
  try {
    const index = loadIndex(paths.index);
    if (index && Object.keys(index.entries).length > 0) repoMap = buildRepoMap(index, [], config.plan.mapBytes).text;
  } catch (err) {
    if (!(err instanceof IndexStoreError)) throw err;
    opts.onEvent?.(`warning: planning without the repository map: ${err.message}`);
  }

  const defaultGates = describeDefaultGates(config);
  let costUsd = 0;
  let previousErrors: string[] | undefined;
  let previousNodes: Graph["nodes"] | undefined;

  for (let attempt = 1; attempt <= 2; attempt++) {
    opts.onEvent?.(attempt === 1 ? "Silverback is planning…" : "Silverback is fixing the plan…");
    const run = await planner({
      cwd: paths.root,
      goal,
      repoMap,
      defaultGates,
      maxNodes: config.plan.maxNodes,
      previousErrors,
      previousNodes,
      model,
      effort: config.plan.effort,
      maxTurns: config.plan.maxTurns,
      signal: opts.signal,
    });
    costUsd += run.costUsd;
    const problems = validateGraph(run.output.nodes, { maxNodes: config.plan.maxNodes });
    if (problems.length === 0) {
      const created = now();
      const graph: Graph = {
        version: 1,
        id: newRunId(created),
        goal,
        summary: run.output.summary,
        createdAt: created.toISOString(),
        model,
        costUsd,
        nodes: run.output.nodes,
        expansions: [],
      };
      saveGraph(paths, graph);
      withCtx({ planId: graph.id }, () => record({ type: "plan", costUsd, nodes: graph.nodes.length }));
      return graph;
    }
    previousErrors = problems;
    previousNodes = run.output.nodes;
  }
  throw new PlanError(`Silverback's plan is still invalid after a retry ($${costUsd.toFixed(4)} spent).`, previousErrors ?? []);
}
