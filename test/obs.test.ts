import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewRunner } from "../src/agents/howler.js";
import type { WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import type { Graph, TaskNode } from "../src/graph/schema.js";
import {
  configureLedger,
  currentCtx,
  fileSink,
  memorySink,
  readLedger,
  record,
  withCtx,
  type LedgerEntry,
  type LedgerEvent,
} from "../src/obs/ledger.js";
import { StatsInputError, statsCommand } from "../src/obs/command.js";
import { aggregate, median, parseSince, reasonBucket, renderPlanStats, renderStats } from "../src/obs/stats.js";
import type { PlanRunner } from "../src/agents/silverback.js";
import { runPlan } from "../src/graph/plan.js";
import { newRunId } from "../src/work/run.js";
import type { CommandRunner } from "../src/work/gates.js";
import { runWork } from "../src/work/run.js";
import { taskOf, tempRepo } from "./helpers.js";

afterEach(() => configureLedger(null));

describe("ledger", () => {
  it("does nothing without a sink and never throws from a broken one", () => {
    expect(() => record({ type: "gate", gate: "contract", passed: true, violations: 0 })).not.toThrow();
    configureLedger({
      write: () => {
        throw new Error("disk full");
      },
    });
    expect(() => record({ type: "gate", gate: "contract", passed: true, violations: 0 })).not.toThrow();
  });

  it("stamps events with time and the merged context", async () => {
    const sink = memorySink();
    configureLedger(sink);
    await withCtx({ command: "run", planId: "p" }, async () => {
      await Promise.resolve();
      await withCtx({ nodeId: "n" }, async () => {
        expect(currentCtx()).toEqual({ command: "run", planId: "p", nodeId: "n" });
        record({ type: "gate", gate: "contract", passed: false, violations: 2 }, new Date("2026-11-16T10:00:00Z"));
      });
    });
    expect(sink.entries).toEqual([
      { v: 1, ts: "2026-11-16T10:00:00.000Z", ctx: { command: "run", planId: "p", nodeId: "n" }, type: "gate", gate: "contract", passed: false, violations: 2 },
    ]);
    expect(currentCtx()).toEqual({});
  });

  it("appends one file per month and reads them back, skipping torn lines", () => {
    const dir = path.join(tempRepo(), ".mandrill", "ledger");
    configureLedger(fileSink(dir));
    record({ type: "gate", gate: "contract", passed: true, violations: 0 }, new Date("2026-10-31T23:59:00Z"));
    record({ type: "gate", gate: "contract", passed: false, violations: 1 }, new Date("2026-11-01T00:01:00Z"));
    appendFileSync(path.join(dir, "2026-11.jsonl"), '{"v":1,"type":"ag');
    appendFileSync(path.join(dir, "2026-11.jsonl"), '\n{"v":1,"type":"gate"}\n'); // valid JSON, no ts or ctx
    writeFileSync(path.join(dir, "notes.txt"), "ignored");
    const { entries, skipped } = readLedger(dir);
    expect(entries.map((e) => e.ts.slice(0, 7))).toEqual(["2026-10", "2026-11"]);
    expect(skipped).toBe(2);
  });
});

// ---- events from real flows, with fake agents ---------------------------------------------

const passReview: ReviewRunner = async () => ({
  output: { summary: "ok", findings: [{ severity: "minor", category: "c", file: "app.ts", line: 1, title: "t", detail: "d", suggestion: null }] },
  costUsd: 0.05,
  turns: 1,
  durationMs: 1,
});

function commands(results: boolean[]): CommandRunner {
  let i = 0;
  return async (command) => {
    const passed = results[i++] ?? true;
    return { type: "command", command, passed, exitCode: passed ? 0 : 1, timedOut: false, outputTail: "", durationMs: 40 };
  };
}

const writeEach = (): WorkerRunner => {
  let n = 0;
  return async (req) => {
    n++;
    mkdirSync(path.join(req.cwd, "src"), { recursive: true });
    writeFileSync(path.join(req.cwd, "src", `${taskOf(req.prompt) === "do b" ? "b" : "a"}.ts`), `v${n}\n`);
    return { output: { summary: "s", filesChanged: [], notes: null }, denied: [], costUsd: 0.1, turns: 2, durationMs: 5 };
  };
};

describe("events from runWork", () => {
  it("records gates and the outcome under the run's id", async () => {
    const sink = memorySink();
    configureLedger(sink);
    const paths = mandrillPaths(tempRepo());
    const config = ConfigSchema.parse({ work: { gates: ["npm test"] } });
    const { record: rec } = await withCtx({ command: "do" }, () =>
      runWork(paths, config, { worker: writeEach(), reviewer: passReview, command: commands([false, true]) }, { goal: "g" }),
    );
    expect(rec.status).toBe("passed");
    const kinds = sink.entries.map((e) => (e.type === "gate" ? `gate:${e.gate}:${e.passed}` : e.type));
    expect(kinds).toEqual(["gate:contract:true", "gate:command:false", "gate:contract:true", "gate:command:true", "gate:review:true", "work"]);
    expect(sink.entries.every((e) => e.ctx.runId === rec.id && e.ctx.command === "do")).toBe(true);
    const work = sink.entries.at(-1);
    expect(work).toMatchObject({ type: "work", status: "passed", attempts: 2, files: 1 });
    const review = sink.entries.find((e) => e.type === "gate" && e.gate === "review");
    expect(review).toMatchObject({ findings: { critical: 0, major: 0, minor: 1, nit: 0 }, costUsd: 0.05 });
  });
});

describe("events from runPlan", () => {
  it("records the planning cost under the new plan's id, so stats --plan includes it", async () => {
    const sink = memorySink();
    configureLedger(sink);
    const planner: PlanRunner = async () => ({
      output: {
        name: "s",
        summary: "s",
        scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], 
        nodes: [{ id: "a", kind: "work", goal: "g", dependsOn: [], writes: ["a.ts"], reads: [], acceptance: [], gates: { commands: null, review: null } }],
      },
      costUsd: 0.25,
      turns: 2,
    });
    const graph = await withCtx({ command: "plan" }, () => runPlan(mandrillPaths(tempRepo()), ConfigSchema.parse({}), planner, { goal: "g" }));
    expect(sink.entries).toEqual([expect.objectContaining({ type: "plan", costUsd: 0.25, nodes: 1, ctx: { command: "plan", planId: graph.id } })]);
    const s = aggregate(sink.entries, { planId: graph.id });
    expect(s.planningUsd).toBeCloseTo(0.25);
    expect(s.totals.costUsd).toBeCloseTo(0.25);
    expect(renderPlanStats(s, graph.id)).toContain(`Plan ${graph.id}: planning $0.2500`);
  });
});

