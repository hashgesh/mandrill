import picomatch from "picomatch";
import { z } from "zod";

/** A node id: short, kebab-case, also used in branch and directory names. */
export const NODE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const TaskNodeSchema = z.object({
  id: z.string().regex(NODE_ID).max(48).describe("Short kebab-case id, unique in the graph, e.g. add-slugify"),
  kind: z
    .enum(["work", "explore"])
    .describe('"work" changes files; "explore" only investigates and adds the work nodes it finds are needed'),
  goal: z.string().min(1).describe("What this node must achieve, specific enough to implement and verify on its own"),
  dependsOn: z.array(z.string()).describe("Ids of nodes that must be finished first; empty if none"),
  writes: z
    .array(z.string())
    .describe("Repository-relative globs of files this node may create or modify; empty for explore nodes"),
  reads: z.array(z.string()).describe("Globs of files most relevant to this node; used to focus its context"),
  acceptance: z
    .array(z.string())
    .optional()
    .describe("Checks that prove the node is done without a person or a shell: a gate command that passes, a behavior and result a test in this node pins, or something seen by reading the files"),
  gates: z
    .object({
      commands: z.array(z.string()).nullable().describe("Shell commands that must exit 0, or null for the project defaults"),
      review: z.boolean().nullable().describe("Run the Howler review gate, or null for the project default"),
    })
    .describe("Overrides of the project's default gates"),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

/** What a plan says beside its nodes, for the person who approves it. */
export const PlanBriefSchema = z.object({
  scope: z.array(z.string()).describe("What the plan delivers, one item per line"),
  mustNot: z.array(z.string()).describe("What the plan must not do or add: guardrails against unrequested changes"),
  decisions: z.array(z.string()).describe("Each decision taken for the user (from their answers, or a default adopted), with its reason"),
  risks: z.array(z.string()).describe("What could go wrong and how the plan guards against it"),
  successCriteria: z.array(z.string()).describe("How the finished result as a whole is shown to meet the goal"),
});

export const PlanVerdictSchema = z.object({
  agent: z.enum(["orangutan", "baboon"]),
  okay: z.boolean(),
  summary: z.string(),
  issues: z.array(z.object({ node: z.string(), problem: z.string(), fix: z.string() })),
});
export type PlanVerdict = z.infer<typeof PlanVerdictSchema>;

export const PlanReviewSchema = z.object({
  rounds: z.number().int().nonnegative(),
  approved: z.boolean(),
  verdicts: z.array(PlanVerdictSchema),
});
export type PlanReview = z.infer<typeof PlanReviewSchema>;

/**
 * An agent Mandrill wrote: expertise for one kind of work, added to the worker's own rules. It holds no
 * tools, writes or gates on purpose; those come from the policy, the node and the config.
 */
export const AgentSpecSchema = z.object({
  name: z.string().regex(/^[a-z]+(?:-[a-z0-9]+)+$/).max(40).describe("A primate and the specialty, kebab-case, e.g. colobus-migrations"),
  specialty: z.string().min(1).max(200).describe("One line: the kind of work this agent is for"),
  instructions: z.string().min(1).max(6000).describe("The expertise: traps, invariants, code to follow, how such work is verified here"),
  model: z.string().nullable().describe("One of the allowed models, or null for the project's default"),
  effort: z.enum(["low", "medium", "high", "xhigh"]).describe("How hard the agent thinks, by the difficulty of the work"),
});
export type AgentSpec = z.infer<typeof AgentSpecSchema>;

export const AssignmentSchema = z.object({ node: z.string().describe("Node id"), agent: z.string().describe("Agent name") });
export const CrewSchema = z.object({ agents: z.array(AgentSpecSchema), assignments: z.array(AssignmentSchema) });
export type Crew = z.infer<typeof CrewSchema>;

export const ExpansionSchema = z.object({
  by: z.string(), // the explore node
  at: z.string(),
  findings: z.string(),
  added: z.array(z.string()),
  costUsd: z.number(),
});
export type Expansion = z.infer<typeof ExpansionSchema>;

export const GraphSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  goal: z.string(),
  summary: z.string(),
  // Optional: plans made before Silverback wrote a brief have none.
  ...PlanBriefSchema.partial().shape,
  /** Orangutan's and Baboon's verdicts on the plan, after the last review round; absent when it was not reviewed. */
  review: PlanReviewSchema.optional(),
  createdAt: z.string(),
  model: z.string(),
  costUsd: z.number(),
  nodes: z.array(TaskNodeSchema),
  /** The agents Mandrill wrote for the work nodes; a node without one is Capuchin's. */
  crew: CrewSchema.optional(),
  /** Nodes added while running, by explore nodes. */
  expansions: z.array(ExpansionSchema).default([]),
});
export type Graph = z.infer<typeof GraphSchema>;

