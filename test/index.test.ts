import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ReviewRequest, ReviewRunner } from "../src/agents/howler.js";
import { linkedAbortController } from "../src/agents/abort.js";
import { buildBatchPrompt, type SummarizeRequest, type SummarizeRunner } from "../src/agents/tarsier.js";
import { ConfigSchema, type MandrillConfig } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { scanFiles } from "../src/index/files.js";
import { runIndex } from "../src/index/indexer.js";
import { buildRepoMap } from "../src/index/map.js";
import { packBatches } from "../src/index/plan.js";
import { emptyIndex, indexFile, loadIndex, SUMMARY_VERSION, type CodebaseIndex, type IndexEntry } from "../src/index/store.js";
import { runReview } from "../src/review/review.js";
import { tempRepo } from "./helpers.js";

function fakeTarsier(opts: { drop?: string[]; failBatchWith?: string } = {}): SummarizeRunner & {
  calls: SummarizeRequest[];
} {
  const calls: SummarizeRequest[] = [];
  const runner = async (req: SummarizeRequest) => {
    calls.push(req);
    if (opts.failBatchWith && req.files.some((f) => f.path === opts.failBatchWith)) throw new Error("boom");
    const summaries = new Map(
      req.files
        .filter((f) => !opts.drop?.includes(f.path))
        .map((f) => [f.path, { purpose: `about ${f.path}`, exports: ["x"], dependencies: [], notes: null }]),
    );
    return { summaries, costUsd: 0.001 };
  };
  return Object.assign(runner, { calls });
}

const config = (index: Partial<MandrillConfig["index"]> = {}): MandrillConfig => ConfigSchema.parse({ index });
const summarizedPaths = (r: SummarizeRunner & { calls: SummarizeRequest[] }) =>
  r.calls.flatMap((c) => c.files.map((f) => f.path)).sort();

describe("scanFiles", () => {
  it("skips excluded, secret-looking, binary and oversized files", () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".env"), "TOKEN=secret\n");
    writeFileSync(path.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    writeFileSync(path.join(root, "big.txt"), "x".repeat(2000));
    mkdirSync(path.join(root, ".mandrill"));
    writeFileSync(path.join(root, ".mandrill", "config.json"), "{}");

    const scan = scanFiles(root, { ...config().index, maxFileBytes: 1000 });
    expect(scan.files.map((f) => f.path)).toEqual(["app.ts"]);
    const reasons = Object.fromEntries(scan.skipped.map((s) => [s.path, s.reason]));
    expect(reasons).toEqual({
      ".env": "excluded",
      ".mandrill/config.json": "excluded",
      "big.txt": "too-large",
      "logo.png": "binary",
    });
  });

  it("skips symlinks, even ones whose own path is not excluded", () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".env.production"), "TOKEN=secret\n");
    symlinkSync(".env.production", path.join(root, "settings.txt"));
    const scan = scanFiles(root, config().index);
    expect(scan.files.map((f) => f.path)).toEqual(["app.ts"]);
    expect(scan.skipped).toContainEqual({ path: "settings.txt", reason: "symlink" });
  });

  it("always excludes secret-looking files, even when index.exclude is overridden", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "keys"));
    writeFileSync(path.join(root, "keys", "id_ed25519"), "PRIVATE\n");
    writeFileSync(path.join(root, ".npmrc"), "//registry/:_authToken=x\n");
    const scan = scanFiles(root, { exclude: ["docs/**"], maxFileBytes: 100_000 });
    expect(scan.files.map((f) => f.path)).toEqual(["app.ts"]);
  });

  it("ignores tracked files deleted from the work tree", () => {
    const root = tempRepo();
    unlinkSync(path.join(root, "app.ts"));
    expect(scanFiles(root, config().index).files).toEqual([]);
  });
});

describe("packBatches", () => {
  it("packs by size and never splits a file", () => {
    const f = (p: string, bytes: number) => ({ path: p, bytes, lines: 1, hash: p, text: "" });
    const batches = packBatches([f("c", 50), f("a", 60), f("b", 50), f("d", 200)], 100);
    expect(batches.map((b) => b.map((x) => x.path))).toEqual([["a"], ["b", "c"], ["d"]]);
  });
});

