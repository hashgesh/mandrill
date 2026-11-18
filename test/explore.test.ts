import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildExplorePrompt, type ExploreRequest, type ExploreRunner } from "../src/agents/gibbon.js";
import type { ReviewRunner } from "../src/agents/howler.js";
import { SILVERBACK_SYSTEM_PROMPT } from "../src/agents/silverback.js";
import type { WorkerRunner } from "../src/agents/worker.js";
import { ConfigError, ConfigSchema, loadConfig } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import { applyExpansion, nodeDepth, type ExpansionLimits } from "../src/graph/expand.js";
import { renderPlan, renderState } from "../src/graph/render.js";
import { validateGraph, type Graph, type GraphState, type TaskNode } from "../src/graph/schema.js";
import { loadGraph, saveGraph } from "../src/graph/store.js";
import { freshNodeState, runTroop, summarize, type NodeExecutor } from "../src/graph/troop.js";
import type { CommandRunner } from "../src/work/gates.js";
import { run, taskOf, tempRepo } from "./helpers.js";

const work = (id: string, extra: Partial<TaskNode> = {}): TaskNode => ({
  id,
  kind: "work",
  goal: `do ${id}`,
  dependsOn: [],
  writes: [`src/${id}/**`],
  reads: [],
  gates: { commands: null, review: null },
  ...extra,
});
const explore = (id: string, extra: Partial<TaskNode> = {}): TaskNode => work(id, { kind: "explore", writes: [], goal: `explore ${id}`, ...extra });

const graphOf = (nodes: TaskNode[]): Graph => ({
  version: 1,
  id: "g1",
  goal: "the goal",
  summary: "s",
  createdAt: "",
  model: "m",
  costUsd: 0,
  nodes,
  expansions: [],
});
const stateOf = (g: Graph): GraphState => ({
  version: 1,
  graphId: g.id,
  branch: "mandrill/g1",
  baseCommit: "0",
  updatedAt: "",
  nodes: Object.fromEntries(g.nodes.map((n) => [n.id, freshNodeState()])),
});
const limits: ExpansionLimits = { maxTotalNodes: 10, maxNewNodes: 4, maxDepth: 2 };
const meta = { findings: "found things", costUsd: 0.3, at: "t" };

describe("explore nodes in validateGraph", () => {
  it("requires writes on work nodes and none on explore nodes", () => {
    expect(validateGraph([work("a", { writes: [] })], { maxNodes: 5 })).toEqual(['Work node "a" has no writes.']);
    expect(validateGraph([explore("x", { writes: ["src/**"] })], { maxNodes: 5 })).toEqual([
      'Explore node "x" must not have writes; it changes no files.',
    ]);
    // An explore node never conflicts on writes, so it may run beside anything.
    expect(validateGraph([explore("x"), work("a", { writes: ["**"] })], { maxNodes: 5 })).toEqual([]);
  });
});

