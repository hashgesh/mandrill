import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ReviewRunner } from "../src/agents/howler.js";
import { buildRescuePrompt, buildStaffPrompt, type KeepRequest, type KeepRunner, type RescueRequest, type RescueRunner, type StaffRequest } from "../src/agents/mandrill.js";
import type { WorkerRequest, WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths, type MandrillPaths } from "../src/core/paths.js";
import { reassign, staffNodes } from "../src/graph/crew.js";
import { runGraph } from "../src/graph/execute.js";
import { keptForStaffing, loadKept, nodeRecords, scoreCrew, updateKept } from "../src/graph/kept.js";
import type { AgentSpec, Crew, Graph, GraphState, TaskNode } from "../src/graph/schema.js";
import { loadGraph, saveGraph } from "../src/graph/store.js";
import { freshNodeState } from "../src/graph/troop.js";
import { finishedRun } from "../src/memory/remember.js";
import type { CommandRunner } from "../src/work/gates.js";
import { dirtyPaths } from "../src/work/run.js";
import { tempRepo } from "./helpers.js";

const node = (id: string): TaskNode => ({ id, kind: "work", goal: `do ${id}`, dependsOn: [], writes: [`src/${id}/**`], reads: [], gates: { commands: null, review: null } });
const spec = (name: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({ name, specialty: `${name} work`, instructions: `know ${name}`, model: null, effort: "medium", ...extra });
const crewOf = (agents: AgentSpec[], pairs: Record<string, string>): Crew => ({ agents, assignments: Object.entries(pairs).map(([n, agent]) => ({ node: n, agent })) });
const graphOf = (nodes: TaskNode[], crew?: Crew, id = "g1"): Graph => ({ version: 1, id, goal: "the goal", summary: "s", createdAt: "", model: "m", costUsd: 0, nodes, expansions: [], ...(crew ? { crew } : {}) });
const review: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0, turns: 1, durationMs: 1 });

// ---- a stuck node -------------------------------------------------------------------

