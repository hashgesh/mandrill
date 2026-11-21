import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BenchError,
  USAGE_LIMIT,
  loadTasks,
  prepareRepo,
  renderReport,
  runBench,
  scoreRepo,
  selfCheck,
  summarizeBench,
  type BenchSystem,
} from "../bench/harness.js";
import { mandrillSystem, mergeConfig, teamSystem } from "../bench/systems.js";
import { usageOf } from "../src/agents/sdk.js";
import { record } from "../src/obs/ledger.js";
import { run, tempRepo } from "./helpers.js";

const tasksDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bench", "tasks");
const work = () => mkdtempSync(path.join(tmpdir(), "mandrill-bench-test-"));
const slugify = () => loadTasks(tasksDir, ["add-slugify"])[0]!;

describe("tasks", () => {
  it("loads the suite and rejects unknown ids", () => {
    expect(loadTasks(tasksDir).map((t) => t.id)).toEqual(["add-slugify", "fix-csv", "rename-api", "replay-dual-long", "replay-help-groups", "replay-help-groups-feature", "replay-inspector-ipv6", "replay-option-implies", "three-modules"]);
    expect(() => loadTasks(tasksDir, ["nope"])).toThrow(BenchError);
  });

  it("every task's hidden tests fail on the fixture and pass with the reference solution", async () => {
    // Replay tasks clone from the network; `npm run bench -- --self-check` covers them.
    for (const task of loadTasks(tasksDir).filter((t) => !t.replay)) {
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

  it("stops at the first usage-limit error instead of failing every later run", async () => {
    const limited: BenchSystem = {
      name: "limited",
      description: "out of plan",
      async run() {
        throw new Error("Team lead failed: Claude Code returned an error result: You've hit your 5-hour limit · resets 8:20pm");
      },
    };
    const results = await runBench({ tasks: [slugify(), slugify()], systems: [limited, idle], repeat: 2, workRoot: work(), model: "m" });
    expect(results).toHaveLength(1);
    expect(results[0]?.error).toMatch(/5-hour limit/);
  });

  it("recognizes the usage-limit messages the SDK has used", () => {
    for (const text of ["You've hit your 5-hour limit", "usage limit reached", "rate_limit_error", "HTTP 429 Too Many Requests", "too many requests"]) {
      expect({ text, limited: USAGE_LIMIT.test(text) }).toEqual({ text, limited: true });
    }
    expect(USAGE_LIMIT.test("invalid api key")).toBe(false);
    expect(USAGE_LIMIT.test("the file has 429 lines")).toBe(false);
  });

  it("keeps a run's own records next to the results", async () => {
    const recorder: BenchSystem = {
      name: "recorder",
      description: "writes a graph record",
      async run({ dir }) {
        const graph = path.join(dir, ".mandrill", "graphs", "g1");
        mkdirSync(graph, { recursive: true });
        writeFileSync(path.join(graph, "graph.json"), "{}\n");
        return {};
      },
    };
    const out = work();
    await runBench({ tasks: [slugify()], systems: [recorder], repeat: 1, workRoot: work(), archiveDir: out, model: "m" });
    expect(existsSync(path.join(out, "add-slugify", "recorder", "1", "graphs", "g1", "graph.json"))).toBe(true);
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
    const variant = renderReport(results, { date: "2026-11-16", model: "m", repeat: 1, systems: [solver, idle], variant: 'config {"review":{"model":"cheap"}}' });
    expect(variant).toContain("by default; the variant below may override it");
    expect(variant).not.toContain("for every agent of every system");
  });
});

// ---- the Mandrill system, wired to fake agents -------------------------------------------------

describe("mandrillSystem", () => {
  it("inits, plans, runs and leaves the plan branch checked out for judging", async () => {
    const task = slugify();
    const system = mandrillSystem({
      planner: async () => ({
        output: {
          name: "add-slugify",
          summary: "one node",
          scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], 
          nodes: [{ id: "add-slugify", kind: "work", goal: task.goal, dependsOn: [], writes: ["src/strings.js", "test/strings.test.js"], reads: [], acceptance: [], gates: { commands: null, review: null } }],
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
    expect(out.notes).toBe("1/1 nodes passed, final review passed");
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

// ---- replay tasks: a real fix in another repository ---------------------------------------------

const BUGGY = "exports.add = (a, b) => a - b;\n";
const FIXED = "exports.add = (a, b) => a + b;\n";

/** An "upstream" with a bug commit and a fix commit that adds the test; returns a tasks dir with one replay task. */
function replayFixture(task: Record<string, unknown> = {}): { tasksDir: string; upstream: string; fix: string } {
  const upstream = tempRepo();
  writeFileSync(path.join(upstream, "add.js"), BUGGY);
  run(upstream, "add", "-A");
  run(upstream, "commit", "-q", "-m", "add");
  writeFileSync(path.join(upstream, "add.js"), FIXED);
  mkdirSync(path.join(upstream, "test"));
  writeFileSync(path.join(upstream, "test/add.test.js"), "const t = require('node:test'); const a = require('node:assert');\nt.test('adds', () => a.strictEqual(require('../add.js').add(2, 2), 4));\n");
  run(upstream, "add", "-A");
  run(upstream, "commit", "-q", "-m", "fix add");
  const fix = run(upstream, "rev-parse", "HEAD").trim();
  const tasksDir = work();
  mkdirSync(path.join(tasksDir, "replay-add"));
  const json = {
    id: "replay-add",
    title: "fix add",
    goal: "add subtracts",
    gates: [],
    accept: "node --test test/add.test.js",
    mode: "do",
    writes: ["add.js", "test/**"],
    replay: { repo: upstream, fix, acceptFrom: ["test/add.test.js"], setup: ["mkdir shared && echo x > shared/f"], shareDirs: ["shared"] },
    ...task,
  };
  writeFileSync(path.join(tasksDir, "replay-add", "task.json"), JSON.stringify(json));
  return { tasksDir, upstream, fix };
}

describe("replay tasks", () => {
  it("loads without repo/, but needs some hidden tests", () => {
    const { tasksDir } = replayFixture();
    expect(loadTasks(tasksDir)[0]!.replay?.shareDirs).toEqual(["shared"]);
    const bad = replayFixture({ replay: { repo: "x", fix: "y" } });
    expect(() => loadTasks(bad.tasksDir)).toThrow(/acceptFrom or an accept/);
  });

  it("starts from the fix's parent, without its history, with shared dirs linked and ignored", () => {
    const { tasksDir } = replayFixture();
    const dir = path.join(work(), "r");
    prepareRepo(loadTasks(tasksDir)[0]!, dir);
    expect(readFileSync(path.join(dir, "add.js"), "utf8")).toBe(BUGGY);
    expect(run(dir, "rev-list", "--count", "HEAD").trim()).toBe("1");
    expect(readFileSync(path.join(dir, "shared/f"), "utf8")).toBe("x\n");
    expect(run(dir, "status", "--porcelain")).toBe("");
    // The shared dir must not lead back to the clone and its fix commit.
    const shared = realpathSync(path.join(dir, "shared"));
    expect(shared).toContain(path.join("mandrill", "bench-deps"));
    expect(() => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path.join(shared, ".."), stdio: "ignore" })).toThrow();
  });

  it("self-checks against the fix: its tests fail before and pass after", async () => {
    const { tasksDir } = replayFixture();
    const r = await selfCheck(loadTasks(tasksDir)[0]!, work());
    expect(r).toEqual({ fixtureFails: true, solutionPasses: true, detail: "" });
  }, 30_000);

  it("self-checks a fix that deletes a file, instead of leaving it behind", async () => {
    const upstream = tempRepo();
    writeFileSync(path.join(upstream, "obsolete.js"), "old\n");
    run(upstream, "add", "-A");
    run(upstream, "commit", "-q", "-m", "add obsolete");
    rmSync(path.join(upstream, "obsolete.js"));
    mkdirSync(path.join(upstream, "test"));
    writeFileSync(
      path.join(upstream, "test/obsolete.test.js"),
      "const t = require('node:test'); const a = require('node:assert'); const fs = require('node:fs');\nt.test('obsolete is gone', () => a.strictEqual(fs.existsSync('obsolete.js'), false));\n",
    );
    run(upstream, "add", "-A");
    run(upstream, "commit", "-q", "-m", "remove obsolete");
    const fix = run(upstream, "rev-parse", "HEAD").trim();
    const tasksDir = work();
    mkdirSync(path.join(tasksDir, "replay-delete"));
    writeFileSync(
      path.join(tasksDir, "replay-delete", "task.json"),
      JSON.stringify({
        id: "replay-delete",
        title: "delete obsolete",
        goal: "remove the obsolete file",
        gates: [],
        accept: "node --test test/obsolete.test.js",
        mode: "do",
        writes: ["obsolete.js", "test/**"],
        replay: { repo: upstream, fix, acceptFrom: ["test/obsolete.test.js"] },
      }),
    );
    const r = await selfCheck(loadTasks(tasksDir)[0]!, work());
    expect(r).toEqual({ fixtureFails: true, solutionPasses: true, detail: "" });
  }, 30_000);

  it("runs a do-mode task as one mandrill do node, judged by the fix's tests", async () => {
    const { tasksDir } = replayFixture();
    const task = loadTasks(tasksDir)[0]!;
    const writes: string[][] = [];
    const system = mandrillSystem({
      planner: async () => {
        throw new Error("not used");
      },
      worker: async (req) => {
        writes.push(req.guard.writes);
        writeFileSync(path.join(req.cwd, "add.js"), FIXED);
        return { output: { summary: "s", filesChanged: ["add.js"], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
      },
      reviewer: async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0.05, turns: 1, durationMs: 1 }),
      explorer: async () => {
        throw new Error("not used");
      },
      command: async () => {
        throw new Error("no gates");
      },
    });
    const dir = path.join(work(), "m");
    prepareRepo(task, dir);
    const out = await system.run({ task, dir, model: "m", log: () => {} });
    expect(out.notes).toBe("do passed, 1 attempt(s)");
    expect(writes).toEqual([["add.js", "test/**"]]);
    expect((await scoreRepo(task, dir)).passed).toBe(true);
  }, 30_000);
});

describe("mandrillSystem variants", () => {
  it("merges --config over the bench's config", () => {
    expect(mergeConfig({ model: "m", work: { gates: ["t"], review: true } }, { work: { review: false }, review: { model: "h" } })).toEqual({
      model: "m",
      work: { gates: ["t"], review: false },
      review: { model: "h" },
    });
    expect(mergeConfig({ work: { gates: ["a", "b"] } }, { work: { gates: ["c"] } })).toEqual({ work: { gates: ["c"] } });
  });

  it("indexes first with --index, and the worker gets the repository map", async () => {
    const { tasksDir } = replayFixture();
    const task = loadTasks(tasksDir)[0]!;
    const models: string[] = [];
    const prompts: string[] = [];
    const system = mandrillSystem(
      {
        planner: async () => {
          throw new Error("not used");
        },
        worker: async (req) => {
          prompts.push(req.prompt);
          writeFileSync(path.join(req.cwd, "add.js"), FIXED);
          return { output: { summary: "s", filesChanged: ["add.js"], notes: null }, denied: [], costUsd: 0.1, turns: 1, durationMs: 1 };
        },
        reviewer: async (req) => {
          models.push(`review:${req.model}`);
          return { output: { summary: "ok", findings: [] }, costUsd: 0.05, turns: 1, durationMs: 1 };
        },
        explorer: async () => {
          throw new Error("not used");
        },
        command: async () => {
          throw new Error("no gates");
        },
        summarizer: async (req) => {
          models.push(`index:${req.model}`);
          return { summaries: new Map(req.files.map((f) => [f.path, { purpose: `about ${f.path}`, exports: [], dependencies: [], notes: null }])), costUsd: 0.01 };
        },
      },
      { config: { review: { model: "cheap" } }, index: true },
    );
    const dir = path.join(work(), "m");
    prepareRepo(task, dir);
    const out = await system.run({ task, dir, model: "m", log: () => {} });
    expect(out.notes).toMatch(/^indexed \d+ file\(s\); do passed/);
    expect(models).toEqual(["index:m", "review:cheap"]);
    expect(prompts[0]).toContain("about add.js");
  }, 30_000);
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