describe("runIndex", () => {
  it("summarizes only new or changed files and prunes deleted ones", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    writeFileSync(path.join(root, "b.ts"), "export const b = 1;\n");

    const first = fakeTarsier();
    const r1 = await runIndex(paths, config(), first);
    expect(r1.summarized.sort()).toEqual(["app.ts", "b.ts"]);
    expect(loadIndex(paths.index)?.entries["b.ts"]?.purpose).toBe("about b.ts");

    const second = fakeTarsier();
    const r2 = await runIndex(paths, config(), second);
    expect(second.calls).toHaveLength(0);
    expect(r2.plan.unchanged).toBe(2);

    writeFileSync(path.join(root, "app.ts"), "export const answer = 42;\n");
    unlinkSync(path.join(root, "b.ts"));
    const third = fakeTarsier();
    const r3 = await runIndex(paths, config(), third);
    expect(summarizedPaths(third)).toEqual(["app.ts"]);
    expect(r3.plan.removed).toEqual(["b.ts"]);
    expect(Object.keys(loadIndex(paths.index)?.entries ?? {})).toEqual(["app.ts"]);
  });

  it("re-summarizes when the model changes or --force is given", async () => {
    const paths = mandrillPaths(tempRepo());
    await runIndex(paths, config(), fakeTarsier());

    const otherModel = fakeTarsier();
    await runIndex(paths, ConfigSchema.parse({ index: { model: "claude-haiku-5-5" } }), otherModel);
    expect(summarizedPaths(otherModel)).toEqual(["app.ts"]);
    expect(loadIndex(paths.index)?.entries["app.ts"]?.model).toBe("claude-haiku-5-5");

    const forced = fakeTarsier();
    await runIndex(paths, ConfigSchema.parse({ index: { model: "claude-haiku-5-5" } }), forced, { force: true });
    expect(summarizedPaths(forced)).toEqual(["app.ts"]);
  });

  it("does not call the model or write anything on a dry run", async () => {
    const paths = mandrillPaths(tempRepo());
    const runner = fakeTarsier();
    const r = await runIndex(paths, config(), runner, { dryRun: true });
    expect(r.plan.toSummarize).toEqual(["app.ts"]);
    expect(runner.calls).toHaveLength(0);
    expect(loadIndex(paths.index)).toBeNull();
  });

  it("keeps successful batches when another fails, and retries failures next run", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    writeFileSync(path.join(root, "z.ts"), "export const z = 1;\n");
    writeFileSync(path.join(root, "y.ts"), "export const y = 1;\n");

    // batchBytes 1 puts every file in its own batch.
    const r1 = await runIndex(paths, config({ batchBytes: 1 }), fakeTarsier({ failBatchWith: "z.ts", drop: ["y.ts"] }));
    expect(r1.summarized).toEqual(["app.ts"]);
    expect(r1.failed.map((f) => f.path).sort()).toEqual(["y.ts", "z.ts"]);
    expect(Object.keys(loadIndex(paths.index)?.entries ?? {})).toEqual(["app.ts"]);

    const retry = fakeTarsier();
    await runIndex(paths, config({ batchBytes: 1 }), retry);
    expect(summarizedPaths(retry)).toEqual(["y.ts", "z.ts"]);
  });

  it("on stop, starts no new batches but lets running ones finish", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    for (const n of ["a", "b", "c", "d"]) writeFileSync(path.join(root, `${n}.ts`), `export const ${n} = 1;\n`);
    const ac = new AbortController();
    const base = fakeTarsier();
    const seen: (AbortSignal | undefined)[] = [];
    const aborting: SummarizeRunner = async (req) => {
      seen.push(req.signal);
      ac.abort(); // stop requested while this batch is running
      expect(req.signal?.aborted ?? false).toBe(false);
      return base(req);
    };
    const r = await runIndex(paths, config({ batchBytes: 1, concurrency: 1 }), aborting, { stopSignal: ac.signal });
    expect(seen).toEqual([undefined]);
    expect(r.aborted).toBe(true);
    expect(r.summarized).toHaveLength(1);
    expect(Object.keys(loadIndex(paths.index)?.entries ?? {})).toHaveLength(1);
  });
});

describe("runIndex cancel", () => {
  it("passes the cancel signal to the runner and marks cancelled batches failed", async () => {
    const paths = mandrillPaths(tempRepo());
    const cancel = new AbortController();
    const runner: SummarizeRunner = async (req) => {
      expect(req.signal).toBe(cancel.signal);
      cancel.abort();
      throw new Error("aborted");
    };
    const r = await runIndex(paths, config(), runner, { cancelSignal: cancel.signal });
    expect(r.aborted).toBe(true);
    expect(r.failed.map((f) => f.path)).toEqual(["app.ts"]);
  });
});

