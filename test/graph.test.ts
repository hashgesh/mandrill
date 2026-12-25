import { existsSync, lstatSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildReviewPrompt, type ReviewRequest, type ReviewRunner } from "../src/agents/howler.js";
import { buildPlanPrompt, questionsPrompt, type PlanRequest, type PlanRunner } from "../src/agents/silverback.js";
import type { WorkerRequest, WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema, type MandrillConfig } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import { headCommit, worktreesRoot } from "../src/graph/git.js";
import { PlanError, planQuestions, runPlan } from "../src/graph/plan.js";
import type { PlanReviewer } from "../src/agents/plan-reviewers.js";
import { openPoints } from "../src/graph/open.js";
import { renderPlan, renderPlanMarkdown, renderState } from "../src/graph/render.js";
import { validateGraph, waves, writesMayOverlap, type Graph, type GraphState, type PlanVerdict, type TaskNode } from "../src/graph/schema.js";
import { GraphStoreError, graphDir, listGraphs, loadAnyPlan, loadGraph, loadState, savePlan } from "../src/graph/store.js";
import { freshNodeState, runTroop, summarize, type NodeExecutor } from "../src/graph/troop.js";
import type { CommandRunner } from "../src/work/gates.js";
import { run, taskOf, tempRepo } from "./helpers.js";

const node = (id: string, extra: Partial<TaskNode> = {}): TaskNode => ({
  id,
  kind: "work",
  goal: `do ${id}`,
  dependsOn: [],
  writes: [`src/${id}/**`],
  reads: [],
  gates: { commands: null, review: null },
  ...extra,
});

const graphOf = (nodes: TaskNode[], id = "g1"): Graph => ({
  version: 1,
  id,
  goal: "the goal",
  summary: "split it",
  createdAt: "2026-11-16T00:00:00.000Z",
  model: "m",
  costUsd: 0.5,
  nodes,
  expansions: [],
});

const stateOf = (graph: Graph): GraphState => ({
  version: 1,
  graphId: graph.id,
  branch: `mandrill/${graph.id}`,
  baseCommit: "0000000",
  updatedAt: "",
  nodes: Object.fromEntries(graph.nodes.map((n) => [n.id, freshNodeState()])),
});

// ---- static checks -------------------------------------------------------------

describe("writesMayOverlap", () => {
  it("compares literal paths exactly and globs by their base directory", () => {
    expect(writesMayOverlap(["src/a.ts"], ["src/a.ts"])).toBe(true);
    expect(writesMayOverlap(["src/a.ts"], ["src/b.ts"])).toBe(false);
    expect(writesMayOverlap(["src/a/**"], ["src/b/**"])).toBe(false);
    expect(writesMayOverlap(["src/**"], ["src/b/**"])).toBe(true);
    expect(writesMayOverlap(["src/a/**"], ["src/a/x.ts"])).toBe(true);
    expect(writesMayOverlap(["src/a/**"], ["src/ab/x.ts"])).toBe(false);
    expect(writesMayOverlap(["**"], ["README.md"])).toBe(true);
    expect(writesMayOverlap(["*.md"], ["src/x.ts"])).toBe(false); // a literal path is matched exactly
    expect(writesMayOverlap(["*.md"], ["docs/**"])).toBe(true); // conservative: a root-based glob overlaps everything
  });
});

describe("validateGraph", () => {
  const ok = (nodes: TaskNode[]) => validateGraph(nodes, { maxNodes: 8 });

  it("accepts a valid graph", () => {
    expect(ok([node("a"), node("b"), node("c", { dependsOn: ["a", "b"], writes: ["src/a/**"] })])).toEqual([]);
  });

  it("reports duplicate ids, unknown and self dependencies", () => {
    expect(ok([node("a"), node("a")])).toEqual(['Duplicate node id "a".']);
    expect(ok([node("a", { dependsOn: ["zzz"] })])).toEqual(['Node "a" depends on unknown node "zzz".']);
    expect(ok([node("a", { dependsOn: ["a"] })])).toEqual(['Node "a" depends on itself.']);
  });

  it("reports a repeated dependency as such, not as a cycle", () => {
    expect(ok([node("a"), node("x", { dependsOn: ["a", "a"] })])).toEqual(['Node "x" lists dependency "a" more than once.']);
  });

  it("reports cycles", () => {
    const errors = ok([node("a", { dependsOn: ["c"] }), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["b"] }), node("d")]);
    expect(errors).toEqual(["Dependency cycle among: a, b, c."]);
  });

  it("rejects parallel nodes with overlapping writes, but not ordered ones", () => {
    expect(ok([node("a", { writes: ["src/**"] }), node("b", { writes: ["src/b/**"] })])[0]).toMatch(/can run in parallel but may write the same files/);
    expect(ok([node("a", { writes: ["src/**"] }), node("b", { writes: ["src/b/**"], dependsOn: ["a"] })])).toEqual([]);
  });

  it("enforces the node limit and non-empty graphs", () => {
    expect(validateGraph([node("a"), node("b")], { maxNodes: 1 })).toEqual(["The graph has 2 nodes; the limit is 1."]);
    expect(ok([])).toEqual(["The graph has no nodes."]);
  });
});

describe("waves", () => {
  it("layers nodes after their dependencies", () => {
    expect(waves([node("c", { dependsOn: ["a", "b"] }), node("a"), node("b", { dependsOn: ["a"] })])).toEqual([["a"], ["b"], ["c"]]);
  });
});

// ---- Troop ---------------------------------------------------------------------

