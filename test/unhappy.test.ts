import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentError } from "../src/agents/errors.js";
import type { ReviewRunner } from "../src/agents/howler.js";
import type { RescueRequest, RescueRunner } from "../src/agents/mandrill.js";
import type { WorkerRequest, WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { staffNodes } from "../src/graph/crew.js";
import { runGraph } from "../src/graph/execute.js";
import { nodeRecords, scoreCrew } from "../src/graph/kept.js";
import type { AgentSpec, Crew, Graph, TaskNode } from "../src/graph/schema.js";
import { loadGraph, saveGraph } from "../src/graph/store.js";
import { memoryAccess } from "../src/memory/access.js";
import { saveMemory, type Note } from "../src/memory/store.js";
import type { CommandRunner } from "../src/work/gates.js";
import { run, taskOf, tempRepo } from "./helpers.js";

/** What goes wrong around the crew and the memory: agents that die, clash or are interrupted, and bad state on disk. */

const node = (id: string): TaskNode => ({ id, kind: "work", goal: `do ${id}`, dependsOn: [], writes: [`src/${id}/**`], reads: [], gates: { commands: null, review: null } });
const spec = (name: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({ name, specialty: name, instructions: `know ${name}`, model: null, effort: "low", ...extra });
const graphOf = (nodes: TaskNode[], crew?: Crew): Graph => ({ version: 1, id: "g1", goal: "the goal", summary: "s", createdAt: "", model: "m", costUsd: 0, nodes, expansions: [], ...(crew ? { crew } : {}) });
const review: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0, turns: 1, durationMs: 1 });
const config = ConfigSchema.parse({ work: { gates: ["t"], maxRepairs: 0 } });
/** The gate passes where the file was written by an agent with a specialist's name starting with "good". */
const gate: CommandRunner = async (command, cwd) => {
  const id = ["a", "b"].find((x) => existsSync(path.join(cwd, "src", x, "x"))) ?? "a";
  const file = path.join(cwd, "src", id, "x");
  const passed = existsSync(file) && readFileSync(file, "utf8").startsWith("good");
  return { type: "command", command, passed, exitCode: passed ? 0 : 1, timedOut: false, outputTail: "", durationMs: 1 };
};
const writes = (req: WorkerRequest) => {
  const dir = path.join(req.cwd, "src", taskOf(req.prompt).slice(3));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "x"), req.as?.startsWith("good") ? `good ${req.systemPrompt.length}` : "bad");
  return { output: { summary: "", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
};

describe("an agent that dies", () => {
  const go = async (error: string) => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a")]);
    saveGraph(paths, g);
    const asked: RescueRequest[] = [];
    const rescuer: RescueRunner = async (req) => (asked.push(req), { output: { diagnosis: "Too much reading.", agent: spec("good-reader") }, costUsd: 0.05 });
    const worker: WorkerRunner = async (req) => {
      if (!req.as) throw new AgentError(error);
      return writes(req);
    };
    const { state } = await runGraph(paths, config, g, { worker, reviewer: review, command: gate, rescuer });
    return { asked, state };
  };

  it("by running out of turns gets help like any stuck node", async () => {
    const { asked, state } = await go("Capuchin failed (error_max_turns).");
    expect(asked[0]?.reason).toContain("error_max_turns");
    expect(state.nodes.a?.status).toBe("passed");
  });

  it("for a reason no agent can fix, such as a usage limit, does not", async () => {
    const { asked, state } = await go("Capuchin failed: You've hit your 5-hour limit");
    expect(asked).toEqual([]);
    expect(state.nodes.a).toMatchObject({ status: "failed", reason: expect.stringContaining("5-hour limit") });
  });
});

describe("two nodes stuck at once", () => {
  it("given different agents of the same name keep them, and their results, apart", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a"), node("b")]);
    saveGraph(paths, g);
    let waiting = 0;
    let open = () => {};
    const both = new Promise<void>((r) => (open = r));
    const rescuer: RescueRunner = async (req) => {
      if (++waiting === 2) open();
      await both;
      return { output: { diagnosis: "d", agent: spec("good-fixer", { instructions: `for ${req.node.id}` }) }, costUsd: 0 };
    };
    const { graph, state } = await runGraph(paths, config, g, { worker: async (r) => writes(r), reviewer: review, command: gate, rescuer });
    expect(Object.values(state.nodes).map((n) => n.status)).toEqual(["passed", "passed"]);
    const assigned = (id: string) => graph.crew?.assignments.find((a) => a.node === id)?.agent;
    expect(assigned("a")).not.toBe(assigned("b"));
    for (const id of ["a", "b"]) expect(nodeRecords(paths, "g1", id).at(-1)?.crewAgent).toBe(assigned(id));
    expect([...scoreCrew(paths, graph, "").values()].map((s) => s.tries)).toEqual([1, 1]);
  });
});

describe("an interrupt while Mandrill thinks about a stuck node", () => {
  it("cancels the node, keeps what it cost, starts nothing and leaves no worktree", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([node("a")]);
    saveGraph(paths, g);
    const ac = new AbortController();
    let calls = 0;
    const worker: WorkerRunner = async (r) => (calls++, writes(r));
    const rescuer: RescueRunner = async () => (ac.abort(), { output: { diagnosis: "d", agent: spec("good-fixer") }, costUsd: 0.05 });
    const { state } = await runGraph(paths, config, g, { worker, reviewer: review, command: gate, rescuer }, { signal: ac.signal });
    expect(calls).toBe(1);
    expect(state.nodes.a).toMatchObject({ status: "cancelled" });
    expect(state.nodes.a?.costUsd).toBeCloseTo(0.15);
    expect(run(paths.root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(loadGraph(paths, "g1").crew).toBeUndefined();
  });
});

describe("bad state on disk", () => {
  const note = (files: string[]): Note => ({ version: 1, id: "n", at: "2026-12-24T00:00:00.000Z", kind: "run", status: "passed", head: "f".repeat(40), title: "big", summary: "a big move", decisions: [], failed: [], open: [], files: files.map((f) => ({ path: f, blob: "0" })) });

  it("in the memory never stops work: a file that cannot be read, or very many files", () => {
    const paths = mandrillPaths(tempRepo());
    writeFileSync(path.join(paths.root, "locked.ts"), "x");
    chmodSync(path.join(paths.root, "locked.ts"), 0);
    saveMemory(paths, note(["locked.ts", "app.ts"]), "# P");
    expect(memoryAccess(paths, config)!.brief("big")).toContain("a big move");

    const long = "d".repeat(200);
    mkdirSync(path.join(paths.root, long));
    const many = Array.from({ length: 12_000 }, (_, i) => `${long}/${i}`);
    for (const f of many) writeFileSync(path.join(paths.root, f), "");
    saveMemory(paths, note(many), "# P");
    expect(memoryAccess(paths, config)!.brief("big")).toContain("a big move");
  });

  it("a kept agent whose model is no longer allowed falls back to the default model", async () => {
    const kept = [{ agent: spec("colobus-css", { model: "gone" }), results: [] }];
    const { crew } = await staffNodes(config, async () => ({ output: { agents: [], assignments: [{ node: "a", agent: "colobus-css" }] }, costUsd: 0 }), { cwd: "/", goal: "g", nodes: [node("a")], kept, event: "" });
    expect(crew?.agents[0]).toMatchObject({ name: "colobus-css", model: null });
  });
});
