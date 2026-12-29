import { isDeepStrictEqual } from "node:util";
import type { StaffRequest, StaffRunner } from "../agents/mandrill.js";
import { ROSTER } from "../agents/roster.js";
import type { Recall } from "../agents/recall.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { AgentSpec, Crew, Graph, TaskNode } from "./schema.js";

/**
 * A plan's crew: the agents Mandrill wrote for its work nodes. Mandrill proposes,
 * this code checks. A node without an agent is Capuchin's, so a plan never
 * depends on staffing having worked.
 */

/** The agent assigned to a node; undefined = Capuchin. */
export function agentFor(graph: Graph, nodeId: string): AgentSpec | undefined {
  const name = graph.crew?.assignments.find((a) => a.node === nodeId)?.agent;
  return name === undefined ? undefined : graph.crew?.agents.find((a) => a.name === name);
}

/**
 * An agent's name and model made usable, since neither is worth losing its expertise over: the name of one of
 * Mandrill's own agents becomes another primate's, a model that is not allowed the default one.
 */
export function tidyAgent(agent: AgentSpec, models: string[]): AgentSpec {
  return { ...agent, name: tidyName(agent.name), model: agent.model !== null && models.includes(agent.model) ? agent.model : null };
}
function tidyName(name: string): string {
  const [primate, ...specialty] = name.split("-");
  return Object.hasOwn(ROSTER, primate!) ? ["saki", ...specialty].join("-") : name;
}

/** Problems that make a crew unusable for these nodes. Empty when it is valid. */
export function validateCrew(crew: Crew, nodes: TaskNode[]): string[] {
  const problems: string[] = [];
  const names = crew.agents.map((a) => a.name);
  for (const n of new Set(names.filter((x, i) => names.indexOf(x) !== i))) problems.push(`Agent "${n}" is defined more than once.`);
  for (const n of nodes) {
    const count = crew.assignments.filter((a) => a.node === n.id).length;
    if (count !== 1) problems.push(`Node "${n.id}" has ${count} agents; assign exactly one.`);
  }
  for (const a of crew.assignments) {
    if (!nodes.some((n) => n.id === a.node)) problems.push(`"${a.node}" is not a node that needs an agent.`);
    if (!names.includes(a.agent)) problems.push(`Node "${a.node}" is assigned to unknown agent "${a.agent}".`);
  }
  return problems;
}

/**
 * Adds the crew of nodes found while running. An agent already at work is never
 * changed: a different one under the same name joins under a numbered name.
 */
export function mergeCrew(crew: Crew | undefined, added: Crew): Crew {
  const agents = [...(crew?.agents ?? [])];
  const renamed = new Map<string, string>();
  for (const a of added.agents) {
    let name = a.name;
    for (let n = 2; agents.some((x) => x.name === name && !isDeepStrictEqual(x, { ...a, name })); n++) name = `${a.name}-${n}`;
    if (!agents.some((x) => x.name === name)) agents.push({ ...a, name });
    renamed.set(a.name, name);
  }
  return { agents, assignments: [...(crew?.assignments ?? []), ...added.assignments.map((a) => ({ ...a, agent: renamed.get(a.agent) ?? a.agent }))] };
}

/** The crew with a node given to another agent, and that agent as it is named there. */
export function reassign(crew: Crew | undefined, nodeId: string, agent: AgentSpec): { crew: Crew; agent: AgentSpec } {
  const rest = crew && { ...crew, assignments: crew.assignments.filter((a) => a.node !== nodeId) };
  const next = mergeCrew(rest, { agents: [agent], assignments: [{ node: nodeId, agent: agent.name }] });
  const name = next.assignments.at(-1)!.agent;
  return { crew: next, agent: next.agents.find((a) => a.name === name)! };
}

/**
 * Asks Mandrill for a crew for the work nodes among `nodes`; once more with the problems if the checks
 * reject it. Failing to staff is not fatal: without a crew, Capuchin does the work. Throws only when aborted.
 */
export async function staffNodes(
  config: MandrillConfig,
  staffer: StaffRunner | undefined,
  opts: { cwd: string; goal: string; nodes: TaskNode[]; known?: Crew; kept?: StaffRequest["kept"]; feedback?: string; repoMap?: string; memory?: string; recall?: Recall; event: string; signal?: AbortSignal; onEvent?: (e: string) => void },
): Promise<{ crew?: Crew; costUsd: number }> {
  const nodes = opts.nodes.filter((n) => n.kind === "work");
  let costUsd = 0;
  if (!staffer || !config.crew.enabled || nodes.length === 0) return { costUsd };
  // The models allowed may have changed since an agent was kept.
  const kept = opts.kept?.map((k) => ({ ...k, agent: tidyAgent(k.agent, config.crew.models) }));
  let previousErrors: string[] | undefined;
  let previous: Crew | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    opts.onEvent?.(attempt === 1 ? opts.event : `Mandrill is fixing its crew… (${previousErrors!.join(" ")})`);
    try {
      const run = await staffer({
        cwd: opts.cwd,
        goal: opts.goal,
        nodes,
        known: opts.known,
        kept,
        feedback: opts.feedback,
        repoMap: opts.repoMap,
        memory: opts.memory,
        recall: opts.recall,
        models: config.crew.models,
        previousErrors,
        previous,
        model: config.crew.model ?? config.model,
        effort: effortOf(config),
        maxTurns: config.crew.maxTurns,
        signal: opts.signal,
      });
      costUsd += run.costUsd;
      // Known agents may be assigned without being written again; one written again replaces the known one.
      const agents = run.output.agents.map((a) => tidyAgent(a, config.crew.models));
      const assignments = run.output.assignments.map((a) => ({ ...a, agent: tidyName(a.agent) }));
      const byName = new Map([...(kept ?? []).map((k) => k.agent), ...(opts.known?.agents ?? [])].map((a) => [a.name, a]));
      for (const a of agents) byName.delete(a.name);
      const used = [...byName.values(), ...agents].filter((a) => assignments.some((x) => x.agent === a.name));
      previous = { agents: used, assignments };
      previousErrors = validateCrew(previous, nodes);
      if (previousErrors.length === 0) return { crew: previous, costUsd };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      previousErrors = [(err as Error).message];
      break;
    }
  }
  opts.onEvent?.(`warning: no crew from Mandrill, Capuchin does the work: ${(previousErrors ?? []).join(" ")}`);
  return { costUsd };
}