function fakeExecutor(results: Record<string, "passed" | "failed"> = {}, delayMs = 5) {
  const order: string[] = [];
  let active = 0;
  let maxActive = 0;
  const execute: NodeExecutor = async (n, signal) => {
    order.push(n.id);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, delayMs));
    active--;
    if (signal.aborted) return { status: "cancelled", reason: "Interrupted.", runRecord: null, commit: null, costUsd: 0.01 };
    const status = results[n.id] ?? "passed";
    return { status, reason: status === "failed" ? "gates failed" : null, runRecord: `r/${n.id}`, commit: status === "passed" ? `c-${n.id}` : null, costUsd: 0.1 };
  };
  return { execute, order, maxActive: () => maxActive };
}

describe("runTroop", () => {
  const diamond = graphOf([node("a"), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["a"] }), node("d", { dependsOn: ["b", "c"], writes: ["src/a/**"] })]);

  it("runs in dependency order with parallelism up to the limit", async () => {
    const ex = fakeExecutor();
    const state = await runTroop(diamond, stateOf(diamond), { concurrency: 2, execute: ex.execute });
    expect(ex.order[0]).toBe("a");
    expect(ex.order.slice(1, 3).sort()).toEqual(["b", "c"]);
    expect(ex.order[3]).toBe("d");
    expect(ex.maxActive()).toBe(2);
    expect(summarize(state)).toMatchObject({ passed: 4, done: true });
    expect(state.nodes.d?.commit).toBe("c-d");
  });

  it("respects concurrency 1", async () => {
    const ex = fakeExecutor();
    await runTroop(diamond, stateOf(diamond), { concurrency: 1, execute: ex.execute });
    expect(ex.maxActive()).toBe(1);
  });

  it("never runs nodes with overlapping writes together, even if independent", async () => {
    const g = graphOf([node("a", { writes: ["src/**"] }), node("b", { writes: ["src/b/**"] })]);
    const ex = fakeExecutor();
    await runTroop(g, stateOf(g), { concurrency: 4, execute: ex.execute });
    expect(ex.maxActive()).toBe(1);
  });

  it("blocks nodes behind a failure and keeps running independent ones", async () => {
    const g = graphOf([node("a"), node("b", { dependsOn: ["a"] }), node("c", { dependsOn: ["b"] }), node("x")]);
    const ex = fakeExecutor({ a: "failed" });
    const state = await runTroop(g, stateOf(g), { concurrency: 2, execute: ex.execute });
    expect(state.nodes.a?.status).toBe("failed");
    expect(state.nodes.b).toMatchObject({ status: "blocked", reason: 'Depends on "a", which failed.' });
    expect(state.nodes.c).toMatchObject({ status: "blocked", reason: 'Depends on "b", which is blocked.' });
    expect(state.nodes.x?.status).toBe("passed");
    expect(ex.order.sort()).toEqual(["a", "x"]);
  });

  it("resumes: keeps passed nodes and retries the rest, adding up cost", async () => {
    const g = graphOf([node("a"), node("b", { dependsOn: ["a"] })]);
    const first = await runTroop(g, stateOf(g), { concurrency: 1, execute: fakeExecutor({ b: "failed" }).execute });
    expect(first.nodes.b?.status).toBe("failed");
    const ex = fakeExecutor();
    const second = await runTroop(g, first, { concurrency: 1, execute: ex.execute });
    expect(ex.order).toEqual(["b"]);
    expect(second.nodes.b).toMatchObject({ status: "passed" });
    expect(second.nodes.b?.costUsd).toBeCloseTo(0.2);
    expect(second.nodes.a?.costUsd).toBeCloseTo(0.1);
  });

  it("on abort, cancels running nodes and leaves the rest pending", async () => {
    const g = graphOf([node("a"), node("b", { dependsOn: ["a"] })]);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 2);
    const state = await runTroop(g, stateOf(g), { concurrency: 1, execute: fakeExecutor({}, 30).execute, signal: ac.signal });
    expect(state.nodes.a?.status).toBe("cancelled");
    expect(state.nodes.b?.status).toBe("pending");
  });

  it("turns executor exceptions into failures and persists every transition", async () => {
    const g = graphOf([node("a")]);
    const saved: string[] = [];
    const state = await runTroop(g, stateOf(g), {
      concurrency: 1,
      execute: async () => {
        throw new Error("worktree exploded");
      },
      onChange: (s) => saved.push(s.nodes.a?.status ?? ""),
    });
    expect(state.nodes.a).toMatchObject({ status: "failed", reason: "worktree exploded" });
    expect(saved).toContain("running");
    expect(saved.at(-1)).toBe("failed");
  });
});

// ---- planning ---------------------------------------------------------------------

function fakePlanner(outputs: TaskNode[][]): PlanRunner & { calls: PlanRequest[] } {
  const calls: PlanRequest[] = [];
  const runner: PlanRunner = async (req) => {
    calls.push(req);
    const nodes = (outputs[calls.length - 1] ?? []).map((n) => ({ ...n, acceptance: n.acceptance ?? [] }));
    return { output: { name: "split", summary: "split", scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], nodes }, costUsd: 0.2, turns: 4 };
  };
  return Object.assign(runner, { calls });
}