describe("linkedAbortController", () => {
  it("follows the parent signal and detaches on dispose", () => {
    const parent = new AbortController();
    const a = linkedAbortController(parent.signal);
    const b = linkedAbortController(parent.signal);
    b.dispose();
    parent.abort();
    expect(a.controller.signal.aborted).toBe(true);
    expect(b.controller.signal.aborted).toBe(false);
    expect(linkedAbortController(parent.signal).controller.signal.aborted).toBe(true);
  });
});

describe("loadIndex", () => {
  it("reports a corrupt index clearly", () => {
    const paths = mandrillPaths(tempRepo());
    mkdirSync(paths.index, { recursive: true });
    writeFileSync(indexFile(paths.index), "{nope");
    expect(() => loadIndex(paths.index)).toThrow(/not valid JSON/);
  });
});

const entry = (p: string, extra: Partial<IndexEntry> = {}): IndexEntry => ({
  path: p,
  purpose: `purpose of ${p}`,
  exports: [],
  dependencies: [],
  notes: null,
  hash: "h",
  bytes: 1,
  lines: 1,
  model: "m",
  summaryVersion: SUMMARY_VERSION,
  summarizedAt: "",
  ...extra,
});

function indexOf(...entries: IndexEntry[]): CodebaseIndex {
  return { ...emptyIndex(), entries: Object.fromEntries(entries.map((e) => [e.path, e])) };
}

describe("buildRepoMap", () => {
  it("puts changed files first with detail, then their neighbours", () => {
    const idx = indexOf(
      entry("src/a/one.ts"),
      entry("docs/readme.md"),
      entry("src/a/two.ts", { exports: ["run"], dependencies: ["./one.js"], notes: "careful" }),
      entry("src/b/three.ts"),
    );
    const map = buildRepoMap(idx, ["src/a/two.ts"], 10_000);
    const order = map.text.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(" ")[0]);
    expect(order).toEqual(["src/a/two.ts", "src/a/one.ts", "src/b/three.ts", "docs/readme.md"]);
    expect(map.text).toContain("exports: run");
    expect(map.text).toContain("notes: careful");
    expect(map.included).toBe(4);
  });

  it("stops at the size limit and says what it left out", () => {
    const idx = indexOf(entry("a.ts"), entry("b.ts"), entry("c.ts"));
    const map = buildRepoMap(idx, [], 40);
    expect(map.included).toBe(1);
    expect(map.text).toContain("(2 more indexed file(s) omitted");
  });
});

describe("Tarsier prompt", () => {
  it("wraps each file with its path", () => {
    const prompt = buildBatchPrompt([{ path: "a.ts", bytes: 1, lines: 1, hash: "", text: "CODE" }]);
    expect(prompt).toContain('<file path="a.ts">\nCODE\n</file>');
  });
});

describe("review with the index", () => {
  const capture = (): ReviewRunner & { calls: ReviewRequest[] } => {
    const calls: ReviewRequest[] = [];
    const r: ReviewRunner = async (req) => {
      calls.push(req);
      return { output: { summary: "s", findings: [] }, costUsd: 0, turns: 1, durationMs: 1 };
    };
    return Object.assign(r, { calls });
  };

  it("gives Howler the repository map when an index exists, unless disabled", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    await runIndex(paths, config(), fakeTarsier());
    writeFileSync(path.join(root, "app.ts"), "export const answer = 42;\n");
    const source = { kind: "worktree", includeUntracked: false } as const;

    const withMap = capture();
    const outcome = await runReview(paths, config(), withMap, { source });
    expect(withMap.calls[0]?.repoMap).toContain("app.ts (focus) — about app.ts");
    if (outcome.kind !== "reviewed") throw new Error("expected a review");
    expect(outcome.report.index).toEqual({ included: 1, total: 1 });
    expect(JSON.parse(readFileSync(outcome.savedTo, "utf8")).index).toEqual({ included: 1, total: 1 });

    writeFileSync(indexFile(paths.index), "{corrupt");
    const corrupt = capture();
    const degraded = await runReview(paths, config(), corrupt, { source });
    expect(corrupt.calls[0]?.repoMap).toBeUndefined();
    if (degraded.kind !== "reviewed") throw new Error("expected a review");
    expect(degraded.report.index).toBeNull();
    expect(degraded.report.warnings[0]).toMatch(/without the repository map/);

    const without = capture();
    await runReview(paths, config(), without, { source, useIndex: false });
    expect(without.calls[0]?.repoMap).toBeUndefined();
  });
});
