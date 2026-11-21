import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mandrillPaths } from "../src/core/paths.js";
import { mergePlan } from "../src/graph/merge.js";
import { saveGraph, saveState } from "../src/graph/store.js";
import type { GraphState } from "../src/graph/schema.js";
import { run, tempRepo } from "./helpers.js";

const ID = "2026-11-19T10-00-00-000Z-abcdef";
const BRANCH = `mandrill/${ID}`;

/** A repository with a finished plan: its branch holds one change to app.ts. */
function setup(over: Partial<GraphState> = {}, nodeStatus: "passed" | "failed" = "passed") {
  const root = tempRepo();
  const paths = mandrillPaths(root);
  const base = run(root, "rev-parse", "HEAD").trim();
  saveGraph(paths, {
    version: 1,
    id: ID,
    goal: "make the answer right\nmore words",
    summary: "",
    createdAt: "2026-11-19T10:00:00.000Z",
    model: "m",
    costUsd: 0,
    nodes: [{ id: "fix", kind: "work", goal: "fix", dependsOn: [], writes: ["app.ts"], reads: [], gates: { commands: null, review: null } }],
    expansions: [],
  });
  saveState(paths, {
    version: 1,
    graphId: ID,
    branch: BRANCH,
    baseCommit: base,
    updatedAt: "2026-11-19T10:00:00.000Z",
    nodes: { fix: { status: nodeStatus, reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: null, finishedAt: null } },
    finalReview: { passed: true, reportPath: null, findings: 0, costUsd: 0, error: null },
    ...over,
  });
  run(root, "checkout", "-q", "-b", BRANCH);
  writeFileSync(path.join(root, "app.ts"), "export const answer = 42;\n");
  run(root, "commit", "-q", "-am", "fix");
  run(root, "checkout", "-q", "main");
  return { root, paths };
}

describe("mergePlan", () => {
  it("merges a finished plan into the branch checked out and deletes the plan branch", () => {
    const { root, paths } = setup();
    const r = mergePlan(paths, ID);
    expect(r).toMatchObject({ branch: BRANCH, into: "main" });
    expect(readFileSync(path.join(root, "app.ts"), "utf8")).toContain("42");
    expect(run(root, "log", "-1", "--format=%s%n%b")).toContain(`mandrill: merge plan ${ID}\nmake the answer right`);
    expect(run(root, "branch", "--list", BRANCH).trim()).toBe("");
    expect(() => mergePlan(paths, ID)).toThrow(/merged already/);
  });

  it("refuses an unfinished plan or one whose final review failed", () => {
    expect(() => mergePlan(setup({}, "failed").paths, ID)).toThrow(/not finished/);
    expect(() => mergePlan(setup({ finalReview: { passed: false, reportPath: null, findings: 2, costUsd: 0, error: null } }).paths, ID)).toThrow(/final review/);
  });

  it("refuses with uncommitted changes, and leaves everything as it was on a conflict", () => {
    const dirty = setup();
    writeFileSync(path.join(dirty.root, "app.ts"), "export const answer = 0;\n");
    expect(() => mergePlan(dirty.paths, ID)).toThrow(/uncommitted/);

    const { root, paths } = setup();
    writeFileSync(path.join(root, "app.ts"), "export const answer = 7;\n");
    run(root, "commit", "-q", "-am", "meanwhile");
    expect(() => mergePlan(paths, ID)).toThrow(/conflicts in app.ts/);
    expect(run(root, "status", "--porcelain", "--untracked-files=no").trim()).toBe("");
    expect(readFileSync(path.join(root, "app.ts"), "utf8")).toContain("7");
    expect(run(root, "branch", "--list", BRANCH).trim()).not.toBe("");
  });
});
