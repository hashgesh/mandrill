import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changedFiles, collectDiff, DiffError } from "../src/review/diff.js";
import { run, tempRepo } from "./helpers.js";

describe("collectDiff", () => {
  it("is empty on a clean tree", () => {
    const dir = tempRepo();
    expect(collectDiff(dir, { kind: "worktree", includeUntracked: true }).text).toBe("");
  });

  it("includes modified and untracked files in the worktree diff", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "app.ts"), "export const answer = 42;\n");
    writeFileSync(path.join(dir, "new.ts"), "export const fresh = true;\n");

    const withUntracked = collectDiff(dir, { kind: "worktree", includeUntracked: true });
    expect(withUntracked.files.sort()).toEqual(["app.ts", "new.ts"]);
    expect(withUntracked.text).toContain("+export const answer = 42;");
    expect(withUntracked.text).toContain("+export const fresh = true;");

    const tracked = collectDiff(dir, { kind: "worktree", includeUntracked: false });
    expect(tracked.files).toEqual(["app.ts"]);
  });

  it("reviews only the index with staged", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "app.ts"), "export const answer = 42;\n");
    writeFileSync(path.join(dir, "other.ts"), "x\n");
    run(dir, "add", "app.ts");
    expect(collectDiff(dir, { kind: "staged" }).files).toEqual(["app.ts"]);
  });

  it("diffs commits since a base ref", () => {
    const dir = tempRepo();
    run(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(dir, "feature.ts"), "export {};\n");
    run(dir, "add", ".");
    run(dir, "commit", "-q", "-m", "feature");
    const diff = collectDiff(dir, { kind: "base", ref: "main" });
    expect(diff.files).toEqual(["feature.ts"]);
    expect(diff.label).toBe("main...HEAD");
  });

  it("reads a patch file", () => {
    const dir = tempRepo();
    const patch = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
    writeFileSync(path.join(dir, "change.patch"), patch);
    const diff = collectDiff(dir, { kind: "patch", file: path.join(dir, "change.patch") });
    expect(diff.files).toEqual(["x.ts"]);
    expect(diff.text).toBe(patch);
  });

  it("reports an unknown base ref as a DiffError", () => {
    const dir = tempRepo();
    expect(() => collectDiff(dir, { kind: "base", ref: "no-such-ref" })).toThrow(DiffError);
  });
});

describe("changedFiles", () => {
  it("decodes quoted paths", () => {
    expect(changedFiles('diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"\n')).toEqual(['café "x".txt']);
  });

  it("reports non-ASCII paths from a real diff", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "café.ts"), "x\n");
    expect(collectDiff(dir, { kind: "worktree", includeUntracked: true }).files).toEqual(["café.ts"]);
  });

  it("limits a worktree diff to the given paths", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "app.ts"), "changed\n");
    writeFileSync(path.join(dir, "other.ts"), "x\n");
    expect(collectDiff(dir, { kind: "worktree", includeUntracked: true, paths: ["other.ts"] }).files).toEqual(["other.ts"]);
    expect(collectDiff(dir, { kind: "worktree", includeUntracked: true, paths: ["app.ts"] }).files).toEqual(["app.ts"]);
    expect(collectDiff(dir, { kind: "worktree", includeUntracked: true, paths: [] }).text).toBe("");
  });

  it("uses the post-change path for renames", () => {
    expect(changedFiles("diff --git a/old.ts b/new.ts\nsimilarity index 100%\n")).toEqual(["new.ts"]);
  });
});
