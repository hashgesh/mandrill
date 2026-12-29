import { existsSync } from "node:fs";
import type { StaffRunner } from "../agents/mandrill.js";
import type { PlanReviewer } from "../agents/plan-reviewers.js";
import type { Interview, PlanOutput, PlanRunner, QuestionsRunner } from "../agents/silverback.js";
import { asJob } from "../agents/working.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { buildRepoMap } from "../index/map.js";
import { IndexStoreError, loadIndex } from "../index/store.js";
import { memoryAccess } from "../memory/access.js";
import { record, withCtx } from "../obs/ledger.js";
import { staffNodes } from "./crew.js";
import { keptForStaffing } from "./kept.js";
import { validateGraph, type Graph, type PlanReview, type PlanVerdict } from "./schema.js";
import { graphDir, saveDraft, savePlan } from "./store.js";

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

export function planningMap(paths: MandrillPaths, maxBytes: number, onEvent?: (e: string) => void): string | undefined {
  try {
    const index = loadIndex(paths.index);
    if (index && Object.keys(index.entries).length > 0) return buildRepoMap(index, [], maxBytes).text;
  } catch (err) {
    if (!(err instanceof IndexStoreError)) throw err;
    onEvent?.(`warning: going on without the repository map: ${err.message}`);
  }
  return undefined;
}

/** Silverback's questions about a goal, before planning it. */
export async function planQuestions(
  paths: MandrillPaths,
  config: MandrillConfig,
  asker: QuestionsRunner,
  opts: { goal: string; purpose?: "plan" | "do"; signal?: AbortSignal; onEvent?: (e: string) => void },
): Promise<Interview> {
  const goal = opts.goal.trim();
  if (!goal) throw new PlanError('Give the goal as text, e.g. mandrill plan --questions "add rate limiting to the API".', []);
  const memory = memoryAccess(paths, config);
  opts.onEvent?.("Silverback is reading the code to see what it needs to ask…");
  const { questions, brief } = await asJob("silverback", "seeing what to ask", () => asker({
    cwd: paths.root,
    goal,
    purpose: opts.purpose ?? "plan",
    repoMap: planningMap(paths, config.plan.mapBytes, opts.onEvent),
    memory: memory?.brief(goal),
    recall: memory?.recall,
    model: config.plan.model ?? config.model,
    effort: effortOf(config),
    maxTurns: config.plan.maxTurns,
    signal: opts.signal,
  }));
  return { questions, brief };
}

/** The reviewers' blocking issues, as the feedback Silverback revises the plan with. */
export function reviewFeedback(verdicts: PlanVerdict[]): string {
  return verdicts
    .filter((v) => !v.okay)
    .map((v) => [`${v.agent === "orangutan" ? "Orangutan" : "Baboon"}: ${v.summary}`, ...v.issues.map((i) => `- ${i.node ? `[${i.node}] ` : ""}${i.problem} Fix: ${i.fix}`)].join("\n"))
    .join("\n\n");
}

/** The plan Silverback wrote, as the output it revises. */
const asOutput = (g: Graph): PlanOutput => ({
  name: g.id,
  summary: g.summary,
  scope: g.scope ?? [],
  mustNot: g.mustNot ?? [],
  decisions: g.decisions ?? [],
  risks: g.risks ?? [],
  successCriteria: g.successCriteria ?? [],
  nodes: g.nodes.map((n) => ({ ...n, acceptance: n.acceptance ?? [] })),
});

/** The plan's id: the name Silverback gave it, numbered when a plan of that name exists. */
function planId(paths: MandrillPaths, name: string): string {
  for (let n = 1; ; n++) {
    const id = n === 1 ? name : `${name}-${n}`;
    if (!existsSync(graphDir(paths, id))) return id;
  }
}

/**
 * Asks Silverback for a plan; if code-level checks reject it, asks once more with the problems.
 * With `reviewers`, they check it and Silverback fixes what they find, up to plan.reviewRounds rounds.
 * With `staffer`, Mandrill then gives each work node an agent.
 * With `revise`, the new plan is that one changed as `feedback` asks: a draft keeps its id, a saved plan gets a new one.
 * With `draft`, the plan is kept as a draft until savePlan; otherwise it is saved now.
 */
