import { validateGraph, type Graph, type TaskNode } from "./schema.js";

/**
 * Grafting the work an explore node found onto the graph. Pure and
 * deterministic: the explorer proposes nodes, this decides whether they fit.
 *
 * - Every new node depends on the explore node (it is the explore node's work).
 * - Nodes that depended on the explore node now also wait for every new node:
 *   "depends on X" means "depends on what X turned out to be".
 * - Depth is limited: nodes added by an explore node at depth d sit at depth
 *   d + 1, and explore nodes may only be added while d + 1 < maxDepth.
 * - The result must pass validateGraph as a whole.
 */

export interface ExpansionLimits {
  maxTotalNodes: number;
  maxNewNodes: number;
  maxDepth: number;
}

export interface ExpansionResult {
  graph: Graph;
  problems: string[];
}

/** 0 for planned nodes; one more than the explore node that added it otherwise. */
export function nodeDepth(graph: Graph, id: string): number {
  const exp = graph.expansions.find((e) => e.added.includes(id));
  return exp ? nodeDepth(graph, exp.by) + 1 : 0;
}

export function applyExpansion(
  graph: Graph,
  exploreId: string,
  proposed: TaskNode[],
  meta: { findings: string; costUsd: number; at: string },
  limits: ExpansionLimits,
): ExpansionResult {
  const problems: string[] = [];
  const explore = graph.nodes.find((n) => n.id === exploreId);
  if (!explore || explore.kind !== "explore") {
    return { graph, problems: [`"${exploreId}" is not an explore node of this plan.`] };
  }

  const record = (nodes: TaskNode[], ids: string[]): Graph => ({
    ...graph,
    nodes,
    expansions: [...graph.expansions, { by: exploreId, at: meta.at, findings: meta.findings, added: ids, costUsd: meta.costUsd }],
  });
  // "No further work" always fits, however large the plan already is.
  if (proposed.length === 0) return { graph: record(graph.nodes, []), problems: [] };

  const existing = new Set(graph.nodes.map((n) => n.id));
  for (const n of proposed) {
    if (existing.has(n.id)) problems.push(`New node id "${n.id}" is already used in the plan; choose another id.`);
  }
  if (proposed.length > limits.maxNewNodes) {
    problems.push(`${proposed.length} new nodes; an explore node may add at most ${limits.maxNewNodes}.`);
  }
  if (graph.nodes.length + proposed.length > limits.maxTotalNodes) {
    problems.push(`The plan would have ${graph.nodes.length + proposed.length} nodes; the limit is ${limits.maxTotalNodes}.`);
  }
  const depth = nodeDepth(graph, exploreId) + 1;
  if (depth >= limits.maxDepth) {
    for (const n of proposed.filter((p) => p.kind === "explore")) {
      problems.push(`Explore node "${n.id}" would be nested too deep (limit ${limits.maxDepth}); plan the work directly as work nodes.`);
    }
  }
  if (problems.length) return { graph, problems };

  const newIds = proposed.map((n) => n.id);
  const added = proposed.map((n) => ({ ...n, dependsOn: [...new Set([exploreId, ...n.dependsOn])] }));
  const rewired = graph.nodes.map((n) =>
    n.dependsOn.includes(exploreId) ? { ...n, dependsOn: [...new Set([...n.dependsOn, ...newIds])] } : n,
  );
  const nodes = [...rewired, ...added];
  const invalid = validateGraph(nodes, { maxNodes: limits.maxTotalNodes });
  if (invalid.length) return { graph, problems: invalid };
  return { graph: record(nodes, newIds), problems: [] };
}
