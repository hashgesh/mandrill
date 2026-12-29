import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { KeepRunner } from "../agents/mandrill.js";
import { asJob } from "../agents/working.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { redact } from "../memory/store.js";
import type { RunRecord } from "../work/run.js";
import { AgentSpecSchema, type AgentSpec, type Graph, type GraphState } from "./schema.js";
import { graphDir } from "./store.js";
import { summarize } from "./troop.js";

/**
 * The agents a project keeps, .mandrill/agents/<name>.json, meant to be committed.
 * Code measures: an agent's results come from its run records, and only one whose
 * nodes all passed, in a plan that passed, may be kept. Mandrill then chooses.
 */

const ResultSchema = z.object({
  plan: z.string(),
  at: z.string(),
  /** Tries at a node: one per node, plus one for each time Mandrill sent it back. */
  tries: z.number().int(),
  passed: z.number().int(),
  /** Passed without a repair. */
  firstTry: z.number().int(),
  repairs: z.number().int(),
  costUsd: z.number(),
});
type Result = z.infer<typeof ResultSchema>;

const KeptAgentSchema = z.object({
  version: z.literal(1),
  agent: AgentSpecSchema,
  /** Why Mandrill kept it. */
  reason: z.string(),
  /** Why Mandrill retired it; null while it is in use. */
  retired: z.string().nullable(),
  /** One entry per plan, oldest first. */
  results: z.array(ResultSchema),
});
export type KeptAgent = z.infer<typeof KeptAgentSchema>;

const MAX_RESULTS = 20;

/** Every kept agent, retired ones included. An unreadable file is skipped: a bad merge must not stop work. */
export function loadKept(paths: MandrillPaths): KeptAgent[] {
  if (!existsSync(paths.agents)) return [];
  return readdirSync(paths.agents)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => {
      try {
        return [KeptAgentSchema.parse(JSON.parse(readFileSync(path.join(paths.agents, f), "utf8")))];
      } catch {
        return [];
      }
    });
}