describe("applyExpansion", () => {
  it("makes new nodes depend on the explore node and makes its dependents wait for them", () => {
    const g = graphOf([work("base"), explore("x", { dependsOn: ["base"] }), work("docs", { dependsOn: ["x"] })]);
    const res = applyExpansion(g, "x", [work("p1"), work("p2", { dependsOn: ["p1", "base"] })], meta, limits);
    expect(res.problems).toEqual([]);
    const byId = new Map(res.graph.nodes.map((n) => [n.id, n]));
    expect(byId.get("p1")?.dependsOn).toEqual(["x"]);
    expect(byId.get("p2")?.dependsOn).toEqual(["x", "p1", "base"]);
    expect(byId.get("docs")?.dependsOn).toEqual(["x", "p1", "p2"]);
    expect(res.graph.expansions).toEqual([{ by: "x", at: "t", findings: "found things", added: ["p1", "p2"], costUsd: 0.3 }]);
    expect(g.nodes).toHaveLength(3); // the input graph is not mutated
  });

  it("rejects id collisions, too many nodes and invalid graphs", () => {
    const g = graphOf([work("a"), explore("x")]);
    expect(applyExpansion(g, "x", [work("a")], meta, limits).problems[0]).toMatch(/"a" is already used/);
    expect(applyExpansion(g, "x", [work("p1"), work("p2"), work("p3"), work("p4"), work("p5")], meta, limits).problems[0]).toMatch(/at most 4/);
    expect(applyExpansion(g, "x", [work("p1")], meta, { ...limits, maxTotalNodes: 2 }).problems[0]).toMatch(/limit is 2/);
    // p1 would run in parallel with "a" and write the same files.
    expect(applyExpansion(g, "x", [work("p1", { writes: ["src/a/**"] })], meta, limits).problems[0]).toMatch(/can run in parallel/);
    expect(applyExpansion(g, "x", [work("p1", { dependsOn: ["nope"] })], meta, limits).problems[0]).toMatch(/unknown node "nope"/);
    expect(applyExpansion(g, "a", [work("p1")], meta, limits).problems[0]).toMatch(/not an explore node/);
  });

  it("accepts 'no further work' even when the plan is already at its size limit", () => {
    const g = graphOf([explore("x"), work("a"), work("b")]);
    const res = applyExpansion(g, "x", [], meta, { ...limits, maxTotalNodes: 2 });
    expect(res.problems).toEqual([]);
    expect(res.graph.expansions[0]?.added).toEqual([]);
  });

  it("limits how deep explore nodes nest", () => {
    const g = graphOf([explore("x")]);
    const first = applyExpansion(g, "x", [explore("y")], meta, limits);
    expect(first.problems).toEqual([]);
    expect(nodeDepth(first.graph, "y")).toBe(1);
    const second = applyExpansion(first.graph, "y", [explore("z")], meta, limits);
    expect(second.problems[0]).toMatch(/nested too deep/);
    expect(applyExpansion(first.graph, "y", [work("w")], meta, limits).problems).toEqual([]);
  });
});

describe("runTroop with explore nodes", () => {
  const pass = (expansion?: TaskNode[]) =>
    ({ status: "passed", reason: null, runRecord: null, commit: null, costUsd: 0.1, ...(expansion ? { expansion: { nodes: expansion, findings: "f" } } : {}) }) as const;

  it("schedules the nodes an explore node adds, before the explore node's dependents", async () => {
    const g = graphOf([explore("x"), work("docs", { dependsOn: ["x"] })]);
    const order: string[] = [];
    const graphs: Graph[] = [];
    const execute: NodeExecutor = async (n, _signal, current) => {
      order.push(n.id);
      if (n.id === "x") {
        expect(current().nodes.map((m) => m.id)).toEqual(["x", "docs"]);
        return pass([work("p1"), work("p2")]);
      }
      return pass();
    };
    const state = await runTroop(g, stateOf(g), { concurrency: 2, execute, onGraphChange: (gg) => graphs.push(gg) });
    expect(order[0]).toBe("x");
    expect(order.slice(1, 3).sort()).toEqual(["p1", "p2"]);
    expect(order[3]).toBe("docs");
    expect(summarize(state)).toMatchObject({ passed: 4, done: true });
    expect(graphs.at(-1)?.nodes.map((n) => n.id)).toEqual(["x", "docs", "p1", "p2"]);
  });

  it("fails the explore node when its nodes do not fit, and blocks its dependents", async () => {
    const g = graphOf([work("a"), explore("x"), work("docs", { dependsOn: ["x"] })]);
    const execute: NodeExecutor = async (n) => (n.id === "x" ? pass([work("a")]) : pass());
    const state = await runTroop(g, stateOf(g), { concurrency: 1, execute });
    expect(state.nodes.x).toMatchObject({ status: "failed", reason: expect.stringMatching(/^Rejected the explored work: New node id "a"/) });
    expect(state.nodes.docs?.status).toBe("blocked");
    expect(state.nodes.a?.status).toBe("passed");
  });
});

