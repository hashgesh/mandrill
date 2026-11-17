import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildReviewPrompt, type ReviewRequest, type ReviewRunner } from "../src/agents/howler.js";
import { ConfigError, ConfigSchema, loadConfig } from "../src/core/config.js";
import { initProject } from "../src/core/init.js";
import { mandrillPaths } from "../src/core/paths.js";
import { evaluateGate, reviewOutputJsonSchema, type Finding } from "../src/review/findings.js";
import { renderReport } from "../src/review/render.js";
import { ReviewInputError, runReview } from "../src/review/review.js";
import { run, tempRepo } from "./helpers.js";

const finding = (severity: Finding["severity"], title: string = severity): Finding => ({
  severity,
  category: "correctness",
  file: "app.ts",
  line: 1,
  title,
  detail: "detail",
  suggestion: null,
});

function fakeRunner(findings: Finding[]): ReviewRunner & { calls: ReviewRequest[] } {
  const calls: ReviewRequest[] = [];
  const runner = (async (req: ReviewRequest) => {
    calls.push(req);
    return { output: { summary: "Changes the answer.", findings }, costUsd: 0.01, turns: 2, durationMs: 1500 };
  }) as ReviewRunner & { calls: ReviewRequest[] };
  runner.calls = calls;
  return runner;
}

describe("evaluateGate", () => {
  it("fails on findings at or above the threshold", () => {
    expect(evaluateGate([finding("minor")], "major").passed).toBe(true);
    const gate = evaluateGate([finding("nit"), finding("major"), finding("critical")], "major");
    expect(gate.passed).toBe(false);
    expect(gate.blocking.map((f) => f.severity)).toEqual(["major", "critical"]);
  });
});

describe("reviewOutputJsonSchema", () => {
  it("is a plain object schema without $schema", () => {
    const schema = reviewOutputJsonSchema();
    expect(schema.type).toBe("object");
    expect(schema).not.toHaveProperty("$schema");
    expect(schema.required).toEqual(["summary", "findings"]);
  });
});

describe("config", () => {
  it("defaults when the file is missing", () => {
    const cfg = loadConfig("/nonexistent/config.json");
    expect(cfg.model).toBe("claude-opus-5-5");
    expect(cfg.review.failOn).toBe("major");
  });

  it("rejects invalid values", () => {
    const dir = tempRepo();
    const file = path.join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ review: { failOn: "huge" } }));
    expect(() => loadConfig(file)).toThrow(ConfigError);
  });
});

describe("config defaults", () => {
  it("fills index and map settings and bounds concurrency", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.review.useIndex).toBe(true);
    expect(cfg.review.indexMapBytes).toBe(40_000);
    expect(cfg.index).toMatchObject({ effort: "low", maxFileBytes: 100_000, batchBytes: 60_000, concurrency: 4 });
    expect(cfg.index.exclude).toContain("**/node_modules/**");
    expect(ConfigSchema.safeParse({ index: { concurrency: 17 } }).success).toBe(false);
  });
});

describe("initProject", () => {
  it("creates the layout and never overwrites", () => {
    const paths = mandrillPaths(tempRepo());
    const first = initProject(paths);
    expect(existsSync(paths.reviewRules)).toBe(true);
    expect(ConfigSchema.parse(JSON.parse(readFileSync(paths.config, "utf8")))).toBeTruthy();
    expect(first.skipped).toEqual([]);

    writeFileSync(paths.reviewRules, "custom");
    const second = initProject(paths);
    expect(second.created).toEqual([]);
    expect(readFileSync(paths.reviewRules, "utf8")).toBe("custom");
  });
});

describe("runReview", () => {
  it("skips the agent when there is nothing to review", async () => {
    const paths = mandrillPaths(tempRepo());
    const runner = fakeRunner([]);
    const outcome = await runReview(paths, ConfigSchema.parse({}), runner, {
      source: { kind: "worktree", includeUntracked: true },
    });
    expect(outcome.kind).toBe("empty");
    expect(runner.calls).toHaveLength(0);
  });

  it("passes rules and diff to the runner, sorts findings, applies the gate and saves the report", async () => {
    const paths = mandrillPaths(tempRepo());
    initProject(paths);
    writeFileSync(paths.reviewRules, "Never change the answer.");
    run(paths.root, "add", ".");
    run(paths.root, "commit", "-q", "-m", "mandrill init");
    writeFileSync(path.join(paths.root, "app.ts"), "export const answer = 42;\n");

    const runner = fakeRunner([finding("nit"), finding("critical")]);
    const outcome = await runReview(paths, ConfigSchema.parse({ review: { effort: "xhigh" } }), runner, {
      source: { kind: "worktree", includeUntracked: true },
      now: () => new Date("2026-11-16T10:00:00.000Z"),
    });

    expect(runner.calls[0]?.rules).toBe("Never change the answer.");
    expect(runner.calls[0]?.effort).toBe("xhigh");
    expect(runner.calls[0]?.files).toEqual(["app.ts"]);
    if (outcome.kind !== "reviewed") throw new Error("expected a review");
    expect(outcome.report.findings.map((f) => f.severity)).toEqual(["critical", "nit"]);
    expect(outcome.report.gate.passed).toBe(false);
    expect(path.basename(outcome.savedTo)).toBe("2026-11-16T10-00-00-000Z.json");
    expect(JSON.parse(readFileSync(outcome.savedTo, "utf8")).summary).toBe("Changes the answer.");
  });

  it("refuses diffs over the size limit instead of truncating", async () => {
    const paths = mandrillPaths(tempRepo());
    writeFileSync(path.join(paths.root, "big.txt"), "x".repeat(5000));
    const config = ConfigSchema.parse({ review: { maxDiffBytes: 1000 } });
    await expect(
      runReview(paths, config, fakeRunner([]), { source: { kind: "worktree", includeUntracked: true } }),
    ).rejects.toThrow(ReviewInputError);
  });

  it("passes the task goal through to the reviewer", async () => {
    const paths = mandrillPaths(tempRepo());
    writeFileSync(path.join(paths.root, "app.ts"), "export const answer = 42;\n");
    const runner = fakeRunner([]);
    await runReview(paths, ConfigSchema.parse({}), runner, { source: { kind: "worktree", includeUntracked: true }, goal: "Make it 42." });
    expect(runner.calls[0]?.goal).toBe("Make it 42.");
  });

  it("lets --fail-on override the configured threshold", async () => {
    const paths = mandrillPaths(tempRepo());
    writeFileSync(path.join(paths.root, "app.ts"), "export const answer = 42;\n");
    const outcome = await runReview(paths, ConfigSchema.parse({}), fakeRunner([finding("minor")]), {
      source: { kind: "worktree", includeUntracked: true },
      failOn: "minor",
    });
    if (outcome.kind !== "reviewed") throw new Error("expected a review");
    expect(outcome.report.gate.passed).toBe(false);
  });
});