describe("runPlan", () => {
  it("saves a valid plan", async () => {
    const paths = mandrillPaths(tempRepo());
    const planner = fakePlanner([[node("a"), node("b", { dependsOn: ["a"] })]]);
    const graph = await runPlan(paths, ConfigSchema.parse({ work: { gates: ["npm test"] } }), planner, { goal: "build it" });
    expect(planner.calls[0]?.defaultGates).toEqual(['command "npm test"', "Howler review"]);
    expect(loadGraph(paths, graph.id).nodes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(listGraphs(paths)).toEqual([graph.id]);
  });

  it("sends the problems back once and accepts the fix", async () => {
    const paths = mandrillPaths(tempRepo());
    const bad = [node("a", { dependsOn: ["b"] }), node("b", { dependsOn: ["a"] })];
    const planner = fakePlanner([bad, [node("a"), node("b", { dependsOn: ["a"] })]]);
    const graph = await runPlan(paths, ConfigSchema.parse({}), planner, { goal: "g" });
    expect(planner.calls[1]?.previousErrors).toEqual(["Dependency cycle among: a, b."]);
    expect(planner.calls[1]?.previous?.nodes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(graph.costUsd).toBeCloseTo(0.4);
  });

  it("gives up after one retry", async () => {
    const paths = mandrillPaths(tempRepo());
    const planner = fakePlanner([[], []]);
    await expect(runPlan(paths, ConfigSchema.parse({}), planner, { goal: "g" })).rejects.toThrow(PlanError);
    expect(listGraphs(paths)).toEqual([]);
  });

  it("revises a plan as the user says, as a new plan, keeping the feedback through a retry", async () => {
    const paths = mandrillPaths(tempRepo());
    const first = await runPlan(paths, ConfigSchema.parse({}), fakePlanner([[node("a")]]), { goal: "the goal" });
    const bad = [node("a", { dependsOn: ["b"] }), node("b", { dependsOn: ["a"] })];
    const planner = fakePlanner([bad, [node("a"), node("b", { dependsOn: ["a"] })]]);
    const revised = await runPlan(paths, ConfigSchema.parse({}), planner, { goal: "", revise: { graph: first, feedback: "split out b" } });
    expect(planner.calls[0]).toMatchObject({ goal: "the goal", feedback: "split out b" });
    expect(planner.calls[0]?.previous?.nodes.map((n) => n.id)).toEqual(["a"]);
    expect(planner.calls[1]?.feedback).toMatch(/^split out b\n\nAlso fix these problems.*Dependency cycle/);
    expect(revised.id).not.toBe(first.id);
    expect(revised.goal).toBe("the goal");
    expect(listGraphs(paths).sort()).toEqual([first.id, revised.id].sort());
    await expect(runPlan(paths, ConfigSchema.parse({}), planner, { goal: "", revise: { graph: first, feedback: " " } })).rejects.toThrow(/what to change/);
  });
});

/** A plan reviewer that answers with these verdicts in turn (okay once they run out). */
function fakeReviewer(agent: PlanVerdict["agent"], verdicts: Omit<PlanVerdict, "agent">[]): PlanReviewer & { seen: string[][] } {
  const seen: string[][] = [];
  const reviewer: PlanReviewer = async (req) => {
    seen.push(req.plan.nodes.map((n) => n.id));
    return { verdict: { agent, ...(verdicts[seen.length - 1] ?? { okay: true, summary: "fine", issues: [] }) }, costUsd: 0.05 };
  };
  return Object.assign(reviewer, { seen });
}

describe("plan review", () => {
  const reject = { okay: false, summary: "a gap", issues: [{ node: "a", problem: "the docs are not covered.", fix: "add a docs node." }] };

  it("has Silverback fix what a reviewer rejects, until both approve", async () => {
    const paths = mandrillPaths(tempRepo());
    const planner = fakePlanner([[node("a")], [node("a"), node("docs", { dependsOn: ["a"] })]]);
    const gaps = fakeReviewer("orangutan", [reject]);
    const exec = fakeReviewer("baboon", []);
    const graph = await runPlan(paths, ConfigSchema.parse({}), planner, { goal: "g", reviewers: [gaps, exec] });
    expect(planner.calls[1]?.feedback).toBe("Orangutan: a gap\n- [a] the docs are not covered. Fix: add a docs node.");
    expect(planner.calls[1]?.previous?.nodes.map((n) => n.id)).toEqual(["a"]);
    expect(exec.seen).toEqual([["a"], ["a", "docs"]]); // both review every round
    expect(graph.review).toMatchObject({ rounds: 2, approved: true });
    expect(graph.costUsd).toBeCloseTo(0.2 * 2 + 0.05 * 4);
  });

  it("stops after plan.reviewRounds and keeps the last verdicts", async () => {
    const paths = mandrillPaths(tempRepo());
    const planner = fakePlanner([[node("a")], [node("a")]]);
    const graph = await runPlan(paths, ConfigSchema.parse({ plan: { reviewRounds: 2 } }), planner, {
      goal: "g",
      reviewers: [fakeReviewer("orangutan", [reject, reject, reject]), fakeReviewer("baboon", [])],
    });
    expect(planner.calls).toHaveLength(2); // no fix after the last round
    expect(graph.review).toMatchObject({ rounds: 2, approved: false });
    expect(graph.review?.verdicts.find((v) => v.agent === "orangutan")?.okay).toBe(false);
  });

  it("is skipped with reviewRounds 0", async () => {
    const paths = mandrillPaths(tempRepo());
    const gaps = fakeReviewer("orangutan", [reject]);
    const graph = await runPlan(paths, ConfigSchema.parse({ plan: { reviewRounds: 0 } }), fakePlanner([[node("a")]]), { goal: "g", reviewers: [gaps] });
    expect(gaps.seen).toEqual([]);
    expect(graph.review).toBeUndefined();
  });
});

describe("plan drafts and names", () => {
  it("names a plan as Silverback did, numbered when the name is taken", async () => {
    const paths = mandrillPaths(tempRepo());
    const first = await runPlan(paths, ConfigSchema.parse({}), fakePlanner([[node("a")]]), { goal: "g" });
    const second = await runPlan(paths, ConfigSchema.parse({}), fakePlanner([[node("a")]]), { goal: "g" });
    expect([first.id, second.id]).toEqual(["split", "split-2"]);
  });

  it("keeps a draft out of the plans until it is saved, with its plan.md", async () => {
    const paths = mandrillPaths(tempRepo());
    const draft = await runPlan(paths, ConfigSchema.parse({}), fakePlanner([[node("a")]]), { goal: "g", draft: true });
    expect(listGraphs(paths)).toEqual([]);
    expect(loadAnyPlan(paths, draft.id).draft).toBe(true);
    // Revising a draft keeps its name; it is still the same unwritten plan.
    const revised = await runPlan(paths, ConfigSchema.parse({}), fakePlanner([[node("a"), node("b")]]), {
      goal: "",
      revise: { ...loadAnyPlan(paths, draft.id), feedback: "add b" },
      draft: true,
    });
    expect(revised.id).toBe(draft.id);
    savePlan(paths, revised);
    expect(listGraphs(paths)).toEqual([draft.id]);
    expect(loadAnyPlan(paths, draft.id)).toMatchObject({ draft: false, graph: { nodes: [{ id: "a" }, { id: "b" }] } });
    expect(existsSync(path.join(graphDir(paths, draft.id), "draft.json"))).toBe(false);
    expect(existsSync(path.join(graphDir(paths, draft.id), "plan.md"))).toBe(true);
  });

  it("writes the plan file with the brief, the tasks and their checks, and the review", () => {
    const md = renderPlanMarkdown({
      version: 1,
      id: "add-slugify",
      goal: "add slugify",
      summary: "One node adds slugify with tests.",
      scope: ["slugify(s) in src/strings.js"],
      mustNot: ["add a dependency"],
      decisions: ["Lower-case the result: the user said so."],
      risks: [],
      successCriteria: ["npm test passes with the new cases"],
      review: { rounds: 1, approved: true, verdicts: [{ agent: "baboon", okay: true, summary: "Executable.", issues: [] }] },
      createdAt: "2026-11-21T00:00:00.000Z",
      model: "m",
      costUsd: 0.5,
      nodes: [node("slugify", { acceptance: ["npm test -- strings passes"] }), node("docs", { dependsOn: ["slugify"] })],
      expansions: [],
    });
    for (const part of [
      "# add-slugify",
      "## TL;DR\n\nOne node adds slugify with tests.",
      "**Decisions made for you**\n\n- Lower-case the result: the user said so.",
      "### Must not\n\n- add a dependency",
      "### Wave 1\n\n- [ ] 1. **slugify**",
      "  - Acceptance:\n    - npm test -- strings passes",
      "### Wave 2\n\n- [ ] 2. **docs**",
      "  - Depends on: slugify",
      "## Risks\n\n- (none)",
      "Approved after 1 round(s).\n\n- **Baboon**: okay. Executable.",
    ])
      expect(md).toContain(part);
  });
});

describe("planQuestions", () => {
  it("asks Silverback what it needs to know, with the plan settings", async () => {
    const paths = mandrillPaths(tempRepo());
    const calls: unknown[] = [];
    const asked = [{ question: "Which store?", options: ["redis", "in memory"] }];
    const asker = async (req: unknown) => (calls.push(req), { questions: asked, brief: "", costUsd: 0.01 });
    const interview = await planQuestions(paths, ConfigSchema.parse({ plan: { model: "m-plan" } }), asker, { goal: " add a cache " });
    expect(interview).toEqual({ questions: asked, brief: "" });
    expect(calls[0]).toMatchObject({ goal: "add a cache", model: "m-plan", cwd: paths.root, purpose: "plan" });
    await planQuestions(paths, ConfigSchema.parse({}), asker, { goal: "fix the typo", purpose: "do" });
    expect(calls[1]).toMatchObject({ purpose: "do" });
    await expect(planQuestions(paths, ConfigSchema.parse({}), asker, { goal: "  " })).rejects.toThrow(PlanError);
  });
});

// ---- running a plan in git worktrees ----------------------------------------------------

/** A fake worker that writes, for the node named in its prompt, the files `files[id]` lists. */
function graphWorker(files: Record<string, (cwd: string) => void>): WorkerRunner & { calls: WorkerRequest[] } {
  const calls: WorkerRequest[] = [];
  const runner: WorkerRunner = async (req) => {
    calls.push(req);
    const id = Object.keys(files).find((k) => taskOf(req.prompt) === `do ${k}`);
    if (id) files[id]?.(req.cwd);
    return { output: { summary: `did ${id}`, filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 2, durationMs: 1 };
  };
  return Object.assign(runner, { calls });
}

const put = (rel: string, content: string) => (cwd: string) => {
  mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  writeFileSync(path.join(cwd, rel), content);
};
const passReview: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0.01, turns: 1, durationMs: 1 });
const passCommand: CommandRunner = async (command) => ({ type: "command", command, passed: true, exitCode: 0, timedOut: false, outputTail: "", durationMs: 1 });

function cfg(extra: Record<string, unknown> = {}): MandrillConfig {
  return ConfigSchema.parse({ run: { concurrency: 2, ...extra } });
}

describe("nodeGoal", () => {
  it("always carries the user's original request, unless the node goal is that request", async () => {
    const { nodeGoal } = await import("../src/graph/execute.js");
    const single = graphOf([node("a", { goal: "rewritten by the planner" })]);
    const text = nodeGoal(single, single.nodes[0]!);
    expect(text).toContain("rewritten by the planner");
    expect(text).toContain("<original_request>\nthe goal\n</original_request>");
    expect(text).toContain("take precedence");
    expect(text).not.toContain("larger plan");
    const same = graphOf([node("a", { goal: "the goal" })]);
    expect(nodeGoal(same, same.nodes[0]!)).toBe("the goal");
  });

  it("names the other nodes' parts, so they do not count as missing from this one", async () => {
    const { nodeGoal } = await import("../src/graph/execute.js");
    const g = graphOf([node("impl", { goal: "implement it" }), node("docs", { goal: "document it in the Readme\nmore", writes: ["Readme.md"], dependsOn: ["impl"] })]);
    const text = nodeGoal(g, g.nodes[0]!);
    expect(text).toContain("- docs (writes Readme.md): document it in the Readme\n");
    expect(text).not.toContain("- impl");
    expect(text).toContain("it may change only src/impl/**. A part of the request another node covers is not missing here.");
    expect(text).toContain("<original_request>\nthe goal\n</original_request>");
  });

  it("says an explore node will add the work it investigates, so that work does not look missing", async () => {
    const { nodeGoal } = await import("../src/graph/execute.js");
    const g = graphOf([node("impl", { goal: "implement it" }), node("audit", { kind: "explore", writes: [], goal: "find the docs that need updating\nmore" })]);
    expect(nodeGoal(g, g.nodes[0]!)).toContain("- audit (explores, then adds the work nodes it finds are needed; they cover what it investigates): find the docs that need updating\n");
  });

  it("hands the worker the node's acceptance checks and the plan's guardrails", async () => {
    const { nodeGoal } = await import("../src/graph/execute.js");
    const g = { ...graphOf([node("a", { goal: "the goal", acceptance: ["npm test passes"] })]), mustNot: ["add a dependency"] };
    expect(nodeGoal(g, g.nodes[0]!)).toBe("the goal\n\nDone when these checks pass:\n- npm test passes\n\nThe plan must not:\n- add a dependency");
  });
});

describe("runGraph", () => {
  it("runs nodes in worktrees, lets dependents see their dependencies, and merges into the plan branch", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a"), node("b"), node("c", { dependsOn: ["a", "b"] })]);
    let cSawA = false;
    const worker = graphWorker({
      a: put("src/a/a.ts", "export const a = 1;\n"),
      b: put("src/b/b.ts", "export const b = 2;\n"),
      c: (cwd) => {
        cSawA = existsSync(path.join(cwd, "src/a/a.ts")) && existsSync(path.join(cwd, "src/b/b.ts"));
        put("src/c/c.ts", "export const c = 3;\n")(cwd);
      },
    });

    const { state, branch } = await runGraph(paths, cfg(), g, { worker, reviewer: passReview, command: passCommand });

    expect(summarize(state)).toMatchObject({ passed: 3, done: true });
    expect(cSawA).toBe(true);
    expect(branch).toBe("mandrill/g1");
    const files = run(root, "ls-tree", "-r", "--name-only", branch).trim().split("\n").sort();
    expect(files).toEqual(["app.ts", "src/a/a.ts", "src/b/b.ts", "src/c/c.ts"]);
    // The user's checkout is untouched and no worktrees are left behind.
    expect(existsSync(path.join(root, "src"))).toBe(false);
    expect(run(root, "status", "--porcelain")).toBe("?? .mandrill/\n"); // only Mandrill's own state (no init here)
    expect(run(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(run(root, "log", "--format=%s", branch)).toContain("mandrill(c): do c");
    expect(loadState(paths, "g1")?.nodes.c?.runRecord).toBe(".mandrill/graphs/g1/nodes/c/run.json");
    // Every node's goal says which plan it belongs to.
    expect(worker.calls[0]?.prompt).toContain("<original_request>\nthe goal\n</original_request>");
    expect(worker.calls[0]?.prompt).toContain('This is one node ("a") of a larger plan');
  });

  it("reviews the whole plan branch after every node passes", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    const labels: string[] = [];
    const goals: string[] = [];
    const reviewer: ReviewRunner = async (req) => {
      labels.push(req.diffLabel);
      goals.push(req.goal ?? "");
      const final = req.diffLabel.endsWith("...HEAD");
      return {
        output: {
          summary: final ? "a requirement is missing" : "ok",
          findings: final
            ? [{ severity: "major" as const, category: "scope", file: "src/a/a.ts", line: 1, title: "missing part", detail: "the goal asks for more", suggestion: null }]
            : [],
        },
        costUsd: 0.02,
        turns: 1,
        durationMs: 1,
      };
    };
    const { state } = await runGraph(paths, cfg({ finalRepairs: 0 }), g, { worker: graphWorker({ a: put("src/a/a.ts", "a\n") }), reviewer, command: passCommand });

    expect(state.nodes.a?.status).toBe("passed");
    expect(state.finalReview).toMatchObject({ passed: false, findings: 1, costUsd: 0.02, error: null });
    expect(state.finalReview?.reportPath).toMatch(/^\.mandrill\/reviews\//);
    expect(goals.at(-1)).toBe("the goal");
    expect(labels.at(-1)).toMatch(/\.\.\.HEAD$/);
    expect(existsSync(path.join(root, state.finalReview?.reportPath ?? ""))).toBe(true);
  });

  it("gives the final review the passed commands and the agents' notes, and shows what did not block", async () => {
    // As seen live: an agent noted that no check covered its file, the file was broken, and the run just said "Done".
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a", { gates: { commands: ["extra check"], review: null } })]);
    const asked: ReviewRequest[] = [];
    const worker = graphWorker({ a: put("src/a/a.ts", "a\n") });
    const { graph, state } = await runGraph(paths, cfg(), g, {
      worker: async (req) => {
        const r = await worker(req);
        return { ...r, output: { ...r.output, notes: "The type check does not cover\n\nthis file." } };
      },
      reviewer: async (req) => (asked.push(req), { output: { summary: "ok", findings: [{ severity: "minor" as const, category: "types", file: "src/a/a.ts", line: 1, title: "odd type", detail: "d", suggestion: null }] }, costUsd: 0, turns: 1, durationMs: 1 }),
      command: passCommand,
    });
    expect(asked).toHaveLength(2);
    for (const r of asked) expect(r.checks).toEqual(["extra check"]);
    expect(asked[1]?.notes).toEqual(["a: The type check does not cover\n\nthis file."]);
    expect(buildReviewPrompt(asked[1]!)).toMatch(/<passed_commands>\nextra check\n[^]*<agent_notes>\n- a: The type check/);
    const text = renderState(graph, state, false, openPoints(paths, graph, state));
    expect(text).toContain("Not blocking, worth a look:\n  - [Howler, minor] src/a/a.ts:1 odd type\n  - [a] The type check does not cover\n    this file.\n");
    expect(renderState(graph, state, false)).not.toContain("worth a look");
  });

  it("fixes a failed final review with a node added for its findings, then reviews again", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a"), node("b")]);
    let finals = 0;
    const reviewer: ReviewRunner = async (req) => {
      const final = req.diffLabel.endsWith("...HEAD");
      if (final) finals++;
      const findings =
        final && finals === 1
          ? [{ severity: "major" as const, category: "tests", file: "src/a/a.ts", line: 1, title: "untested", detail: "no test; the same applies to src/b/b.ts (not to src/gone.ts)", suggestion: "add one" }]
          : [];
      return { output: { summary: "s", findings }, costUsd: 0.01, turns: 1, durationMs: 1 };
    };
    const worker = graphWorker({ a: put("src/a/a.ts", "a\n"), b: put("src/b/b.ts", "b\n") });
    const fixing: WorkerRunner = async (req) => {
      if (req.prompt.includes("Fix these findings from Howler's review")) put("src/a/a.ts", "a, tested\n")(req.cwd);
      return worker(req);
    };
    const events: string[] = [];
    const { state, graph } = await runGraph(paths, cfg(), g, { worker: fixing, reviewer, command: passCommand }, { onEvent: (e) => events.push(e) });

    const fix = graph.nodes.find((n) => n.id === "final-review-fixes");
    // The finding's file, the existing file its text names, and what their nodes may write (a test beside them); never a path that does not exist.
    expect(fix).toMatchObject({ kind: "work", writes: ["src/a/a.ts", "src/b/b.ts", "src/a/**", "src/b/**"], dependsOn: ["a", "b"] });
    expect(fix?.goal).toContain("- [major] src/a/a.ts:1 untested: no test; the same applies to src/b/b.ts (not to src/gone.ts) Fix: add one");
    expect(loadGraph(paths, g.id).nodes.map((n) => n.id)).toEqual(["a", "b", "final-review-fixes"]);
    expect(state.nodes["final-review-fixes"]?.status).toBe("passed");
    expect(state.finalReview).toMatchObject({ passed: true, findings: 0 });
    expect(finals).toBe(2);
    expect(events).toContain("final review: 1 blocking finding(s); added final-review-fixes to fix them");
  });

  it("skips the final review when run.finalReview is off", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const labels: string[] = [];
    const reviewer: ReviewRunner = async (req) => {
      labels.push(req.diffLabel);
      return { output: { summary: "ok", findings: [] }, costUsd: 0.01, turns: 1, durationMs: 1 };
    };
    await runGraph(paths, cfg({ finalReview: false }), graphOf([node("a")]), {
      worker: graphWorker({ a: put("src/a/a.ts", "a\n") }),
      reviewer,
      command: passCommand,
    });
    expect(labels).toHaveLength(1);
  });

  it("keeps a failed node's worktree, blocks its dependents, and resumes later", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a"), node("b", { dependsOn: ["a"] })]);
    // First run: b writes outside its contract and fails.
    const first = await runGraph(paths, cfg(), g, {
      worker: graphWorker({ a: put("src/a/a.ts", "a\n"), b: put("elsewhere.ts", "oops\n") }),
      reviewer: passReview,
      command: passCommand,
    });
    expect(first.state.nodes.a?.status).toBe("passed");
    expect(first.state.nodes.b).toMatchObject({ status: "failed", reason: expect.stringMatching(/writes contract/) });
    expect(existsSync(path.join(worktreesRoot(root), "g1", "b", "elsewhere.ts"))).toBe(true);

    // Second run: only b runs again, on top of a's merged work.
    const worker = graphWorker({ a: put("src/a/a.ts", "SHOULD NOT RUN\n"), b: put("src/b/b.ts", "b\n") });
    const second = await runGraph(paths, cfg(), g, { worker, reviewer: passReview, command: passCommand });
    expect(worker.calls).toHaveLength(1);
    expect(summarize(second.state).done).toBe(true);
    expect(run(root, "show", "mandrill/g1:src/a/a.ts")).toBe("a\n");
    expect(run(root, "ls-tree", "-r", "--name-only", "mandrill/g1")).not.toContain("elsewhere.ts");
  });

  it("symlinks shared directories and runs setup in each worktree", async () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
    run(root, "add", ".gitignore");
    run(root, "commit", "-q", "-m", "ignore");
    mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    let linked = false;
    const commands: string[] = [];
    const command: CommandRunner = async (cmd, cwd) => {
      commands.push(`${cmd}@${path.basename(cwd)}`);
      return passCommand(cmd, cwd, 1);
    };
    const worker = graphWorker({
      a: (cwd) => {
        linked = lstatSync(path.join(cwd, "node_modules")).isSymbolicLink();
        put("src/a/a.ts", "a\n")(cwd);
      },
    });
    const { state } = await runGraph(paths, cfg({ shareDirs: ["node_modules"], setup: ["npm ci"] }), g, { worker, reviewer: passReview, command });
    expect(state.nodes.a?.status).toBe("passed");
    expect(linked).toBe(true);
    expect(commands[0]).toBe("npm ci@a");
    expect(run(root, "ls-tree", "-r", "--name-only", "mandrill/g1")).not.toContain("node_modules");
  });

  it("fails a node whose setup fails, without running the agent", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    const worker = graphWorker({ a: put("src/a/a.ts", "a\n") });
    const failing: CommandRunner = async (cmd) => ({ ...(await passCommand(cmd, "", 1)), passed: false, exitCode: 1 });
    const { state } = await runGraph(paths, cfg({ setup: ["npm ci"] }), g, { worker, reviewer: passReview, command: failing });
    expect(state.nodes.a).toMatchObject({ status: "failed", reason: 'Setup command "npm ci" exited with 1.' });
    expect(worker.calls).toHaveLength(0);
  });
});

