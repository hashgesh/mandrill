import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changedFiles, collectDiff, DiffError, withholdSecrets } from "../src/review/diff.js";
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

describe("secrets in a change", () => {
  const all = { kind: "worktree", includeUntracked: true } as const;

  it("never hands over what a secret-looking file holds, tracked or new, renamed, or with other prefixes set", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, ".env"), "KEY=hunter1\nA=1\nB=2\nC=3\nD=4\n");
    writeFileSync(path.join(dir, "server.pem"), "hunter1\n");
    run(dir, "add", "-f", ".");
    run(dir, "commit", "-q", "-m", "keys");
    writeFileSync(path.join(dir, ".env"), "KEY=hunter2\nA=1\nB=2\nC=3\nD=4\n");
    writeFileSync(path.join(dir, ".env.local"), "KEY=hunter3\n");
    writeFileSync(path.join(dir, "app.ts"), "export const answer = 42;\n");
    for (const [key, value] of [["diff.noprefix", "false"], ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"]] as const) {
      run(dir, "config", key, value);
      const d = collectDiff(dir, all);
      expect(d.text).not.toContain("hunter");
      expect(d.text).toContain("answer = 42");
      expect(d.withheld.sort()).toEqual([".env", ".env.local"]);
      expect(d.files.sort()).toEqual([".env", ".env.local", "app.ts"]); // that they changed is no secret
    }
    run(dir, "mv", ".env", "notes.txt");
    run(dir, "add", "-f", ".");
    expect(collectDiff(dir, { kind: "staged" }).text).not.toContain("hunter");
    run(dir, "commit", "-q", "-m", "more");
    expect(collectDiff(dir, { kind: "base", ref: "HEAD~1" }).text).not.toContain("hunter");
  });

  it("has nothing to review when only secrets changed", () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, ".env"), "KEY=hunter2\n");
    expect(collectDiff(dir, all)).toMatchObject({ text: "", files: [], withheld: [".env"] });
  });

  it("finds them in a patch from elsewhere too, and leaves every other patch as it is", () => {
    const part = (f: string, line: string) => `--- ${f}\t2026-01-01\n+++ ${f}\t2026-01-02\n@@ -1 +1 @@\n-x\n+${line}\n`;
    const { text, withheld } = withholdSecrets(part("src/a.ts", "ok") + part("conf/.env", "hunter2") + part("b.ts", "fine"));
    expect(text).not.toContain("hunter2");
    expect(text).toContain("+ok");
    expect(text).toContain("+fine");
    expect(withheld).toHaveLength(1);
    const plain = part("a/.gitignore", ".env") + part("my file.ts", "--- .env");
    expect(withholdSecrets(plain)).toEqual({ text: plain, withheld: [] });
    expect(withholdSecrets('diff --git "a/caf\\303\\251/.env" "b/caf\\303\\251/.env"\n@@ -0,0 +1 @@\n+hunter2\n')).toEqual({ text: "", withheld: ["café/.env"] });
  });
});