describe("buildReviewPrompt with a task", () => {
  it("includes the task so its constraints are checked, and leaves it out otherwise", () => {
    const withTask = buildReviewPrompt({ diff: "D", diffLabel: "l", files: [], rules: "", goal: "Nothing may use fetchUser." });
    expect(withTask).toContain("<task>");
    expect(withTask).toContain("Nothing may use fetchUser.");
    expect(buildReviewPrompt({ diff: "D", diffLabel: "l", files: [], rules: "" })).not.toContain("<task>");
  });

  it("tells planners and Howler that the user's constraints are not theirs to relax", async () => {
    const { SILVERBACK_SYSTEM_PROMPT } = await import("../src/agents/silverback.js");
    const { HOWLER_SYSTEM_PROMPT } = await import("../src/agents/howler.js");
    expect(SILVERBACK_SYSTEM_PROMPT).toContain("Never relax one, add an exception to it");
    expect(HOWLER_SYSTEM_PROMPT).toContain("an exception granted only by the rest of the text does not count");
  });

  it("asks workers for the smallest change and Howler to flag larger ones as minor scope findings", async () => {
    const { CAPUCHIN_SYSTEM_PROMPT } = await import("../src/agents/capuchin.js");
    const { MACAQUE_SYSTEM_PROMPT } = await import("../src/agents/macaque.js");
    const { HOWLER_SYSTEM_PROMPT } = await import("../src/agents/howler.js");
    expect(CAPUCHIN_SYSTEM_PROMPT).toContain("Make the smallest change that does that.");
    expect(CAPUCHIN_SYSTEM_PROMPT).toContain("Keep tests in proportion");
    expect(MACAQUE_SYSTEM_PROMPT).toContain("Make the smallest change that fixes the failures.");
    expect(HOWLER_SYSTEM_PROMPT).toMatch(/Work out the smallest change that would do the task[\s\S]*report it as minor, category "scope"/);
  });
});

describe("buildReviewPrompt", () => {
  it("wraps rules and diff as data", () => {
    const prompt = buildReviewPrompt({ diff: "DIFF", diffLabel: "staged changes", files: ["a.ts"], rules: "" });
    expect(prompt).toContain("<diff>\nDIFF\n</diff>");
    expect(prompt).toContain("(no project-specific rules)");
  });
});

describe("renderReport", () => {
  it("renders findings and the gate without color", () => {
    const text = renderReport(
      {
        version: 1,
        createdAt: "",
        agent: "howler",
        model: "m",
        diff: { label: "staged changes", files: ["app.ts"], bytes: 10 },
        index: null,
        warnings: [],
        summary: "S",
        findings: [{ ...finding("major", "Off by one"), suggestion: "Use <=" }],
        gate: evaluateGate([finding("major")], "major"),
        costUsd: 0.5,
        turns: 3,
        durationMs: 2000,
      },
      false,
    );
    expect(text).toContain("MAJOR    app.ts:1  Off by one");
    expect(text).toContain("→ Use <=");
    expect(text).toContain("Gate failed: 1 finding(s) at or above major");
  });
});

describe("renderReport map note", () => {
  it("shows how much of the index Howler saw", () => {
    const text = renderReport(
      {
        version: 1,
        createdAt: "",
        agent: "howler",
        model: "m",
        diff: { label: "l", files: [], bytes: 1 },
        index: { included: 3, total: 10 },
        warnings: [],
        summary: "S",
        findings: [],
        gate: evaluateGate([], "major"),
        costUsd: 0,
        turns: 1,
        durationMs: 1,
      },
      false,
    );
    expect(text).toContain("m · map 3/10 files");
    expect(text).toContain("No findings.");
  });
});
