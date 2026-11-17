import { cpSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BenchError,
  loadTasks,
  prepareRepo,
  renderReport,
  runBench,
  scoreRepo,
  selfCheck,
  summarizeBench,
  type BenchSystem,
} from "../bench/harness.js";
import { mandrillSystem, teamSystem } from "../bench/systems.js";
import { usageOf } from "../src/agents/sdk.js";
import { record } from "../src/obs/ledger.js";
import { run } from "./helpers.js";

const tasksDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bench", "tasks");
const work = () => mkdtempSync(path.join(tmpdir(), "mandrill-bench-test-"));
const slugify = () => loadTasks(tasksDir, ["add-slugify"])[0]!;

describe("tasks", () => {
  it("loads the suite and rejects unknown ids", () => {
    expect(loadTasks(tasksDir).map((t) => t.id)).toEqual(["add-slugify", "fix-csv", "rename-api", "three-modules"]);
    expect(() => loadTasks(tasksDir, ["nope"])).toThrow(BenchError);
  });

  it("every task's hidden tests fail on the fixture and pass with the reference solution", async () => {
    for (const task of loadTasks(tasksDir)) {
      const r = await selfCheck(task, path.join(work(), task.id));
      expect({ task: task.id, ...r, detail: "" }).toEqual({ task: task.id, fixtureFails: true, solutionPasses: true, detail: "" });
    }
  }, 60_000);

  it("prepares a committed fixture without the hidden tests", () => {
    const dir = path.join(work(), "repo");
    prepareRepo(slugify(), dir);
    expect(existsSync(path.join(dir, "src/strings.js"))).toBe(true);
    expect(existsSync(path.join(dir, "accept"))).toBe(false);
    expect(run(dir, "status", "--porcelain")).toBe("");
  });
});

// ---- the harness with fake systems ------------------------------------------------------------

const agentEvent = (agent: "team" | "capuchin", costUsd: number) =>
  record({ type: "agent", agent, model: "m", ok: true, costUsd, turns: 2, durationMs: 10, usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0 } });

const solver: BenchSystem = {
  name: "solver",
  description: "applies the reference solution",
  async run({ task, dir }) {
    agentEvent("capuchin", 0.25);
    agentEvent("capuchin", 0.25);
    cpSync(path.join(task.dir, "solution"), dir, { recursive: true, force: true });
    return { notes: "solved" };
  },
};
const idle: BenchSystem = {
  name: "idle",
  description: "does nothing",
  async run() {
    agentEvent("team", 0.1);
    return {};
  },
};
const crasher: BenchSystem = {
  name: "crasher",
  description: "solves, then throws",
  async run(ctx) {
    await solver.run(ctx);
    throw new Error("lost connection");
  },
};

describe("runBench", () => {
  it("runs every system on every task, judges by hidden tests and measures cost from the ledger", async () => {
    const results = await runBench({ tasks: [slugify()], systems: [solver, idle, crasher], repeat: 2, workRoot: work(), model: "m" });
    expect(results.map((r) => [r.system, r.rep, r.passed])).toEqual([
      ["solver", 1, true],
      ["idle", 1, false],
      ["crasher", 1, true], // judged on what it left behind
      ["solver", 2, true],
      ["idle", 2, false],
      ["crasher", 2, true],
    ]);
    const s = results[0]!;
    expect(s).toMatchObject({ costUsd: 0.5, agentCalls: 2, byAgent: { capuchin: 0.5 }, notes: "solved", error: null });
    expect(results[1]!.acceptTail).toMatch(/slugify/);
    expect(results[2]!.error).toBe("lost connection");
    // Ledger costs never leak between runs.
    expect(results[1]!.costUsd).toBeCloseTo(0.1);
  }, 60_000);

  it("times a run out by the task's deadline", async () => {
    const slow: BenchSystem = {
      name: "slow",
      description: "waits for the deadline",
      run: ({ signal }) =>
        new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    };
    const task = { ...slugify(), timeoutSec: 1 };
    const [r] = await runBench({ tasks: [task], systems: [slow], repeat: 1, workRoot: work(), model: "m" });
    expect(r).toMatchObject({ passed: false, error: "timed out after 1s" });
  });

  it("summarizes and reports per system", async () => {
    const results = await runBench({ tasks: [slugify()], systems: [solver, idle], repeat: 1, workRoot: work(), model: "m" });
    const [a, b] = summarizeBench(results);
    expect(a).toMatchObject({ system: "solver", runs: 1, passed: 1, passRate: 1, meanCostUsd: 0.5, costPerPassUsd: 0.5, cacheHitRate: 0.75 });
    expect(b).toMatchObject({ system: "idle", passed: 0, costPerPassUsd: null });
    const md = renderReport(results, { date: "2026-11-16", model: "m", repeat: 1, systems: [solver, idle] });
    expect(md).toContain("| solver | 1/1 (100%) | $0.50 | $0.50 |");
    expect(md).toContain("| add-slugify | idle | 1 | ✘ fail |");
    expect(md).toContain("- **idle**: does nothing");
  });
});

// ---- the Mandrill system, wired to fake agents -------------------------------------------------

describe("mandrillSystem", () => {
  it("inits, plans, runs and leaves the plan branch checked out for judging", async () => {
    const task = slugify();
    const system = mandrillSystem({
      planner: async () => ({
        output: {
          summary: "one node",
          nodes: [{ id: "add-slugify", kind: "work", goal: task.goal, dependsOn: [], writes: ["src/strings.js", "test/strings.test.js"], reads: [], gates: { commands: null, review: null } }],
        },
        costUsd: 0.1,
        turns: 1,
      }),
      worker: async (req) => {
        cpSync(path.join(task.dir, "solution"), req.cwd, { recursive: true, force: true });
        return { output: { summary: "s", filesChanged: [], notes: null }, denied: [], costUsd: 0.2, turns: 3, durationMs: 1 };
      },
      reviewer: async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0.05, turns: 1, durationMs: 1 }),
      explorer: async () => {
        throw new Error("not used");
      },
      command: async (command, cwd) => {
        const { runCommandGate } = await import("../src/work/gates.js");
        return runCommandGate(command, cwd, 60_000);
      },
    });
    const dir = path.join(work(), "m");
    prepareRepo(task, dir);
    const out = await system.run({ task, dir, model: "m", log: () => {} });
    expect(out.notes).toBe("1/1 nodes passed");
    expect(run(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toMatch(/^mandrill\//);
    expect((await scoreRepo(task, dir)).passed).toBe(true);
    const config = JSON.parse(readFileSync(path.join(dir, ".mandrill/config.json"), "utf8"));
    expect(config.work.gates).toEqual(task.gates);
  }, 60_000);

  it("describes both systems for the report", () => {
    expect(mandrillSystem().description).toMatch(/no agent has a shell/);
    expect(teamSystem().description).toMatch(/shell access/);
  });
});

describe("usageOf", () => {
  it("counts every model call through modelUsage, subagents included", () => {
    const result = {
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        a: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 20 },
        b: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 },
      },
    };
    expect(usageOf(result as never)).toEqual({ input: 11, output: 7, cacheRead: 103, cacheWrite: 24 });
  });
});