describe("worktreesRoot", () => {
  it("keeps worktrees outside the repository and outside .git, one directory per repository", () => {
    const a = tempRepo();
    const b = tempRepo();
    const ra = worktreesRoot(a);
    expect(ra.startsWith(process.env.XDG_CACHE_HOME as string)).toBe(true);
    expect(ra.startsWith(a)).toBe(false);
    expect(ra.split(path.sep)).not.toContain(".git");
    expect(ra).not.toBe(worktreesRoot(b));
    expect(worktreesRoot(a)).toBe(ra);
  });
});

describe("removeWorktreesOf", () => {
  it("removes a leftover worktree holding the branch, wherever it lives", async () => {
    const { removeWorktreesOf } = await import("../src/graph/git.js");
    const root = tempRepo();
    const elsewhere = path.join(root, ".git", "old-place");
    run(root, "worktree", "add", "-q", "-b", "mandrill/g1--a", elsewhere);
    removeWorktreesOf(root, "mandrill/g1--a");
    expect(existsSync(elsewhere)).toBe(false);
    run(root, "branch", "-D", "mandrill/g1--a"); // now deletable
  });
});

describe("runGraph safety", () => {
  const agents = (files: Record<string, (cwd: string) => void>) => ({ worker: graphWorker(files), reviewer: passReview, command: passCommand });

  it("refuses a hand-edited plan that is no longer valid", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a", { dependsOn: ["gone"] })]);
    await expect(runGraph(paths, cfg(), g, agents({}))).rejects.toThrow(/not runnable[\s\S]*unknown node "gone"/);
  });

  it("refuses a dirty checkout unless allowed", async () => {
    const root = tempRepo();
    writeFileSync(path.join(root, "wip.ts"), "uncommitted\n");
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    await expect(runGraph(paths, cfg(), g, agents({ a: put("src/a/a.ts", "a\n") }))).rejects.toThrow(GraphStoreError);
    const { state } = await runGraph(paths, cfg(), g, agents({ a: put("src/a/a.ts", "a\n") }), { allowDirty: true });
    expect(state.nodes.a?.status).toBe("passed");
    expect(run(root, "ls-tree", "-r", "--name-only", "mandrill/g1")).not.toContain("wip.ts");
  });

  it("fails a node whose merge conflicts, leaving the plan branch clean", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    // While the node works, someone commits a conflicting file to the plan branch.
    const sneak = (cwd: string) => {
      put("src/a/a.ts", "from the node\n")(cwd);
      const integration = path.join(worktreesRoot(root), "g1", "_integration");
      put("src/a/a.ts", "from someone else\n")(integration);
      run(integration, "add", ".");
      run(integration, "commit", "-q", "-m", "concurrent change");
    };
    const { state } = await runGraph(paths, cfg(), g, agents({ a: sneak }));
    expect(state.nodes.a).toMatchObject({ status: "failed", reason: expect.stringMatching(/^Merging into mandrill\/g1 failed/) });
    expect(run(root, "show", "mandrill/g1:src/a/a.ts")).toBe("from someone else\n");
  });

  it("removes a cancelled node's worktree and branch", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    const ac = new AbortController();
    const worker: WorkerRunner = async (req) => {
      put("src/a/a.ts", "half done\n")(req.cwd);
      ac.abort();
      throw new Error("aborted");
    };
    const { state } = await runGraph(paths, cfg(), g, { worker, reviewer: passReview, command: passCommand }, { signal: ac.signal });
    expect(state.nodes.a?.status).toBe("cancelled");
    expect(run(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(run(root, "branch", "--list", "mandrill/g1--a")).toBe("");
  });

  it("removes failed worktrees when keepFailedWorktrees is off", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = graphOf([node("a")]);
    const { state } = await runGraph(paths, cfg({ keepFailedWorktrees: false }), g, agents({ a: put("outside.ts", "x\n") }));
    expect(state.nodes.a?.status).toBe("failed");
    expect(existsSync(path.join(worktreesRoot(root), "g1", "a"))).toBe(false);
  });

  /** Worker for one node "b": Capuchin does `first`, Macaque does `repair`; the gate fails once. */
  const twoStep = (first: (cwd: string) => void, repair: (cwd: string) => void) => {
    let calls = 0;
    const command: CommandRunner = async (cmd) => ({ ...(await passCommand(cmd, "", 1)), passed: ++calls > 1 });
    const worker: WorkerRunner = async (req) => {
      (req.role === "capuchin" ? first : repair)(req.cwd);
      return { output: { summary: "s", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
    };
    return { worker, reviewer: passReview, command };
  };
  const nodeB = node("b", { writes: ["src/b/**", "app.ts"], gates: { commands: ["check"], review: false } });

  it("commits a file that one attempt created and a later one deleted, without error", async () => {
    const root = tempRepo();
    const agentsB = twoStep(
      (cwd) => {
        put("src/b/keep.ts", "keep\n")(cwd);
        put("src/b/tmp.ts", "tmp\n")(cwd);
      },
      (cwd) => unlinkSync(path.join(cwd, "src/b/tmp.ts")),
    );
    const { state } = await runGraph(mandrillPaths(root), cfg(), graphOf([nodeB]), agentsB);
    expect(state.nodes.b?.status).toBe("passed");
    const files = run(root, "ls-tree", "-r", "--name-only", "mandrill/g1");
    expect(files).toContain("src/b/keep.ts");
    expect(files).not.toContain("src/b/tmp.ts");
  });

  it("passes a node whose changes cancel out, with nothing to merge", async () => {
    const root = tempRepo();
    const agentsB = twoStep(
      (cwd) => put("app.ts", "export const answer = 42;\n")(cwd),
      (cwd) => put("app.ts", "export const answer = 41;\n")(cwd), // back to the committed content
    );
    const { state } = await runGraph(mandrillPaths(root), cfg(), graphOf([nodeB]), agentsB);
    expect(state.nodes.b).toMatchObject({ status: "passed", commit: null, reason: "No net changes to commit." });
    expect(run(root, "rev-parse", "mandrill/g1")).toBe(run(root, "rev-parse", "HEAD"));
  });
});