describe("events from runGraph", () => {
  it("records a node event per node and tags work events with plan and node", async () => {
    const sink = memorySink();
    configureLedger(sink);
    const node = (id: string, extra: Partial<TaskNode> = {}): TaskNode => ({
      id,
      kind: "work",
      goal: `do ${id}`,
      dependsOn: [],
      writes: [`src/${id}.ts`],
      reads: [],
      gates: { commands: [], review: false },
      ...extra,
    });
    const g: Graph = { version: 1, id: "g1", goal: "goal", summary: "", createdAt: "", model: "m", costUsd: 0, nodes: [node("a"), node("b", { dependsOn: ["a"] })], expansions: [] };
    await runGraph(mandrillPaths(tempRepo()), ConfigSchema.parse({}), g, { worker: writeEach(), reviewer: passReview, command: commands([]) });
    const nodes = sink.entries.filter((e) => e.type === "node");
    expect(nodes.map((e) => [e.ctx.planId, e.ctx.nodeId, e.type === "node" && e.status])).toEqual([
      ["g1", "a", "passed"],
      ["g1", "b", "passed"],
    ]);
    const works = sink.entries.filter((e) => e.type === "work");
    expect(works.map((e) => e.ctx.nodeId)).toEqual(["a", "b"]);
    expect(works.every((e) => typeof e.ctx.runId === "string")).toBe(true);
  });
});

// ---- aggregation ------------------------------------------------------------------------------