describe("config", () => {
  it("rejects explore.maxTotalNodes below plan.maxNodes", () => {
    const dir = tempRepo();
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ plan: { maxNodes: 30 }, explore: { maxTotalNodes: 20 } }));
    expect(() => loadConfig(file)).toThrow(ConfigError);
    writeFileSync(file, JSON.stringify({ plan: { maxNodes: 30 }, explore: { maxTotalNodes: 40 } }));
    expect(loadConfig(file).explore.maxTotalNodes).toBe(40);
  });
});

describe("prompts", () => {
  it("tells Silverback when to use explore nodes", () => {
    expect(SILVERBACK_SYSTEM_PROMPT).toContain("explore nodes:");
  });

  it("tells Gibbon about the plan, its limits and earlier problems", () => {
    const req = {
      cwd: "",
      planGoal: "PLAN",
      node: explore("x"),
      graphOutline: "- x [explore, running]: explore x",
      defaultGates: ['command "npm test"'],
      maxNewNodes: 3,
      allowExplore: false,
      previousErrors: ["bad id"],
      previousNodes: [work("a")],
      model: "m",
      effort: "high",
      maxTurns: 1,
    } satisfies ExploreRequest;
    const prompt = buildExplorePrompt(req);
    expect(prompt).toContain("<plan_goal>\nPLAN\n</plan_goal>");
    expect(prompt).toContain('<explore_node id="x">\nexplore x\n</explore_node>');
    expect(prompt).toContain("Add at most 3 nodes. Add only work nodes");
    expect(prompt).toContain("- bad id");
  });
});

// ---- end to end with git worktrees ------------------------------------------------------

const passReview: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0.01, turns: 1, durationMs: 1 });
const passCommand: CommandRunner = async (command) => ({ type: "command", command, passed: true, exitCode: 0, timedOut: false, outputTail: "", durationMs: 1 });

