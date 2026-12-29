import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mandrillPaths, repoMarker } from "../src/core/paths.js";
import { branchNow, hasBranch } from "../src/graph/git.js";
import type { Graph, GraphState } from "../src/graph/schema.js";
import { saveGraph, saveState } from "../src/graph/store.js";
import { readLedger, spentIn } from "../src/obs/ledger.js";
import { loadPlans, loadSnapshot } from "../src/tui/data.js";
import { appendEntry, listSessions } from "../src/tui/session.js";
import { tempRepo } from "./helpers.js";

const temp = () => mkdtempSync(path.join(tmpdir(), "mandrill-reread-"));

describe("what the screens look at again and again", () => {
  it("is the same object until a plan's files change, and new once they do", () => {
    const paths = mandrillPaths(temp());
    const graph = (id: string, createdAt: string): Graph => ({ version: 1, id, goal: `Goal ${id}`, summary: "", createdAt, model: "m", costUsd: 0, expansions: [], nodes: [{ id: "a", kind: "work", goal: "a", dependsOn: [], writes: ["a"], reads: [], gates: { commands: null, review: null } }] });
    const state = (status: "running" | "passed"): GraphState => ({ version: 1, graphId: "old", branch: "mandrill/old", baseCommit: "c", updatedAt: "", nodes: { a: { status, reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: null, finishedAt: null } } });
    expect(loadPlans(paths)).toEqual([]);
    saveGraph(paths, graph("old", "2026-01-01T00:00:00.000Z"));
    saveGraph(paths, graph("new", "2026-01-02T00:00:00.000Z"));
    const plans = loadPlans(paths);
    expect(plans.map((p) => [p.id, p.done])).toEqual([["new", null], ["old", null]]);
    expect(loadPlans(paths)).toBe(plans);
    const snap = loadSnapshot(paths, "old");
    expect(loadSnapshot(paths, "old")).toBe(snap);

    saveState(paths, state("running"));
    expect(loadPlans(paths)[1]).toMatchObject({ running: true, passed: 0 });
    expect(loadSnapshot(paths, "old").state?.nodes.a?.status).toBe("running");
    saveState(paths, state("passed")); // as long as "running" is
    expect(loadPlans(paths)[1]).toMatchObject({ running: false, passed: 1, done: true });
    expect(loadSnapshot(paths, "old").state?.nodes.a?.status).toBe("passed");
    expect(loadSnapshot(paths, "new").graph.id).toBe("new");
    rmSync(path.join(paths.graphs, "new"), { recursive: true });
    expect(loadPlans(paths).map((p) => p.id)).toEqual(["old"]);
  });

  it("counts what was added to a conversation since", () => {
    const dir = temp();
    appendEntry(dir, "a", { kind: "user", text: "Hello" });
    expect(listSessions(dir)[0]).toMatchObject({ title: "Hello", entries: 1 });
    appendEntry(dir, "a", { kind: "ok", text: "done" });
    expect(listSessions(dir)[0]).toMatchObject({ title: "Hello", entries: 2 });
  });

  it("sees a repository come and go", () => {
    const dir = temp();
    mkdirSync(path.join(dir, "in"));
    expect(repoMarker(path.join(dir, "in"))).toBeNull();
    mkdirSync(path.join(dir, ".git")); // git init has only begun
    expect(repoMarker(dir)).toBeNull();
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(repoMarker(path.join(dir, "in"))).toBe(dir);
    renameSync(path.join(dir, ".git"), path.join(dir, "gone"));
    expect(existsSync(path.join(dir, ".git"))).toBe(false);
    expect(repoMarker(dir)).toBeNull();
  });

  it("asks git for branches without waiting, and takes no answer for none", async () => {
    const root = tempRepo();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("checkout", "-q", "-B", "work");
    expect([await branchNow(root), await hasBranch(root, "work"), await hasBranch(root, "other")]).toEqual(["work", true, false]);
    git("checkout", "-q", "--detach");
    expect([await branchNow(root), await branchNow(path.join(root, "nowhere"))]).toEqual([null, null]);
  });

  it("adds up one conversation's agents as the whole ledger does", () => {
    const dir = temp();
    const line = (session: string, costUsd: number, type = "agent") => JSON.stringify({ v: 1, type, ts: "2026-01-01", ctx: { session }, costUsd });
    writeFileSync(path.join(dir, "2026-01.jsonl"), [line("s1", 1), line("s2", 5), "cut sh s1", line("s1", 9, "gate"), line("s1x", 7)].join("\n"));
    writeFileSync(path.join(dir, "2026-02.jsonl"), line("s1", 2));
    expect(spentIn(dir, "s1")).toBe(3);
    expect(readLedger(dir).entries.reduce((sum, e) => sum + (e.type === "agent" && e.ctx.session === "s1" ? e.costUsd : 0), 0)).toBe(3);
    expect(spentIn(path.join(dir, "none"), "s1")).toBe(0);
  });
});