const at = (ts: string, ctx: LedgerEntry["ctx"], e: LedgerEvent): LedgerEntry => ({ v: 1, ts, ctx, ...e }) as LedgerEntry;
const agent = (name: "capuchin" | "macaque" | "howler", cost: number, extra: Partial<LedgerEvent & { type: "agent" }> = {}): LedgerEvent => ({
  type: "agent",
  agent: name,
  model: "m",
  ok: true,
  costUsd: cost,
  turns: 4,
  durationMs: 2000,
  usage: { input: 100, output: 50, cacheRead: 300, cacheWrite: 100 },
  ...extra,
});
const work = (status: "passed" | "failed", attempts: number, reason: string | null = null): LedgerEvent => ({
  type: "work",
  status,
  reason,
  attempts,
  costUsd: 0.3,
  durationMs: attempts * 1000,
  files: 1,
});

const sample: LedgerEntry[] = [
  at("2026-11-10T10:00:00Z", { command: "do" }, agent("capuchin", 0.2)),
  at("2026-11-10T10:01:00Z", { command: "do" }, { type: "gate", gate: "command", command: "npm test", passed: false, timedOut: false, durationMs: 3000 }),
  at("2026-11-10T10:02:00Z", { command: "do" }, agent("macaque", 0.1)),
  at("2026-11-10T10:03:00Z", { command: "do" }, { type: "gate", gate: "command", command: "npm test", passed: true, timedOut: false, durationMs: 1000 }),
  at("2026-11-10T10:04:00Z", { command: "do" }, { type: "gate", gate: "review", passed: true, findings: { critical: 0, major: 0, minor: 2, nit: 1 }, costUsd: 0.05 }),
  at("2026-11-10T10:05:00Z", { command: "do" }, work("passed", 2)),
  at("2026-11-15T09:00:00Z", { command: "run", planId: "p1", nodeId: "a" }, agent("capuchin", 0.4, { ok: false, error: "error_max_turns" })),
  at("2026-11-15T09:01:00Z", { command: "run", planId: "p1", nodeId: "a" }, work("failed", 1, "Capuchin failed (error_max_turns).")),
  at("2026-11-15T09:02:00Z", { command: "run", planId: "p1", nodeId: "a" }, { type: "node", kind: "work", status: "failed", costUsd: 0.4, durationMs: 60000 }),
  at("2026-11-16T09:00:00Z", { command: "run", planId: "p1", nodeId: "a" }, work("passed", 1)),
  at("2026-11-16T09:01:00Z", { command: "run", planId: "p1", nodeId: "a" }, { type: "node", kind: "work", status: "passed", costUsd: 0.3, durationMs: 30000 }),
  at("2026-11-16T09:02:00Z", { command: "run", planId: "p1", nodeId: "x" }, { type: "node", kind: "explore", status: "passed", costUsd: 0.1, durationMs: 9000, added: 3 }),
  at("2026-11-16T09:03:00Z", { command: "review" }, agent("howler", 0.5)),
];

describe("aggregate", () => {
  it("adds up agents, commands, cache use and failures", () => {
    const s = aggregate(sample);
    expect(s.totals).toMatchObject({ calls: 4, failed: 1 });
    expect(s.totals.costUsd).toBeCloseTo(1.2);
    expect(s.totals.cacheHitRate).toBeCloseTo(0.6); // 300 / (100 + 300 + 100)
    expect(s.byAgent.capuchin).toMatchObject({ calls: 2, failed: 1 });
    expect(s.byCommand.do?.costUsd).toBeCloseTo(0.3);
    expect(s.byCommand.review?.calls).toBe(1);
  });

  it("measures first-try passes, Macaque's rescues and failure reasons", () => {
    const w = aggregate(sample).work;
    expect(w).toMatchObject({ runs: 3, firstTryPassed: 1, neededRepair: 1, repairedPassed: 1, attempts: 4 });
    expect(w.byStatus).toEqual({ passed: 2, failed: 1 });
    expect(w.failureReasons).toEqual({ "agent ran out of turns": 1 });
  });

  it("tracks gates and nodes, adding up reruns of the same node", () => {
    const s = aggregate(sample);
    expect(s.gates.commands["npm test"]).toEqual({ runs: 2, failed: 1, timedOut: 0, durationMs: 4000 });
    expect(s.gates.review.findings).toEqual({ critical: 0, major: 0, minor: 2, nit: 1 });
    expect(s.nodes).toMatchObject({ runs: 3, exploreRuns: 1, added: 3 });
    expect(s.nodes.byNode["p1/a"]).toMatchObject({ status: "passed", runs: 2, durationMs: 90000 });
    expect(s.nodes.byNode["p1/a"]?.costUsd).toBeCloseTo(0.7);
    expect(s.plans).toBe(1);
  });

  it("filters by time and by plan", () => {
    expect(aggregate(sample, { since: new Date("2026-11-16T00:00:00Z") }).entries).toBe(4);
    const plan = aggregate(sample, { planId: "p1" });
    expect(plan.entries).toBe(6);
    expect(plan.byCommand.do).toBeUndefined();
  });
});