function saveKept(paths: MandrillPaths, kept: KeptAgent): void {
  mkdirSync(paths.agents, { recursive: true });
  const file = path.join(paths.agents, `${kept.agent.name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(kept, null, 2) + "\n");
  renameSync(tmp, file);
}

export const describeResult = (r: Result): string =>
  `${r.plan}: ${r.passed} of ${r.tries} tries passed, ${r.firstTry} without repair, ${r.repairs} repair(s), $${r.costUsd.toFixed(2)}`;

/** The agents in use, as Mandrill is shown them when it staffs a plan. */
export const keptForStaffing = (paths: MandrillPaths): { agent: AgentSpec; results: string[] }[] =>
  loadKept(paths)
    .filter((k) => k.retired === null)
    .map((k) => ({ agent: k.agent, results: k.results.map(describeResult) }));

/** A node's run records, oldest first: run-<n>.json for tries Mandrill sent back, then run.json. */
export function nodeRecords(paths: MandrillPaths, planId: string, nodeId: string): RunRecord[] {
  const dir = path.join(graphDir(paths, planId), "nodes", nodeId);
  if (!existsSync(dir)) return [];
  const order = (f: string) => Number(/-(\d+)/.exec(f)?.[1] ?? Infinity);
  return readdirSync(dir)
    .filter((f) => /^run(-\d+)?\.json$/.test(f))
    .sort((a, b) => order(a) - order(b))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(path.join(dir, f), "utf8")) as RunRecord];
      } catch {
        return [];
      }
    });
}

/** How each crew agent did in a plan, by name, from its nodes' run records. */
export function scoreCrew(paths: MandrillPaths, graph: Graph, at: string): Map<string, Result> {
  const scores = new Map<string, Result>();
  for (const n of graph.nodes) {
    for (const r of nodeRecords(paths, graph.id, n.id)) {
      if (!r.crewAgent || (r.status !== "passed" && r.status !== "failed")) continue; // interrupted or broken says nothing about the agent
      const s = scores.get(r.crewAgent) ?? { plan: graph.id, at, tries: 0, passed: 0, firstTry: 0, repairs: 0, costUsd: 0 };
      s.tries++;
      if (r.status === "passed") s.passed++;
      if (r.status === "passed" && r.attempts.length === 1) s.firstTry++;
      s.repairs += Math.max(0, r.attempts.length - 1);
      s.costUsd += r.costUsd;
      scores.set(r.crewAgent, s);
    }
  }
  return scores;
}

/**
 * After a run: records the results of the kept agents it used, and has Mandrill choose which new
 * agents to keep and which kept ones to retire. Asks only when there is something to decide.
 * Never throws: failing here is a warning.
 */
export async function updateKept(
  paths: MandrillPaths,
  config: MandrillConfig,
  keeper: KeepRunner,
  graph: Graph,
  state: GraphState,
  opts: { signal?: AbortSignal; onEvent?: (e: string) => void; now?: () => Date } = {},
): Promise<void> {
  if (!config.crew.enabled || !config.crew.maxKept || !graph.crew || opts.signal?.aborted) return;
  try {
    const scores = scoreCrew(paths, graph, (opts.now ?? (() => new Date()))().toISOString());
    const inUse = () => loadKept(paths).filter((k) => k.retired === null);
    const spec = new Map(graph.crew.agents.map((a) => [a.name, { ...a, instructions: redact(a.instructions) }]));
    // Kept under edited instructions, it no longer equals the plan's copy; the plan among its results then tells.
    const isKept = (name: string) => inUse().some((k) => k.agent.name === name && (isDeepStrictEqual(k.agent, spec.get(name)) || k.results.some((r) => r.plan === graph.id)));

    let keptFailed = false;
    for (const k of inUse()) {
      const score = scores.get(k.agent.name);
      if (!score || !isKept(k.agent.name)) continue;
      keptFailed ||= score.passed < score.tries;
      saveKept(paths, { ...k, results: [...k.results.filter((r) => r.plan !== graph.id), score].slice(-MAX_RESULTS) });
    }
    const planPassed = summarize(state).done && state.finalReview?.passed !== false;
    const candidates = [...scores].filter(([name, s]) => planPassed && spec.has(name) && s.passed === s.tries && !isKept(name));
    if (!candidates.length && !keptFailed) return;

    opts.onEvent?.("Mandrill is choosing the agents to keep…");
    const { output, costUsd } = await asJob("mandrill", "choosing the agents to keep", () => keeper({
      cwd: paths.root,
      candidates: candidates.map(([name, s]) => ({ agent: spec.get(name)!, result: describeResult(s) })),
      kept: keptForStaffing(paths),
      limit: config.crew.maxKept,
      model: config.crew.model ?? config.model,
      effort: effortOf(config),
      maxTurns: config.crew.maxTurns,
      signal: opts.signal,
    }));
    for (const { name, reason } of output.retire) {
      const k = inUse().find((x) => x.agent.name === name);
      if (!k) continue;
      saveKept(paths, { ...k, retired: reason });
      opts.onEvent?.(`Retired ${name}: ${reason}`);
    }
    for (const { name, reason, instructions } of output.keep) {
      const score = candidates.find(([n]) => n === name)?.[1];
      if (!score) continue; // not one that earned it
      if (inUse().filter((k) => k.agent.name !== name).length >= config.crew.maxKept) {
        opts.onEvent?.(`Not kept, the project has its ${config.crew.maxKept} agents: ${name}`);
        continue;
      }
      saveKept(paths, { version: 1, agent: { ...spec.get(name)!, instructions: redact(instructions) }, reason, retired: null, results: [score] });
      opts.onEvent?.(`Kept ${name}: ${reason}`);
    }
    opts.onEvent?.(`The project has ${inUse().length} agent(s) of its own ($${costUsd.toFixed(4)}).`);
  } catch (err) {
    opts.onEvent?.(`warning: the project's agents were not updated: ${(err as Error).message}`);
  }
}
