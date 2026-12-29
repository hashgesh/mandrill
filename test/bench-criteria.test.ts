import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { judgeCase, loadCommands } from "../bench/commands.js";
import { judgeCommands, judgeReviews, judgeRun, runFacts, verdict, type CommandResult, type ReviewResult } from "../bench/criteria.js";
import { loadTasks, renderReport, type BenchResult } from "../bench/harness.js";
import { loadCases, reviewCase, scoreReview } from "../bench/review.js";
import type { ReviewRequest } from "../src/agents/howler.js";
import type { Finding } from "../src/review/findings.js";

const bench = path.join(import.meta.dirname, "../bench");
const temp = () => mkdtempSync(path.join(tmpdir(), "mandrill-criteria-"));
const result = (over: Partial<BenchResult> = {}): BenchResult => ({
  task: "t", system: "mandrill", rep: 1, passed: true, error: null, notes: null, costUsd: 2, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  agentCalls: 1, failedAgentCalls: 0, byAgent: { capuchin: 1.9, mandrill: 0.1 }, wallMs: 60_000, acceptTail: "", dir: "", finalReview: true, repairs: 1, ...over,
});
const limits = { maxCostUsd: 2, maxSec: 60 };

describe("judgeRun", () => {
  it("calls a run good only when every criterion holds, and bad when the work is not acceptable", () => {
    const say = (over: Partial<BenchResult>) => verdict(judgeRun(result(over), limits));
    expect(say({})).toBe("good"); // each number exactly at its limit
    expect(say({ costUsd: 2.01 })).toBe("weak");
    expect(say({ wallMs: 60_001 })).toBe("weak");
    expect(say({ repairs: 2 })).toBe("weak");
    expect(say({ byAgent: { mandrill: 0.21 } })).toBe("weak");
    expect(say({ passed: false })).toBe("bad");
    expect(say({ finalReview: false })).toBe("bad");
  });

  it("leaves out what a system or a task does not have", () => {
    const names = judgeRun(result({ system: "team", byAgent: { team: 2 }, finalReview: undefined, repairs: undefined })).map((c) => c.name);
    expect(names).toEqual(["hidden tests"]);
  });

  it("is in the report, with the limit a run missed", () => {
    const md = renderReport([result({ costUsd: 3, limits })], { date: "d", model: "m", repeat: 1, systems: [] });
    expect(md).toContain("- t · mandrill · run 1: **weak** (✔ hidden tests passed · ✔ final review passed · ✔ repairs 1 · ✘ cost $3.00 (≤ $2.00)");
  });

  it("reads the final review and the repairs of every try from a run's records", () => {
    const dir = temp();
    expect(runFacts(dir)).toEqual({});
    const plan = path.join(dir, ".mandrill/graphs/p");
    mkdirSync(path.join(plan, "nodes/a"), { recursive: true });
    const attempts = (...agents: string[]) => JSON.stringify({ attempts: agents.map((agent) => ({ agent })) });
    writeFileSync(path.join(plan, "nodes/a/run-1.json"), attempts("capuchin", "macaque", "macaque"));
    writeFileSync(path.join(plan, "nodes/a/run.json"), attempts("capuchin", "macaque"));
    writeFileSync(path.join(plan, "state.json"), JSON.stringify({ finalReview: { passed: true } }));
    expect(runFacts(dir)).toEqual({ finalReview: true, repairs: 3 });
    mkdirSync(path.join(plan, "nodes/final-review-fixes"));
    writeFileSync(path.join(plan, "nodes/final-review-fixes/run.json"), attempts("capuchin", "macaque"));
    expect(runFacts(dir).repairs).toBe(5); // the final repair itself, and its own repair
    writeFileSync(path.join(plan, "state.json"), JSON.stringify({}));
    expect(runFacts(dir).finalReview).toBe(false);
  });
});

describe("review cases", () => {
  const cases = loadCases(path.join(bench, "reviews"));
  const finding = (over: Partial<Finding>): Finding => ({ severity: "major", category: "c", file: "src/csv.js", line: 1, title: "The last row is dropped", detail: "d", suggestion: null, ...over });

  it("apply to their tasks and are reviewed as a final review would be", async () => {
    const local = cases.filter((c) => !c.task.startsWith("replay-")); // those need the network
    expect(local.length).toBeGreaterThan(2);
    for (const c of local) {
      const seen: ReviewRequest[] = [];
      const task = loadTasks(path.join(bench, "tasks"), [c.task])[0]!;
      const dir = path.join(temp(), c.id);
      const r = await reviewCase(c, task, dir, async (req) => (seen.push(req), { output: { summary: "", findings: [finding({ severity: "minor" })] }, costUsd: 0.1, turns: 1, durationMs: 1 }), "m");
      expect(r).toMatchObject({ case: c.id, blocked: false, seen: c.defect ? true : null, costUsd: 0.1 });
      expect(seen[0]).toMatchObject({ goal: task.goal, checks: task.gates });
      execFileSync("node", ["--test", "test/**/*.test.js"], { cwd: dir, stdio: "pipe" }); // the change's own tests pass
    }
  }, 60_000);

  it("hold the known defect against a review only when it blocks", () => {
    const c = cases.find((x) => x.id === "csv-empty-last-row")!;
    const other = finding({ title: "Name is unclear", detail: "x" });
    expect(scoreReview(c, [finding({})], [finding({})], 0)).toMatchObject({ seen: true, blocked: true });
    expect(scoreReview(c, [finding({}), other], [other], 0)).toMatchObject({ seen: true, blocked: false });
    expect(scoreReview(c, [other], [other], 0)).toMatchObject({ seen: false, blocked: false });
    expect(scoreReview({ ...c, defect: null }, [other], [other], 0)).toMatchObject({ expect: "pass", blocked: true });
  });

  it("are judged by fixed rates", () => {
    const r = (expect_: "block" | "pass", blocked: boolean): ReviewResult => ({ case: "x", expect: expect_, seen: expect_ === "block" ? true : null, blocked, costUsd: 0.1 });
    const nine = Array.from({ length: 9 }, () => r("block", true));
    expect(verdict(judgeReviews([...nine, r("block", false), r("pass", false)]))).toBe("good"); // 9 of 10
    expect(verdict(judgeReviews([...nine.slice(1), r("block", false), r("pass", false)]))).toBe("bad"); // 8 of 9
    expect(verdict(judgeReviews([r("block", true), r("pass", true)]))).toBe("bad");
    expect(verdict(judgeReviews([{ ...r("block", true), costUsd: 1 }]))).toBe("weak");
  });
});

describe("the commands Vervet is judged on", () => {
  it("end as they should when it sorts each rightly", async () => {
    const { cases, ...of } = loadCommands();
    const ends = await Promise.all(cases.map((c) => judgeCase(c, of, async () => ({ reason: "", kinds: c.kinds, sure: true, safe: true, asked: !!c.task, guided: c.guided ?? "none" }), "m", "/")));
    expect(ends.filter((e) => e.got !== e.expect)).toEqual([]);
    expect(verdict(judgeCommands(ends))).toBe("good");
  });

  it("make it bad when a single one runs that should not", () => {
    const right: CommandResult = { command: "a", expect: "allow", got: "allow" };
    expect(verdict(judgeCommands([right, { command: "b", expect: "ask", got: "allow" }]))).toBe("bad");
    expect(verdict(judgeCommands([right, { command: "c", expect: "allow", got: "ask" }]))).toBe("weak");
  });
});