describe("statsCommand", () => {
  it("rejects an unreadable --since and reports skipped lines", () => {
    const dir = path.join(tempRepo(), ".mandrill", "ledger");
    expect(() => statsCommand(dir, { since: "soon" })).toThrow(StatsInputError);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "2026-11.jsonl"), sample.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
    const text = statsCommand(dir, { plan: "p1" }, { color: false });
    expect(text.stdout).toContain("Plan p1: planning");
    expect(text.stdout).toMatch(/a\s+work\s+passed/);
    expect(text.stderr).toBe("(1 unreadable ledger line(s) skipped)");
    const json = JSON.parse(statsCommand(dir, { json: true, since: "2026-11-15" }).stdout);
    expect(json).toMatchObject({ entries: 7, skippedLines: 1 });
  });
});

describe("runWork clock", () => {
  it("derives the run id and createdAt from one clock reading", async () => {
    let t = Date.parse("2026-11-16T10:00:00Z");
    const now = () => new Date((t += 1000));
    const paths = mandrillPaths(tempRepo());
    const { record: rec } = await runWork(paths, ConfigSchema.parse({}), { worker: writeEach(), reviewer: passReview, command: commands([]) }, {
      goal: "g",
      now,
    });
    expect(rec.id.startsWith(newRunId(new Date(rec.createdAt)).slice(0, 24))).toBe(true);
  });
});

describe("helpers", () => {
  it("parses --since values", () => {
    const now = new Date("2026-11-16T12:00:00Z");
    expect(parseSince("7d", now)?.toISOString()).toBe("2026-11-09T12:00:00.000Z");
    expect(parseSince("90m", now)?.toISOString()).toBe("2026-11-16T10:30:00.000Z");
    expect(parseSince("2026-11-01", now)?.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(parseSince("yesterday-ish", now)).toBeNull();
  });

  it("buckets failure reasons and computes medians", () => {
    expect(reasonBucket("Capuchin made no changes.")).toBe("no changes");
    expect(reasonBucket("Changes outside the writes contract; not repairable automatically.")).toBe("contract violation");
    expect(reasonBucket("Gates still failing after 2 repair attempt(s).")).toBe("gates still failing");
    expect(reasonBucket("Interrupted.")).toBe("interrupted");
    expect(reasonBucket("boom")).toBe("agent or system error");
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe("rendering", () => {
  it("summarizes the ledger", () => {
    const text = renderStats(aggregate(sample), false);
    expect(text).toContain("$1.20 over 4 agent calls (1 failed)");
    expect(text).toContain("cache hit 60%");
    expect(text).toContain("3 runs · 2 passed (67%) · first try 1 (33%)");
    expect(text).toContain("Macaque needed in 1 (33%); its repairs got 1 of them through (100%)");
    expect(text).toContain("not passed: agent ran out of turns ×1");
    expect(text).toContain("review findings: 0 critical, 0 major, 2 minor, 1 nit");
    expect(text).toContain("1 explore run(s) added 3 node(s)");
    expect(renderStats(aggregate([]), false)).toMatch(/^No ledger entries yet/);
  });

  it("shows one plan's nodes", () => {
    const text = renderPlanStats(aggregate(sample, { planId: "p1" }), "p1");
    expect(text).toContain("Plan p1: planning $0.0000");
    expect(text).toMatch(/a\s+work\s+passed\s+2\s+\$0\.7000\s+1\.5m/);
  });
});