describe("render", () => {
  it("renders a plan by waves and a state with next steps", () => {
    const g = graphOf([node("a"), node("b"), node("c", { dependsOn: ["a", "b"], writes: ["src/a/**"] })]);
    const plan = renderPlan(g, false);
    expect(plan).toContain("Wave 1 (2 in parallel)");
    expect(plan).toContain("c ← a, b");
    expect(renderPlan({ ...g, risks: ["nothing checks x.ts"] }, false)).toContain("Risks\n  - nothing checks x.ts");
    const s = stateOf(g);
    s.nodes.a = { ...freshNodeState(), status: "passed", commit: "abcdef1234567", costUsd: 0.1 };
    s.nodes.b = { ...freshNodeState(), status: "failed", reason: "gates failed", costUsd: 0.2 };
    s.nodes.c = { ...freshNodeState(), status: "blocked", reason: 'Depends on "b", which failed.' };
    const text = renderState(g, s, false);
    expect(text).toContain("✔ a  passed    $0.1000  abcdef123");
    s.nodes.a = { ...(s.nodes.a as GraphState["nodes"][string]), startedAt: "2026-11-16T10:00:00.000Z", finishedAt: "2026-11-16T10:00:12.400Z" };
    expect(renderState(g, s, false)).toContain("✔ a  passed    $0.1000    12s  abcdef123");
    expect(text).toContain("1/3 passed, 1 failed, 1 blocked");
    expect(text).toContain("mandrill run g1");
    const reviewed = { ...s, finalReview: { passed: false, reportPath: ".mandrill/reviews/x.json", findings: 2, costUsd: 0.1, error: null } };
    expect(renderState(g, reviewed, false)).toContain("Final review: failed (2 blocking finding(s))");
    // Every node passed but the final review failed: running again is what fixes it.
    const allPassed = { ...reviewed, nodes: Object.fromEntries(Object.entries(s.nodes).map(([id, n]) => [id, { ...n, status: "passed" as const }])) };
    expect(renderState(g, allPassed, false)).toContain("The final review failed. mandrill run g1 reviews it again and adds a node to fix the findings");
  });
});