export async function runPlan(
  paths: MandrillPaths,
  config: MandrillConfig,
  planner: PlanRunner,
  opts: {
    goal: string;
    revise?: { graph: Graph; feedback: string; draft?: boolean };
    reviewers?: PlanReviewer[];
    /** Mandrill: gives the finished plan's work nodes their agents. */
    staffer?: StaffRunner;
    draft?: boolean;
    signal?: AbortSignal;
    now?: () => Date;
    onEvent?: (e: string) => void;
  },
): Promise<Graph> {
  const goal = (opts.revise?.graph.goal ?? opts.goal).trim();
  if (!goal) throw new PlanError('Give the goal as text, e.g. mandrill plan "add rate limiting to the API".', []);
  const userFeedback = opts.revise?.feedback.trim();
  if (opts.revise && !userFeedback) throw new PlanError("Say what to change in the plan.", []);
  const now = opts.now ?? (() => new Date());
  const model = config.plan.model ?? config.model;
  const repoMap = planningMap(paths, config.plan.mapBytes, opts.onEvent);
  const access = memoryAccess(paths, config);
  const memory = { memory: access?.brief(goal), recall: access?.recall };
  const defaultGates = describeDefaultGates(config);
  let costUsd = 0;

  // One plan from Silverback, retried once when Mandrill's checks reject it.
  const draft = async (feedback: string | undefined, previous: PlanOutput | undefined, event: string): Promise<PlanOutput> => {
    let previousErrors: string[] | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      opts.onEvent?.(attempt === 1 ? event : "Silverback is fixing the plan…");
      const run = await asJob("silverback", attempt > 1 ? "fixing the plan" : previous ? "revising the plan" : "planning", () => planner({
        cwd: paths.root,
        goal,
        repoMap,
        ...memory,
        defaultGates,
        maxNodes: config.plan.maxNodes,
        previousErrors,
        previous,
        // The changes asked for stay in the retry too, else fixing a check would drop them.
        ...(feedback ? { feedback: previousErrors ? `${feedback}\n\nAlso fix these problems Mandrill's checks found: ${previousErrors.join("; ")}` : feedback } : {}),
        model,
        effort: effortOf(config),
        maxTurns: config.plan.maxTurns,
        signal: opts.signal,
      }));
      costUsd += run.costUsd;
      const problems = validateGraph(run.output.nodes, { maxNodes: config.plan.maxNodes });
      if (problems.length === 0) return run.output;
      previousErrors = problems;
      previous = run.output;
    }
    throw new PlanError(`Silverback's plan is still invalid after a retry ($${costUsd.toFixed(4)} spent).`, previousErrors ?? []);
  };

  let output = await draft(userFeedback, opts.revise && asOutput(opts.revise.graph), userFeedback ? "Silverback is revising the plan…" : "Silverback is planning…");
  let review: PlanReview | undefined;
  const rounds = opts.reviewers?.length ? config.plan.reviewRounds : 0;
  for (let round = 1; round <= rounds; round++) {
    opts.onEvent?.(`Orangutan and Baboon are reviewing the plan (round ${round} of at most ${rounds})…`);
    const results = await Promise.all(
      opts.reviewers!.map((r) => r({ cwd: paths.root, goal, plan: output, repoMap, defaultGates, model, effort: effortOf(config), maxTurns: config.plan.maxTurns, signal: opts.signal })),
    );
    costUsd += results.reduce((sum, r) => sum + r.costUsd, 0);
    const verdicts = results.map((r) => r.verdict);
    review = { rounds: round, approved: verdicts.every((v) => v.okay), verdicts };
    for (const v of verdicts) opts.onEvent?.(`${v.agent === "orangutan" ? "Orangutan" : "Baboon"}: ${v.okay ? "okay" : "reject"}: ${v.summary}`);
    if (review.approved || round === rounds) break;
    output = await draft(reviewFeedback(verdicts), output, "Silverback is fixing what the reviewers found…");
  }

  const staffed = await staffNodes(config, opts.staffer, {
    cwd: paths.root,
    goal,
    nodes: output.nodes,
    known: opts.revise?.graph.crew,
    kept: keptForStaffing(paths),
    feedback: userFeedback,
    repoMap,
    ...memory,
    event: "Mandrill is assembling the crew…",
    signal: opts.signal,
    onEvent: opts.onEvent,
  });
  costUsd += staffed.costUsd;

  const created = now();
  const { name, ...rest } = output;
  const graph: Graph = {
    version: 1,
    id: opts.revise?.draft ? opts.revise.graph.id : planId(paths, name),
    goal,
    ...rest,
    ...(review ? { review } : {}),
    ...(staffed.crew ? { crew: staffed.crew } : {}),
    createdAt: created.toISOString(),
    model,
    costUsd,
    expansions: [],
  };
  if (opts.draft) saveDraft(paths, graph);
  else savePlan(paths, graph);
  withCtx({ planId: graph.id }, () => record({ type: "plan", costUsd, nodes: graph.nodes.length }));
  return graph;
}