/** Worker: "make-files" creates src/items/{one,two}.txt; "handle-<x>" writes out/<x>.done; "summary" writes SUMMARY.md. */
const worker: WorkerRunner = async (req) => {
  const put = (rel: string, c: string) => {
    mkdirSync(path.dirname(path.join(req.cwd, rel)), { recursive: true });
    writeFileSync(path.join(req.cwd, rel), c);
  };
  if (taskOf(req.prompt) === "do make-files") {
    put("src/items/one.txt", "1\n");
    put("src/items/two.txt", "2\n");
  }
  if (taskOf(req.prompt) === "do summary" && !existsSync(path.join(req.cwd, "SUMMARY.md"))) put("SUMMARY.md", "summary\n");
  const m = /handle item (\w+)/.exec(taskOf(req.prompt));
  if (m) put(`out/${m[1]}.done`, "done\n");
  return { output: { summary: "s", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
};

/** Explorer: looks at the files the earlier node made and plans one node per file. */
function itemExplorer(opts: { collideFirst?: boolean } = {}): ExploreRunner & { calls: ExploreRequest[] } {
  const calls: ExploreRequest[] = [];
  const runner: ExploreRunner = async (req) => {
    calls.push(req);
    const items = readdirSync(path.join(req.cwd, "src/items")).map((f) => f.replace(".txt", ""));
    const nodes = items.map((it) =>
      work(opts.collideFirst && calls.length === 1 ? "make-files" : `handle-${it}`, { goal: `handle item ${it}`, writes: [`out/${it}.done`] }),
    );
    return { output: { findings: `items: ${items.join(", ")}`, nodes: opts.collideFirst && calls.length === 1 ? nodes.slice(0, 1) : nodes }, costUsd: 0.2, turns: 3 };
  };
  return Object.assign(runner, { calls });
}

describe("runGraph with explore nodes", () => {
  const cfg = ConfigSchema.parse({ run: { concurrency: 2 } });
  const plan = () =>
    graphOf([
      work("make-files", { writes: ["src/items/**"] }),
      explore("find-items", { dependsOn: ["make-files"], goal: "list src/items and plan one node per item" }),
      work("summary", { dependsOn: ["find-items"], writes: ["SUMMARY.md"] }),
    ]);

  it("explores the plan branch as built so far, grafts the new nodes and runs them", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = plan();
    saveGraph(paths, g);
    const explorer = itemExplorer();
    let summarySawItems = false;
    const w: WorkerRunner = async (req) => {
      if (taskOf(req.prompt) === "do summary") {
        summarySawItems = existsSync(path.join(req.cwd, "out/one.done")) && existsSync(path.join(req.cwd, "out/two.done"));
        writeFileSync(path.join(req.cwd, "SUMMARY.md"), "all done\n");
      }
      return worker(req);
    };
    const res = await runGraph(paths, cfg, g, { worker: w, reviewer: passReview, command: passCommand, explorer });

    expect(summarize(res.state)).toMatchObject({ passed: 5, done: true });
    expect(summarySawItems).toBe(true);
    expect(explorer.calls[0]?.graphOutline).toContain("- make-files [work, passed]");
    expect(explorer.calls[0]?.allowExplore).toBe(true);
    expect(res.graph.nodes.map((n) => n.id)).toEqual(["make-files", "find-items", "summary", "handle-one", "handle-two"]);
    // Saved to disk, so a later `mandrill run` or `status` sees the grown graph.
    expect(loadGraph(paths, "g1").expansions[0]).toMatchObject({ by: "find-items", added: ["handle-one", "handle-two"], findings: "items: one, two" });
    const files = run(root, "ls-tree", "-r", "--name-only", "mandrill/g1");
    expect(files).toContain("out/one.done");
    expect(files).toContain("SUMMARY.md");
    expect(run(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    const record = JSON.parse(readFileSync(path.join(paths.graphs, "g1", "nodes", "find-items", "explore.json"), "utf8"));
    expect(record).toMatchObject({ status: "passed", costUsd: 0.2 });
    expect(renderState(res.graph, res.state, false)).toContain("(added by find-items)");
  });

  it("sends rejected nodes back to Gibbon once", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const explorer = itemExplorer({ collideFirst: true });
    const res = await runGraph(paths, cfg, plan(), { worker, reviewer: passReview, command: passCommand, explorer });
    expect(explorer.calls).toHaveLength(2);
    expect(explorer.calls[1]?.previousErrors?.[0]).toMatch(/"make-files" is already used/);
    expect(res.state.nodes["find-items"]?.costUsd).toBeCloseTo(0.4);
    expect(summarize(res.state).done).toBe(true);
  });

  it("does not explore again when resuming after a later failure", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const g = plan();
    saveGraph(paths, g);
    const explorer = itemExplorer();
    // First run: the summary node writes outside its contract and fails.
    const bad: WorkerRunner = async (req) => {
      if (taskOf(req.prompt) === "do summary") writeFileSync(path.join(req.cwd, "elsewhere.md"), "x\n");
      return worker(req);
    };
    const first = await runGraph(paths, cfg, g, { worker: bad, reviewer: passReview, command: passCommand, explorer });
    expect(first.state.nodes.summary?.status).toBe("failed");
    expect(explorer.calls).toHaveLength(1);

    const good: WorkerRunner = async (req) => {
      if (taskOf(req.prompt) === "do summary") writeFileSync(path.join(req.cwd, "SUMMARY.md"), "ok\n");
      return worker(req);
    };
    const second = await runGraph(paths, cfg, loadGraph(paths, "g1"), { worker: good, reviewer: passReview, command: passCommand, explorer });
    expect(explorer.calls).toHaveLength(1);
    expect(summarize(second.state).done).toBe(true);
  });

  it("keeps the cost and record of earlier attempts when a retry throws", async () => {
    const paths = mandrillPaths(tempRepo());
    let calls = 0;
    const explorer: ExploreRunner = async () => {
      if (++calls === 2) throw new Error("Gibbon failed (error_max_turns).");
      return { output: { findings: "f", nodes: [work("make-files")] }, costUsd: 0.25, turns: 1 }; // id collision → retry
    };
    const res = await runGraph(paths, cfg, plan(), { worker, reviewer: passReview, command: passCommand, explorer });
    expect(res.state.nodes["find-items"]).toMatchObject({ status: "failed", reason: "Gibbon failed (error_max_turns).", costUsd: 0.25 });
    const record = JSON.parse(readFileSync(path.join(paths.graphs, "g1", "nodes", "find-items", "explore.json"), "utf8"));
    expect(record).toMatchObject({ status: "failed", error: "Gibbon failed (error_max_turns).", costUsd: 0.25 });
    expect(record.attempts).toHaveLength(1);
  });

  it("gives nodes added to a single-explore-node plan the plan's context", async () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "src/items"), { recursive: true });
    writeFileSync(path.join(root, "src/items/one.txt"), "1\n");
    run(root, "add", ".");
    run(root, "commit", "-q", "-m", "items");
    const prompts: string[] = [];
    const w: WorkerRunner = async (req) => {
      prompts.push(req.prompt);
      return worker(req);
    };
    const g = graphOf([explore("find-items")]);
    const res = await runGraph(mandrillPaths(root), cfg, g, { worker: w, reviewer: passReview, command: passCommand, explorer: itemExplorer() });
    expect(summarize(res.state).done).toBe(true);
    expect(prompts[0]).toContain("<original_request>\nthe goal\n</original_request>");
  });

  it("lets a parallel explore node see the other's additions and fix a clash", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([explore("x1"), explore("x2")]);
    const seen: string[][] = [];
    let release: () => void = () => {};
    const x1Done = new Promise<void>((r) => (release = r));
    const explorer: ExploreRunner = async (req) => {
      seen.push(req.previousErrors ?? []);
      if (req.node.id === "x1") {
        setTimeout(release, 5);
        return { output: { findings: "f", nodes: [work("update-docs", { writes: ["docs/a.md"] })] }, costUsd: 0.1, turns: 1 };
      }
      await x1Done; // x2 answers after x1's nodes are already in the graph
      await new Promise((r) => setTimeout(r, 5));
      const id = req.previousErrors?.length ? "update-docs-2" : "update-docs";
      return { output: { findings: "f", nodes: [work(id, { writes: ["docs/b.md"] })] }, costUsd: 0.1, turns: 1 };
    };
    const w: WorkerRunner = async (req) => {
      const m = /do (update-docs(?:-2)?)/.exec(taskOf(req.prompt));
      if (m) {
        mkdirSync(path.join(req.cwd, "docs"), { recursive: true });
        writeFileSync(path.join(req.cwd, "docs", m[1] === "update-docs" ? "a.md" : "b.md"), "x\n");
      }
      return worker(req);
    };
    const res = await runGraph(paths, cfg, g, { worker: w, reviewer: passReview, command: passCommand, explorer });
    expect(res.state.nodes.x2?.status).toBe("passed");
    expect(seen.some((e) => e.some((p) => /"update-docs" is already used/.test(p)))).toBe(true);
    expect(res.graph.nodes.map((n) => n.id).sort()).toEqual(["update-docs", "update-docs-2", "x1", "x2"]);
  });

  it("fails an explore node when no explorer is available", async () => {
    const paths = mandrillPaths(tempRepo());
    const res = await runGraph(paths, cfg, plan(), { worker, reviewer: passReview, command: passCommand });
    expect(res.state.nodes["find-items"]).toMatchObject({ status: "failed", reason: "No explorer is configured for explore nodes." });
    expect(res.state.nodes.summary?.status).toBe("blocked");
  });

  it("renders explore nodes in a plan", () => {
    expect(renderPlan(plan(), false)).toContain("find-items (explore) ← make-files");
  });
});