describe("a node whose repairs ran out", () => {
  const config = ConfigSchema.parse({ work: { gates: ["t"], maxRepairs: 0 } });
  /** Writes the agent's name; the gate passes only for the agents in `good`. */
  const setup = (good: string[]) => {
    const calls: WorkerRequest[] = [];
    const worker: WorkerRunner = async (req) => {
      calls.push(req);
      mkdirSync(path.join(req.cwd, "src/a"), { recursive: true });
      expect(existsSync(path.join(req.cwd, "src/a/x"))).toBe(false); // every try starts clean
      writeFileSync(path.join(req.cwd, "src/a/x"), req.as ?? "capuchin");
      return { output: { summary: `by ${req.as}`, filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
    };
    const command: CommandRunner = async (c, cwd) => {
      const passed = good.includes(readFileSync(path.join(cwd, "src/a/x"), "utf8"));
      return { type: "command", command: c, passed, exitCode: passed ? 0 : 1, timedOut: false, outputTail: passed ? "" : "boom", durationMs: 1 };
    };
    const asked: RescueRequest[] = [];
    const rescuer = (agent: AgentSpec | null): RescueRunner => async (req) => (asked.push(req), { output: { diagnosis: "It forgot the index.", agent }, costUsd: 0.05 });
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a")], crewOf([spec("colobus-css")], { a: "colobus-css" }));
    saveGraph(paths, g);
    return { calls, asked, paths, g, go: (agent: AgentSpec | null, cfg = config) => runGraph(paths, cfg, g, { worker, reviewer: review, command, rescuer: rescuer(agent) }) };
  };

  it("is tried once more, from a clean copy, with the agent Mandrill gives it", async () => {
    const s = setup(["tamarin-index"]);
    const { state, graph } = await s.go(spec("tamarin-index"));
    expect(s.asked[0]).toMatchObject({ agent: { name: "colobus-css" }, reason: expect.stringContaining("Gates still failing") });
    expect(s.asked[0]?.attempts).toContain("boom");
    expect(s.calls.map((c) => c.as)).toEqual(["colobus-css", "tamarin-index"]);
    expect(state.nodes.a).toMatchObject({ status: "passed" });
    expect(state.nodes.a?.costUsd).toBeCloseTo(0.25);
    expect(graph.crew?.assignments).toEqual([{ node: "a", agent: "tamarin-index" }]);
    expect(loadGraph(s.paths, "g1").crew).toEqual(graph.crew);
    // Both tries stay on record: for the agents' results, and for Chimp.
    expect(nodeRecords(s.paths, "g1", "a").map((r) => [r.crewAgent, r.status])).toEqual([["colobus-css", "failed"], ["tamarin-index", "passed"]]);
    expect(JSON.stringify(finishedRun(s.paths, graph, state).digest)).toContain("boom");
  });

  it("stays failed, with the diagnosis, when another try would not help, or did not", async () => {
    const no = setup([]);
    const first = await no.go(null);
    expect(no.calls).toHaveLength(1);
    expect(first.state.nodes.a).toMatchObject({ status: "failed", reason: expect.stringMatching(/Gates still failing.* Mandrill: It forgot the index\./) });
    const again = setup([]);
    const second = await again.go(spec("tamarin-index"));
    expect(again.calls).toHaveLength(2); // crew.rescues is 1
    expect(second.state.nodes.a?.status).toBe("failed");
  });

  it("is not helped with crew.rescues 0, and an agent named after one of Mandrill's own is renamed, not refused", async () => {
    const off = setup(["tamarin-index"]);
    await off.go(spec("tamarin-index"), ConfigSchema.parse({ work: { gates: ["t"], maxRepairs: 0 }, crew: { rescues: 0 } }));
    expect(off.asked).toEqual([]);
    // As seen live: "gibbon-invoice-format" had the right answer and was refused for its name.
    const named = setup(["saki-invoice-format"]);
    const { state, graph } = await named.go(spec("gibbon-invoice-format", { model: "not-allowed" }));
    expect(state.nodes.a?.status).toBe("passed");
    expect(graph.crew?.agents.at(-1)).toMatchObject({ name: "saki-invoice-format", model: null });
  });
});

describe("reassign", () => {
  it("replaces the node's agent, numbering a rewritten one so others keep theirs", () => {
    const crew = crewOf([spec("colobus-css")], { a: "colobus-css", b: "colobus-css" });
    const r = reassign(crew, "a", spec("colobus-css", { instructions: "better" }));
    expect(r.agent).toMatchObject({ name: "colobus-css-2", instructions: "better" });
    expect(r.crew.assignments).toEqual([{ node: "b", agent: "colobus-css" }, { node: "a", agent: "colobus-css-2" }]);
    expect(reassign(r.crew, "a", r.agent).crew).toEqual(r.crew); // Troop applies it to its own graph again
    expect(reassign(undefined, "a", spec("saki-x")).crew.assignments).toEqual([{ node: "a", agent: "saki-x" }]);
  });
});

// ---- agents the project keeps ------------------------------------------------------------

/** A finished plan on disk: one node per agent, passed or not, with that many repairs. */
function finished(paths: MandrillPaths, id: string, agents: [AgentSpec, "passed" | "failed", number?][], finalPassed = true): { graph: Graph; state: GraphState } {
  const nodes = agents.map((_, i) => node(`n${i}`));
  const graph = graphOf(nodes, crewOf(agents.map(([a]) => a), Object.fromEntries(agents.map(([a], i) => [`n${i}`, a.name]))), id);
  saveGraph(paths, graph);
  agents.forEach(([a, status, repairs = 0], i) => {
    const dir = path.join(paths.graphs, id, "nodes", `n${i}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "run.json"), JSON.stringify({ crewAgent: a.name, status, costUsd: 0.1, attempts: Array(repairs + 1).fill({}) }));
  });
  const states = Object.fromEntries(agents.map(([, status], i) => [`n${i}`, { ...freshNodeState(), status }]));
  return { graph, state: { version: 1, graphId: id, branch: "b", baseCommit: "0", updatedAt: "", nodes: states, finalReview: { passed: finalPassed, reportPath: null, findings: 0, costUsd: 0, error: null } } };
}
function fakeKeeper(keep: string[], retire: string[] = [], edited?: string): KeepRunner & { calls: KeepRequest[] } {
  const calls: KeepRequest[] = [];
  const pick = (names: string[]) => names.map((name) => ({ name, reason: `because ${name}` }));
  const same = (req: KeepRequest, name: string) => req.candidates.find((c) => c.agent.name === name)?.agent.instructions ?? "x";
  return Object.assign((async (req) => (calls.push(req), { output: { keep: pick(keep).map((k) => ({ ...k, instructions: edited ?? same(req, k.name) })), retire: pick(retire) }, costUsd: 0.02 })) as KeepRunner, { calls });
}
const config = ConfigSchema.parse({});
const css = spec("colobus-css");
const db = spec("tamarin-db");
const names = (paths: MandrillPaths) => keptForStaffing(paths).map((k) => k.agent.name);

describe("updateKept", () => {
  it("offers Mandrill only agents whose work all passed, and keeps the ones it picks", async () => {
    const paths = mandrillPaths(tempRepo());
    const done = finished(paths, "p1", [[css, "passed", 1], [db, "passed"]]);
    const keeper = fakeKeeper(["colobus-css", "made-up"]);
    await updateKept(paths, config, keeper, done.graph, done.state);
    expect(keeper.calls[0]?.candidates.map((c) => c.result)).toEqual([
      "p1: 1 of 1 tries passed, 0 without repair, 1 repair(s), $0.10",
      "p1: 1 of 1 tries passed, 1 without repair, 0 repair(s), $0.10",
    ]);
    expect(names(paths)).toEqual(["colobus-css"]);
    expect(loadKept(paths)[0]).toMatchObject({ agent: css, reason: "because colobus-css", retired: null });
    expect(dirtyPaths(paths.root)).toEqual([]); // does not block the next run
  });

  it("keeps nothing from a plan that did not pass", async () => {
    const paths = mandrillPaths(tempRepo());
    const keeper = fakeKeeper(["colobus-css"]);
    for (const p of [finished(paths, "p1", [[css, "passed"], [db, "failed"]]), finished(paths, "p2", [[css, "passed"]], false)]) await updateKept(paths, config, keeper, p.graph, p.state);
    expect(keeper.calls).toEqual([]);
    expect(names(paths)).toEqual([]);
  });

  it("adds a kept agent's results by itself, and asks again only when one failed", async () => {
    const paths = mandrillPaths(tempRepo());
    const p1 = finished(paths, "p1", [[css, "passed"]]);
    await updateKept(paths, config, fakeKeeper(["colobus-css"]), p1.graph, p1.state);
    const keeper = fakeKeeper([], ["colobus-css"]);
    const p2 = finished(paths, "p2", [[css, "passed"]]);
    await updateKept(paths, config, keeper, p2.graph, p2.state);
    await updateKept(paths, config, keeper, p2.graph, p2.state); // the same plan again counts once
    expect(keeper.calls).toEqual([]);
    expect(loadKept(paths)[0]?.results.map((r) => r.plan)).toEqual(["p1", "p2"]);
    const p3 = finished(paths, "p3", [[css, "failed"]]);
    await updateKept(paths, config, keeper, p3.graph, p3.state);
    expect(keeper.calls[0]?.kept[0]?.results).toHaveLength(3);
    expect(names(paths)).toEqual([]);
    expect(loadKept(paths)[0]?.retired).toBe("because colobus-css"); // kept on file, not deleted
  });

  it("keeps an agent as Mandrill cleaned it up, and does not ask about it again for the same plan", async () => {
    const paths = mandrillPaths(tempRepo());
    const keeper = fakeKeeper(["colobus-css"], [], "know css, for any task");
    const p1 = finished(paths, "p1", [[css, "passed"]]);
    await updateKept(paths, config, keeper, p1.graph, p1.state);
    await updateKept(paths, config, keeper, p1.graph, p1.state);
    expect(keeper.calls).toHaveLength(1);
    expect(loadKept(paths)[0]).toMatchObject({ agent: { ...css, instructions: "know css, for any task" }, results: [{ plan: "p1" }] });
  });

  it("holds to crew.maxKept, counting a replacement as the same agent", async () => {
    const paths = mandrillPaths(tempRepo());
    const one = ConfigSchema.parse({ crew: { maxKept: 1 } });
    const p1 = finished(paths, "p1", [[css, "passed"], [db, "passed"]]);
    await updateKept(paths, one, fakeKeeper(["colobus-css", "tamarin-db"]), p1.graph, p1.state);
    expect(names(paths)).toEqual(["colobus-css"]);
    const better = spec("colobus-css", { instructions: "better, password=hunter2hunter2" });
    const p2 = finished(paths, "p2", [[better, "passed"]]);
    await updateKept(paths, one, fakeKeeper(["colobus-css"]), p2.graph, p2.state);
    expect(keptForStaffing(paths)[0]?.agent.instructions).toBe("better, password=[redacted]");
  });

  it("only warns when Mandrill fails, and skips files it cannot read", async () => {
    const paths = mandrillPaths(tempRepo());
    mkdirSync(paths.agents, { recursive: true });
    writeFileSync(path.join(paths.agents, "bad.json"), "<<<<<<< HEAD");
    const p1 = finished(paths, "p1", [[css, "passed"]]);
    const events: string[] = [];
    await updateKept(paths, config, () => Promise.reject(new Error("no credit")), p1.graph, p1.state, { onEvent: (e) => events.push(e) });
    expect(events.at(-1)).toBe("warning: the project's agents were not updated: no credit");
    expect(loadKept(paths)).toEqual([]);
  });
});

describe("scoreCrew", () => {
  it("leaves out Capuchin's work and tries that were interrupted", () => {
    const paths = mandrillPaths(tempRepo());
    const { graph } = finished(paths, "p1", [[css, "passed"], [db, "failed"]]);
    const file = path.join(paths.graphs, "p1/nodes/n1/run.json");
    writeFileSync(file, JSON.stringify({ crewAgent: "tamarin-db", status: "cancelled", costUsd: 0, attempts: [] }));
    expect([...scoreCrew(paths, graph, "").keys()]).toEqual(["colobus-css"]);
  });
});

describe("staffing with kept agents", () => {
  it("lets Mandrill assign one by name, without writing it again", async () => {
    const kept = [{ agent: css, results: ["p1: fine"] }];
    const seen: StaffRequest[] = [];
    const { crew } = await staffNodes(config, async (req) => (seen.push(req), { output: crewOf([], { a: "colobus-css" }), costUsd: 0 }), { cwd: "/", goal: "g", nodes: [node("a")], kept, event: "" });
    expect(crew).toEqual(crewOf([css], { a: "colobus-css" }));
    expect(buildStaffPrompt(seen[0]!)).toMatch(/<agents_kept_by_the_project>[\s\S]*p1: fine/);
  });

  it("tells Mandrill when the stuck node had no specialist", () => {
    const req: RescueRequest = { cwd: "/", goal: "g", node: node("a"), reason: "r", attempts: "[]", models: [], model: "m", effort: "high", maxTurns: 1 };
    expect(buildRescuePrompt(req)).toContain("Capuchin, the general worker");
  });
});
