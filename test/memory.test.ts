import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRememberPrompt, type MemoryOutput, type RememberRequest, type RememberRunner } from "../src/agents/chimp.js";
import type { ReviewRunner } from "../src/agents/howler.js";
import { decideToolCall, RECALL_TOOL } from "../src/agents/policy.js";
import { buildPlanPrompt, type PlanRequest, type PlanRunner } from "../src/agents/silverback.js";
import type { WorkerRequest, WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths, type MandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import { runPlan } from "../src/graph/plan.js";
import type { Graph, TaskNode } from "../src/graph/schema.js";
import { saveGraph } from "../src/graph/store.js";
import { memoryAccess, openPlans, renderNote, searchNotes } from "../src/memory/access.js";
import { describe as describeWith } from "../src/memory/describe.js";
import type { DescribeRequest, DescribeRunner } from "../src/agents/describe.js";
import { finishedDo, finishedRun, remember } from "../src/memory/remember.js";
import { currentBlobs, loadDescription, loadNotes, loadProject, redact, saveMemory, type Note } from "../src/memory/store.js";
import { collectDiff } from "../src/review/diff.js";
import { WriteGuard } from "../src/work/contract.js";
import type { CommandRunner } from "../src/work/gates.js";
import { dirtyPaths, runWork } from "../src/work/run.js";
import { run, tempRepo } from "./helpers.js";

const config = ConfigSchema.parse({ work: { gates: ["t"] } });
const note = (id: string, extra: Partial<Note> = {}): Note => ({
  version: 1, id, at: "2026-12-23T10:00:00.000Z", kind: "run", status: "passed", head: "0", title: id, summary: `did ${id}`, decisions: [], failed: [], open: [], files: [], ...extra,
});
const output = (extra: Partial<MemoryOutput> = {}): MemoryOutput => ({ title: "Work", summary: "Did it.", decisions: [], failed: [], open: [], project: "# Project\nIt stands.", ...extra });
function fakeChimp(out: MemoryOutput = output()): RememberRunner & { calls: RememberRequest[] } {
  const calls: RememberRequest[] = [];
  return Object.assign((async (req) => (calls.push(req), { output: out, costUsd: 0.01 })) as RememberRunner, { calls });
}
const review: ReviewRunner = async () => ({ output: { summary: "ok", findings: [] }, costUsd: 0, turns: 1, durationMs: 1 });
const command = (passed: boolean): CommandRunner => async (c) => ({ type: "command", command: c, passed, exitCode: passed ? 0 : 1, timedOut: false, outputTail: passed ? "" : "boom", durationMs: 1 });
function writer(file: string): WorkerRunner & { calls: WorkerRequest[] } {
  const calls: WorkerRequest[] = [];
  const runner: WorkerRunner = async (req) => {
    calls.push(req);
    mkdirSync(path.dirname(path.join(req.cwd, file)), { recursive: true });
    writeFileSync(path.join(req.cwd, file), `${calls.length}\n`);
    return { output: { summary: "wrote it", filesChanged: [], notes: null }, denied: [], costUsd: 0, turns: 1, durationMs: 1 };
  };
  return Object.assign(runner, { calls });
}
const work = (id: string, writes: string[]): TaskNode => ({ id, kind: "work", goal: `do ${id}`, dependsOn: [], writes, reads: [], gates: { commands: null, review: null } });
const graphOf = (nodes: TaskNode[]): Graph => ({ version: 1, id: "g1", goal: "the goal", summary: "s", createdAt: "", model: "m", costUsd: 0, nodes, expansions: [] });
const seeded = (): MandrillPaths => {
  const paths = mandrillPaths(tempRepo());
  const head = run(paths.root, "rev-parse", "HEAD").trim();
  const blob = currentBlobs(paths.root, ["app.ts"]).get("app.ts")!;
  saveMemory(paths, note("app-cache", { head, summary: "Chose an in-memory cache.", files: [{ path: "app.ts", blob }] }), "# Project\nA cache service.");
  return paths;
};

describe("redact", () => {
  it("removes values that look like credentials and leaves ordinary text", () => {
    const secrets = ["sk-abcdefghijklmnop1234", "ghp_abcdefghijklmnopqrstuvwx", "AKIAABCDEFGHIJKLMNOP", "hunter2hunter2", "p4ssw0rdp4ss"];
    const text = redact(`${secrets[0]} ${secrets[1]} ${secrets[2]} {"db_password": "${secrets[3]}"} postgres://me:${secrets[4]}@db/x`);
    for (const s of secrets) expect(text).not.toContain(s);
    expect(redact("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBe("[redacted]");
    const plain = "The token bucket in src/limit.ts resets every minute; see https://example.com/a:b";
    expect(redact(plain)).toBe(plain);
  });
});

describe("searchNotes", () => {
  it("ranks rare words and matching files, and gives the latest when nothing is asked", () => {
    const notes = [note("c", { summary: "added the cache" }), note("b", { summary: "added login limits" }), note("a", { summary: "added docs", files: [{ path: "docs/x.md", blob: null }] })];
    expect(searchNotes(notes, { query: "added login" }).map((n) => n.id)[0]).toBe("b");
    expect(searchNotes(notes, { globs: ["docs/**"] }).map((n) => n.id)).toEqual(["a"]);
    expect(searchNotes(notes, { query: "nothing-like-it" })).toEqual([]);
    expect(searchNotes(notes, {}, 2).map((n) => n.id)).toEqual(["c", "b"]);
  });
});

describe("memoryAccess", () => {
  it("is absent until something is remembered, or when turned off", () => {
    expect(memoryAccess(mandrillPaths(tempRepo()), config)).toBeUndefined();
    expect(memoryAccess(seeded(), ConfigSchema.parse({ memory: { enabled: false } }))).toBeUndefined();
  });

  it("briefs with the page, open plans, newer commits and related notes, and flags notes whose files changed", () => {
    const paths = seeded();
    saveGraph(paths, graphOf([work("a", ["a.ts"])]));
    expect(memoryAccess(paths, config)!.brief("cache")).not.toContain("Check the code");
    writeFileSync(path.join(paths.root, "app.ts"), "changed\n");
    run(paths.root, "commit", "-qam", "by hand");
    const brief = memoryAccess(paths, config)!.brief("cache");
    for (const part of ["A cache service.", "- g1: planned, not run. the goal", "by hand", "Chose an in-memory cache.", "Check the code before relying on this note"]) expect(brief).toContain(part);
    expect(memoryAccess(paths, ConfigSchema.parse({ memory: { maxChars: 20 } }))!.brief("cache")).toBe("# Project\nA cache se\n… (cut)");
  });

  it("skips a note that cannot be read", () => {
    const paths = seeded();
    writeFileSync(path.join(paths.memory, "notes", "bad.json"), "<<<<<<< HEAD");
    expect(loadNotes(paths).map((n) => n.id)).toEqual(["app-cache"]);
  });
});

describe("remember", () => {
  it("records a failed do: what failed goes to Chimp, the note and the page to disk", async () => {
    const paths = mandrillPaths(tempRepo());
    const { record } = await runWork(paths, ConfigSchema.parse({ work: { gates: ["t"], maxRepairs: 0 } }), { worker: writer("new.ts"), reviewer: review, command: command(false) }, { goal: "add it" });
    const chimp = fakeChimp(output({ failed: ["used key sk-abcdefghijklmnop1234"] }));
    await remember(paths, config, chimp, () => finishedDo(paths, record));
    expect(chimp.calls[0]?.work).toContain("boom");
    expect(chimp.calls[0]?.work).not.toMatch(/uncommitted|merged/); // git state would be stale at once
    expect(chimp.calls[0]?.commits).toHaveLength(1); // the first note gets the latest commits
    expect(loadProject(paths)).toBe("# Project\nIt stands.");
    const saved = loadNotes(paths)[0]!;
    expect(saved).toMatchObject({ id: record.id, kind: "do", status: "failed", failed: ["used key [redacted]"], files: [{ path: "new.ts" }] });
    expect(renderNote(paths.root, saved)).not.toContain("Check the code"); // the file is as the work left it
  });

  it("keeps one note per plan, updated when it runs again, and knows the files on its branch", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([work("a", ["src/**"])]);
    saveGraph(paths, g);
    const { graph, state } = await runGraph(paths, config, g, { worker: writer("src/a.ts"), reviewer: review, command: command(true) });
    const chimp = fakeChimp();
    await remember(paths, config, chimp, () => finishedRun(paths, graph, state));
    await remember(paths, config, chimp, () => finishedRun(paths, graph, state));
    expect(chimp.calls[0]?.work).toContain("wrote it");
    expect(chimp.calls[0]?.work).not.toMatch(/uncommitted|merged/);
    expect(chimp.calls[1]?.previousNote).toContain("Did it.");
    // Agents say they could not run the tests; without this Chimp recorded that nobody had.
    expect(chimp.calls[0]?.work).toMatch(/"passedGates": \[\s*"writes contract",\s*"t",\s*"Howler review"/);
    expect(chimp.calls[0]?.work).not.toContain("not kept");
    const notes = loadNotes(paths);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.files).toEqual([{ path: "src/a.ts", blob: run(paths.root, "rev-parse", "mandrill/g1:src/a.ts").trim() }]);
    expect(renderNote(paths.root, notes[0]!)).toContain("or not merged): src/a.ts");
    expect(openPlans(paths)).toEqual(["g1: finished, not merged (mandrill/g1). the goal"]);
    run(paths.root, "merge", "-q", "mandrill/g1");
    expect(renderNote(paths.root, notes[0]!)).not.toContain("Check the code");
  });

  it("tells Chimp that a failed node's files are not in the project", async () => {
    const paths = mandrillPaths(tempRepo());
    const g = graphOf([work("a", ["src/**"])]);
    const { graph, state } = await runGraph(paths, ConfigSchema.parse({ work: { gates: ["t"], maxRepairs: 0 } }), g, { worker: writer("src/a.ts"), reviewer: review, command: command(false) });
    const work1 = finishedRun(paths, graph, state);
    expect(work1.files).toEqual([]);
    expect(JSON.stringify(work1.digest)).toContain("not kept: files this node wrote are not in the project");
  });

  it("only warns when Chimp fails, keeping what was there, and does nothing when interrupted or off", async () => {
    const paths = seeded();
    const work = () => ({ id: "x", kind: "do" as const, status: "passed", digest: {}, files: [] });
    const events: string[] = [];
    expect(await remember(paths, config, () => Promise.reject(new Error("no credit")), work, { onEvent: (e) => events.push(e) })).toBeNull();
    expect(events.at(-1)).toBe("warning: the project memory was not updated: no credit");
    expect(loadProject(paths)).toContain("A cache service.");
    const chimp = fakeChimp();
    await remember(paths, config, chimp, work, { signal: AbortSignal.abort() });
    await remember(paths, ConfigSchema.parse({ memory: { enabled: false } }), chimp, work);
    expect(chimp.calls).toEqual([]);
  });
});

describe("memory as state", () => {
  it("does not make the checkout dirty or enter a review, even once committed", () => {
    const paths = seeded();
    expect(dirtyPaths(paths.root)).toEqual([]);
    run(paths.root, "add", "-A");
    run(paths.root, "commit", "-qm", "memory");
    writeFileSync(path.join(paths.memory, "PROJECT.md"), "changed\n");
    writeFileSync(path.join(paths.root, "app.ts"), "changed\n");
    expect(dirtyPaths(paths.root)).toEqual(["app.ts"]);
    expect(collectDiff(paths.root, { kind: "worktree", includeUntracked: true }).files).toEqual(["app.ts"]);
    run(paths.root, "add", "-A");
    expect(collectDiff(paths.root, { kind: "staged" }).files).toEqual(["app.ts"]);
  });
});

describe("agents and the memory", () => {
  it("gives the planner the brief and the tool", async () => {
    const paths = seeded();
    let seen: PlanRequest | undefined;
    const planner: PlanRunner = async (req) => {
      seen = req;
      return { output: { name: "p", summary: "", scope: [], mustNot: [], decisions: [], risks: [], successCriteria: [], nodes: [{ ...work("a", ["a.ts"]), acceptance: [] }] }, costUsd: 0, turns: 1 };
    };
    await runPlan(paths, config, planner, { goal: "extend the cache" });
    expect(buildPlanPrompt(seen!)).toMatch(/<project_memory>\n# Project\nA cache service\.[\s\S]*Chose an in-memory cache/);
    expect(seen!.recall!("cache")).toContain("Chose an in-memory cache.");
    expect(seen!.recall!("zzz")).toMatch(/^No note matches/);
  });

  it("gives a worker the notes on its files only", async () => {
    const paths = seeded();
    const agents = (worker: WorkerRunner) => ({ worker, reviewer: review, command: command(true) });
    const onApp = writer("app.ts");
    await runWork(paths, config, agents(onApp), { goal: "x", writes: ["app.ts"] });
    expect(onApp.calls[0]?.prompt).toContain("Chose an in-memory cache.");
    const elsewhere = writer("other.ts");
    await runWork(paths, config, agents(elsewhere), { goal: "x", writes: ["other.ts"], allowDirty: true });
    expect(elsewhere.calls[0]?.prompt).not.toContain("<project_memory>");
    expect(elsewhere.calls[0]?.recall).toBeTypeOf("function");
  });

  it("allows recall only to agents given it, and never lets a worker write the memory", () => {
    const guard = new WriteGuard(tempRepo(), ["**"]);
    expect(decideToolCall(guard, RECALL_TOOL, { query: "x" }, { allowWrites: false, recallTool: true }).allow).toBe(true);
    expect(decideToolCall(guard, RECALL_TOOL, { query: "x" }, { allowWrites: true }).allow).toBe(false);
    expect(guard.check(".mandrill/memory/PROJECT.md").ok).toBe(false);
  });

  it("asks Chimp for a first page when there is none", () => {
    const req: RememberRequest = { work: "w", project: "", commits: [], model: "m", effort: "low" };
    expect(buildRememberPrompt(req)).toContain("There is no PROJECT.md yet");
    expect(buildRememberPrompt({ ...req, project: "# P" })).toContain("<project_md>\n# P\n</project_md>");
  });
});

describe("mandrill describe", () => {
  const fake = (description: string): DescribeRunner & { calls: DescribeRequest[] } => {
    const calls: DescribeRequest[] = [];
    return Object.assign((async (req) => (calls.push(req), { description, costUsd: 0.02 })) as DescribeRunner, { calls });
  };
  const now = () => new Date("2026-12-25T10:00:00Z");

  it("writes the description with its date, without secrets, and planners get it first", async () => {
    const paths = seeded();
    const chimp = fake("# Shop\nSells tea. token=abcdefgh12345678");
    const events: string[] = [];
    await describeWith(paths, config, chimp, { about: "for small shops", now, onEvent: (e) => events.push(e) });
    expect(chimp.calls[0]).toMatchObject({ cwd: paths.root, about: "for small shops", previous: undefined, project: "# Project\nA cache service." });
    expect(loadDescription(paths)).toBe("# Shop\nSells tea. token=[redacted]");
    expect(events.at(-1)).toContain(".mandrill/memory/DESCRIPTION.md ($0.0200)");
    const brief = memoryAccess(paths, config)!.brief("tea");
    expect(brief).toMatch(/^# Shop\nSells tea\..*\n\(Described on 2026-12-25; the code wins/);
    expect(brief).toContain("A cache service.");
  });

  it("is enough of a memory by itself, and never crowds out the project page", async () => {
    const paths = mandrillPaths(tempRepo());
    expect(memoryAccess(paths, config)).toBeUndefined();
    await describeWith(paths, config, fake(`# Big\n${"x".repeat(50_000)}`), { now });
    saveMemory(paths, note("n"), "# Project\nWhere it stands.");
    expect(memoryAccess(paths, config)!.brief("")).toContain("Where it stands.");
  });

  it("hands over the last description, with what people changed in it, and keeps it when Chimp fails", async () => {
    const paths = mandrillPaths(tempRepo());
    await describeWith(paths, config, fake("# One"), { now });
    const file = `${paths.memory}/DESCRIPTION.md`;
    writeFileSync(file, readFileSync(file, "utf8").replace("# One", "# One\nNever touch legacy/."));
    const again = fake("# Two");
    await describeWith(paths, config, again, { now });
    expect(again.calls[0]!.previous).toBe("# One\nNever touch legacy/.");
    expect(readFileSync(file, "utf8")).toBe("# Two\n\n<!-- mandrill describe, 2026-12-25 -->\n");
    await expect(describeWith(paths, config, async () => { throw new Error("no model"); })).rejects.toThrow("no model");
    expect(loadDescription(paths)).toBe("# Two");
  });

  it("refuses when the memory is off, before asking a model", async () => {
    const chimp = fake("# X");
    await expect(describeWith(mandrillPaths(tempRepo()), ConfigSchema.parse({ memory: { enabled: false } }), chimp)).rejects.toThrow("memory is off");
    expect(chimp.calls).toHaveLength(0);
  });
});
