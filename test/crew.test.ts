import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withExpertise } from "../src/agents/capuchin.js";
import type { ExploreRunner } from "../src/agents/gibbon.js";
import type { ReviewRunner } from "../src/agents/howler.js";
import { StaffOutputSchema, buildStaffPrompt, type StaffRequest, type StaffRunner } from "../src/agents/mandrill.js";
import type { PlanRunner } from "../src/agents/silverback.js";
import type { WorkerRequest, WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { agentFor, mergeCrew, tidyAgent, validateCrew } from "../src/graph/crew.js";
import { runGraph } from "../src/graph/execute.js";
import { runPlan } from "../src/graph/plan.js";
import { renderPlan, renderPlanMarkdown } from "../src/graph/render.js";
import type { AgentSpec, Crew, Graph, TaskNode } from "../src/graph/schema.js";
import { loadGraph, saveGraph } from "../src/graph/store.js";
import type { CommandRunner } from "../src/work/gates.js";
import { taskOf, tempRepo } from "./helpers.js";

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
const spec = (name: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({ name, specialty: `${name} work`, instructions: `know ${name}`, model: null, effort: "medium", ...extra });
const crewOf = (agents: AgentSpec[], pairs: Record<string, string>): Crew => ({ agents, assignments: Object.entries(pairs).map(([n, agent]) => ({ node: n, agent })) });
const graphOf = (nodes: TaskNode[], crew?: Crew): Graph => ({ version: 1, id: "g1", goal: "the goal", summary: "s", createdAt: "", model: "m", costUsd: 0, nodes, expansions: [], ...(crew ? { crew } : {}) });

const planner = (nodes: TaskNode[]): PlanRunner => async () => ({
  output: { name: "split", summary: "s", scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], nodes: nodes.map((n) => ({ ...n, acceptance: [] })) },
  costUsd: 0.2,
  turns: 1,
});
function fakeStaffer(outputs: Crew[]): StaffRunner & { calls: StaffRequest[] } {
  const calls: StaffRequest[] = [];
  const runner: StaffRunner = async (req) => {
    calls.push(req);
    const output = outputs[calls.length - 1];
    if (!output) throw new Error("no more crews");
    return { output, costUsd: 0.1 };
  };
  return Object.assign(runner, { calls });
}

describe("validateCrew", () => {
  it("wants exactly one known agent per node", () => {
    const nodes = [node("a"), node("b")];
    const css = spec("colobus-css");
    expect(validateCrew(crewOf([css], { a: "colobus-css", b: "colobus-css" }), nodes)).toEqual([]);
    expect(validateCrew(crewOf([css], { a: "colobus-css", x: "nobody-here" }), nodes)).toEqual([
      'Node "b" has 0 agents; assign exactly one.',
      '"x" is not a node that needs an agent.',
      'Node "x" is assigned to unknown agent "nobody-here".',
    ]);
  });
  it("is spared a wrong name or model, which code can put right", () => {
    expect(tidyAgent(spec("howler-lenient", { model: "big" }), ["small"])).toMatchObject({ name: "saki-lenient", model: null, instructions: "know howler-lenient" });
    const fine = spec("colobus-css", { model: "small" });
    expect(tidyAgent(fine, ["small"])).toEqual(fine);
  });
});

describe("mergeCrew", () => {
  it("never changes an agent already there: a different one of that name is numbered", () => {
    const first = crewOf([spec("colobus-css")], { a: "colobus-css" });
    const merged = mergeCrew(first, crewOf([spec("colobus-css", { instructions: "other" }), spec("tamarin-db")], { b: "colobus-css", c: "tamarin-db" }));
    expect(merged.agents.map((a) => a.name)).toEqual(["colobus-css", "colobus-css-2", "tamarin-db"]);
    expect(merged.agents[0]).toEqual(first.agents[0]);
    expect(merged.assignments.at(1)).toEqual({ node: "b", agent: "colobus-css-2" });
    expect(mergeCrew(first, crewOf([spec("colobus-css")], { b: "colobus-css" })).agents).toHaveLength(1);
  });
});

describe("staffing a plan", () => {
  it("saves the crew with the plan and shows it to the person approving", async () => {
    const paths = mandrillPaths(tempRepo());
    const staffer = fakeStaffer([crewOf([spec("colobus-css")], { a: "colobus-css" })]);
    const look = node("look", { kind: "explore", writes: [] });
    const graph = await runPlan(paths, ConfigSchema.parse({}), planner([node("a"), look]), { goal: "g", staffer });
    expect(staffer.calls[0]?.nodes.map((n) => n.id)).toEqual(["a"]); // explore nodes are Gibbon's
    expect(agentFor(loadGraph(paths, graph.id), "a")?.name).toBe("colobus-css");
    expect(graph.costUsd).toBeCloseTo(0.3);
    expect(renderPlan(graph, false)).toContain("agent: colobus-css");
    expect(renderPlanMarkdown(graph)).toContain("### colobus-css\n\ncolobus-css work (medium effort)\n\nknow colobus-css");
  });

  it("sends problems back once, then leaves the work to Capuchin", async () => {
    const config = ConfigSchema.parse({});
    const bad = crewOf([], {});
    const fixed = fakeStaffer([bad, crewOf([spec("colobus-css")], { a: "colobus-css" })]);
    const graph = await runPlan(mandrillPaths(tempRepo()), config, planner([node("a")]), { goal: "g", staffer: fixed });
    expect(fixed.calls[1]?.previousErrors).toEqual(['Node "a" has 0 agents; assign exactly one.']);
    expect(graph.crew?.agents).toHaveLength(1);

    for (const outputs of [[bad, bad], []]) {
      const events: string[] = [];
      const g = await runPlan(mandrillPaths(tempRepo()), config, planner([node("a")]), { goal: "g", staffer: fakeStaffer(outputs), onEvent: (e) => events.push(e) });
      expect(g.crew).toBeUndefined();
      expect(events.at(-1)).toMatch(/^warning: no crew from Mandrill, Capuchin does the work/);
    }
  });

  it("knows the plan's agents and the user's words when it is revised, and keeps a reused agent", async () => {
    const paths = mandrillPaths(tempRepo());
    const config = ConfigSchema.parse({});
    const css = spec("colobus-css");
    const first = await runPlan(paths, config, planner([node("a")]), { goal: "g", staffer: fakeStaffer([crewOf([css], { a: "colobus-css" })]) });
    const staffer = fakeStaffer([crewOf([], { a: "colobus-css" })]);
    const revised = await runPlan(paths, config, planner([node("a")]), { goal: "", revise: { graph: first, feedback: "smaller" }, staffer });
    expect(staffer.calls[0]).toMatchObject({ feedback: "smaller", known: { agents: [css] } });
    expect(revised.crew?.agents).toEqual([css]);
  });

  it("is off with crew.enabled false, and does not save a plan when interrupted", async () => {
    const off = fakeStaffer([]);
    await runPlan(mandrillPaths(tempRepo()), ConfigSchema.parse({ crew: { enabled: false } }), planner([node("a")]), { goal: "g", staffer: off });
    expect(off.calls).toEqual([]);
    const ac = new AbortController();
    const staffer: StaffRunner = async () => (ac.abort(), Promise.reject(new Error("aborted")));
    await expect(runPlan(mandrillPaths(tempRepo()), ConfigSchema.parse({}), planner([node("a")]), { goal: "g", staffer, signal: ac.signal })).rejects.toThrow("aborted");
  });
});

describe("running with a crew", () => {
  const review: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0, turns: 1, durationMs: 1 });
  const gate = (results: boolean[]): CommandRunner => async (command) => ({ type: "command", command, passed: results.shift() ?? true, exitCode: 0, timedOut: false, outputTail: "", durationMs: 1 });
  function fakeWorker(): WorkerRunner & { calls: WorkerRequest[] } {
    const calls: WorkerRequest[] = [];
    const runner: WorkerRunner = async (req) => {
      calls.push(req);
      const dir = path.join(req.cwd, "src", taskOf(req.prompt).slice(3));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "x.ts"), `// ${calls.length}\n`);
      return { output: { summary: "", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
    };
    return Object.assign(runner, { calls });
  }

  it("gives a node's worker and its repair the agent's expertise, model and effort; others stay Capuchin", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a"), node("b", { dependsOn: ["a"] })], crewOf([spec("colobus-css", { model: "small", effort: "low" })], { a: "colobus-css" }));
    const worker = fakeWorker();
    const events: string[] = [];
    const config = ConfigSchema.parse({ model: "m", work: { gates: ["t"] } });
    await runGraph(paths, config, g, { worker, reviewer: review, command: gate([false]) }, { onEvent: (e) => events.push(e) });
    expect(worker.calls.map((c) => [c.role, c.as, c.model, c.effort])).toEqual([
      ["capuchin", "colobus-css", "small", "low"],
      ["macaque", "colobus-css", "small", "low"],
      ["capuchin", undefined, "m", "high"],
    ]);
    expect(worker.calls[0]?.systemPrompt).toContain("know colobus-css");
    expect(worker.calls[1]?.systemPrompt).toContain("know colobus-css");
    expect(worker.calls[2]?.systemPrompt).not.toContain("<expertise>");
    expect(events).toContain("  [a] colobus-css is repairing (attempt 1 of 2)…");
  });

  it("gives the final review's repair to the agent whose node wrote the file", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a"), node("b")], crewOf([spec("colobus-css"), spec("tamarin-db")], { a: "colobus-css", b: "tamarin-db" }));
    let finals = 0;
    const picky: ReviewRunner = async (req) => {
      const blocks = req.diffLabel.endsWith("...HEAD") && ++finals === 1;
      const finding = { severity: "major" as const, category: "c", file: "src/b/x.ts", line: 1, title: "t", detail: "d", suggestion: null };
      return { output: { summary: "", findings: blocks ? [finding] : [] }, costUsd: 0, turns: 1, durationMs: 1 };
    };
    const worker = fakeWorker();
    const fixing: WorkerRunner = async (req) => {
      if (!req.prompt.includes("Fix these findings")) return worker(req);
      worker.calls.push(req);
      writeFileSync(path.join(req.cwd, "src/b/x.ts"), "// fixed\n");
      return { output: { summary: "", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
    };
    const { graph, state } = await runGraph(paths, ConfigSchema.parse({}), g, { worker: fixing, reviewer: picky, command: gate([]) });
    expect(state.finalReview?.passed).toBe(true);
    expect(worker.calls.at(-1)).toMatchObject({ as: "tamarin-db" });
    expect(graph.crew?.assignments.at(-1)).toEqual({ node: "final-review-fixes", agent: "tamarin-db" });
  });

  it("staffs the nodes an explore node adds, without changing agents already at work", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("look", { kind: "explore", writes: [] })], crewOf([spec("tamarin-db")], {}));
    saveGraph(paths, g);
    const explorer: ExploreRunner = async () => ({ output: { findings: "f", nodes: [node("a"), node("b")] }, costUsd: 0.1, turns: 1 });
    const staffer = fakeStaffer([crewOf([spec("colobus-css")], { a: "colobus-css", b: "tamarin-db" })]);
    const worker = fakeWorker();
    const { graph, state } = await runGraph(paths, ConfigSchema.parse({}), g, { worker, reviewer: review, command: gate([]), explorer, staffer });
    expect(worker.calls.map((c) => c.as).sort()).toEqual(["colobus-css", "tamarin-db"]);
    expect(graph.crew?.agents.map((a) => a.name)).toEqual(["tamarin-db", "colobus-css"]);
    expect(loadGraph(paths, "g1").crew).toEqual(graph.crew);
    expect(state.nodes.look?.costUsd).toBeCloseTo(0.2);
  });
});

describe("crew prompts", () => {
  it("does not accept a crew that assigns nobody, so the session itself must correct it", () => {
    expect(StaffOutputSchema.safeParse({ agents: [spec("colobus-css")], assignments: [] }).success).toBe(false);
    expect(StaffOutputSchema.safeParse({ agents: [], assignments: [{ node: "a", agent: "colobus-css" }] }).success).toBe(true); // a known agent, reused
  });

  it("keeps the worker's rules first and in charge", () => {
    const text = withExpertise("RULES", spec("colobus-css"));
    expect(text.startsWith("RULES\n")).toBe(true);
    expect(text).toMatch(/those win\.\n<expertise>\nknow colobus-css/);
    expect(withExpertise("RULES", undefined)).toBe("RULES");
  });

  it("tells Mandrill which models it may use", () => {
    const req: StaffRequest = { cwd: "/", goal: "g", nodes: [node("a")], models: [], model: "m", effort: "high", maxTurns: 1 };
    expect(buildStaffPrompt(req)).toContain("Set every agent's model to null");
    expect(buildStaffPrompt({ ...req, models: ["small"] })).toContain("Models you may give an agent: small;");
  });
});