export const NODE_STATUSES = ["pending", "running", "passed", "failed", "blocked", "cancelled"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const NodeStateSchema = z.object({
  status: z.enum(NODE_STATUSES),
  reason: z.string().nullable(),
  runRecord: z.string().nullable(),
  commit: z.string().nullable(),
  costUsd: z.number(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type NodeState = z.infer<typeof NodeStateSchema>;

export const GraphStateSchema = z.object({
  version: z.literal(1),
  graphId: z.string(),
  branch: z.string(),
  baseCommit: z.string(),
  updatedAt: z.string(),
  nodes: z.record(z.string(), NodeStateSchema),
  /** Howler's review of the whole plan branch, after every node passed. */
  finalReview: z
    .object({
      passed: z.boolean(),
      reportPath: z.string().nullable(),
      findings: z.number().int().nonnegative(),
      costUsd: z.number(),
      error: z.string().nullable(),
    })
    .nullable()
    .optional(),
});
export type GraphState = z.infer<typeof GraphStateSchema>;

// ---- static checks -----------------------------------------------------------

function base(glob: string): { base: string; isGlob: boolean } {
  const scan = picomatch.scan(glob);
  return { base: scan.base.replace(/\/$/, ""), isGlob: scan.isGlob };
}

function dirPrefix(a: string, b: string): boolean {
  return a === "" || b === "" || a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

/**
 * Conservative: true unless the two glob lists can be shown to touch disjoint
 * files. Literal paths are compared exactly; globs by their static base directory.
 */
export function writesMayOverlap(a: string[], b: string[]): boolean {
  for (const x of a) {
    for (const y of b) {
      const bx = base(x);
      const by = base(y);
      if (!bx.isGlob && !by.isGlob) {
        if (x === y) return true;
      } else if (!bx.isGlob) {
        if (picomatch(y, { dot: true })(x)) return true;
      } else if (!by.isGlob) {
        if (picomatch(x, { dot: true })(y)) return true;
      } else if (dirPrefix(bx.base, by.base)) {
        return true;
      }
    }
  }
  return false;
}

/** All ids reachable through dependsOn from `id` (its ancestors). */
export function ancestors(nodes: TaskNode[], id: string): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const stack = [...(byId.get(id)?.dependsOn ?? [])];
  while (stack.length) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.dependsOn ?? []));
  }
  return seen;
}

/** True when neither node depends (transitively) on the other, so they may run at the same time. */
export function independent(nodes: TaskNode[], a: string, b: string): boolean {
  return !ancestors(nodes, a).has(b) && !ancestors(nodes, b).has(a);
}

/** Problems that make a graph unrunnable. Empty when the graph is valid. */
export function validateGraph(nodes: TaskNode[], opts: { maxNodes: number }): string[] {
  const errors: string[] = [];
  if (nodes.length === 0) errors.push("The graph has no nodes.");
  if (nodes.length > opts.maxNodes) errors.push(`The graph has ${nodes.length} nodes; the limit is ${opts.maxNodes}.`);

  const ids = new Set<string>();
  for (const n of nodes) {
    if (ids.has(n.id)) errors.push(`Duplicate node id "${n.id}".`);
    ids.add(n.id);
  }
  for (const n of nodes) {
    if (n.kind === "work" && n.writes.length === 0) errors.push(`Work node "${n.id}" has no writes.`);
    if (n.kind === "explore" && n.writes.length > 0) errors.push(`Explore node "${n.id}" must not have writes; it changes no files.`);
  }
  for (const n of nodes) {
    const dupes = n.dependsOn.filter((d, i) => n.dependsOn.indexOf(d) !== i);
    for (const d of new Set(dupes)) errors.push(`Node "${n.id}" lists dependency "${d}" more than once.`);
    for (const d of new Set(n.dependsOn)) {
      if (d === n.id) errors.push(`Node "${n.id}" depends on itself.`);
      else if (!ids.has(d)) errors.push(`Node "${n.id}" depends on unknown node "${d}".`);
    }
  }
  if (errors.length) return errors;

  // Cycles (Kahn's algorithm).
  const indegree = new Map(nodes.map((n) => [n.id, n.dependsOn.length]));
  const queue = nodes.filter((n) => n.dependsOn.length === 0).map((n) => n.id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift() as string;
    visited++;
    for (const m of nodes) {
      if (!m.dependsOn.includes(id)) continue;
      const left = (indegree.get(m.id) ?? 0) - 1;
      indegree.set(m.id, left);
      if (left === 0) queue.push(m.id);
    }
  }
  if (visited < nodes.length) {
    const stuck = nodes.filter((n) => (indegree.get(n.id) ?? 0) > 0).map((n) => n.id);
    errors.push(`Dependency cycle among: ${stuck.join(", ")}.`);
    return errors;
  }

  // Nodes that may run in parallel must not write the same files.
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i] as TaskNode;
      const b = nodes[j] as TaskNode;
      if (independent(nodes, a.id, b.id) && writesMayOverlap(a.writes, b.writes)) {
        errors.push(
          `Nodes "${a.id}" and "${b.id}" can run in parallel but may write the same files ` +
            `(${a.writes.join(", ")} vs ${b.writes.join(", ")}). Make one depend on the other, or make their writes disjoint.`,
        );
      }
    }
  }
  return errors;
}

/** Topological layers: every node's dependencies are in earlier layers. Assumes a valid graph. */
export function waves(nodes: TaskNode[]): string[][] {
  const level = new Map<string, number>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = (id: string): number => {
    const known = level.get(id);
    if (known !== undefined) return known;
    const deps = byId.get(id)?.dependsOn ?? [];
    const d = deps.length ? Math.max(...deps.map(depth)) + 1 : 0;
    level.set(id, d);
    return d;
  };
  const out: string[][] = [];
  for (const n of nodes) {
    const d = depth(n.id);
    (out[d] ??= []).push(n.id);
  }
  return out;
}