describe("headCommit", () => {
  it("returns HEAD, and says plainly when there are no commits yet", () => {
    const dir = tempRepo();
    expect(headCommit(dir)).toBe(run(dir, "rev-parse", "HEAD").trim());
    const empty = mkdtempSync(path.join(tmpdir(), "mandrill-empty-"));
    run(empty, "init", "-q");
    expect(() => headCommit(empty)).toThrow(/no commits yet.*git commit/);
  });
});

describe("questionsPrompt", () => {
  it("frames the interview for a plan or for one direct change, and asks for options", () => {
    expect(questionsPrompt("plan")).toContain("Before planning a goal");
    expect(questionsPrompt("do")).toContain("Before a worker makes one direct change");
    expect(questionsPrompt("do")).toContain("2 to 4 short options");
  });
});

describe("buildPlanPrompt", () => {
  it("hands Silverback the user's changes with the plan they apply to", () => {
    const prompt = buildPlanPrompt({ cwd: ".", goal: "g", defaultGates: [], maxNodes: 4, model: "m", effort: "high", maxTurns: 3, feedback: "merge a and b", previous: { name: "p", summary: "s", scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], nodes: [{ ...node("a"), acceptance: [] }] } });
    expect(prompt).toContain("<feedback>\nmerge a and b\n</feedback>");
    expect(prompt).toContain('"id": "a"');
    expect(prompt).not.toContain("rejected by Mandrill's checks");
  });
});
