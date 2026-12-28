import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { WorkerRequest } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { CHECKOUT, holderOf, inTurn, takeLock } from "../src/core/lock.js";
import { mandrillPaths } from "../src/core/paths.js";
import { changesApart, runApart } from "../src/graph/apart.js";
import { addWorktree, unlinkAll, worktreesRoot } from "../src/graph/git.js";
import { mergePlan } from "../src/graph/merge.js";
import { runCommandGate } from "../src/work/gates.js";
import { renderRun } from "../src/work/render.js";
import { run, tempRepo } from "./helpers.js";

const lockFile = (root: string) => path.join(root, ".mandrill/cache/locks/checkout.json");
const take = (root: string, name = CHECKOUT) => takeLock(mandrillPaths(root), name, "mandrill do");

describe("locks", () => {
  it("lets one have it, and the next once it is given back", () => {
    const root = tempRepo();
    const first = take(root);
    expect(take(root)).toMatchObject({ holder: { what: "mandrill do", pid: process.pid } });
    expect("release" in take(root, "other")).toBe(true);
    if ("release" in first) first.release();
    expect(holderOf(mandrillPaths(root), CHECKOUT)).toBeNull();
    const next = take(root);
    expect("release" in next).toBe(true);
    if ("release" in first) first.release(); // a second time gives nothing of the next one's back
    expect(holderOf(mandrillPaths(root), CHECKOUT)).not.toBeNull();
  });

  it("does not count one whose process died, or that went silent where its process cannot be looked up", () => {
    const root = tempRepo();
    take(root);
    const mine = JSON.parse(readFileSync(lockFile(root), "utf8")) as object;
    const gone = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
    writeFileSync(lockFile(root), JSON.stringify({ ...mine, id: "x", pid: gone }));
    expect(holderOf(mandrillPaths(root), CHECKOUT)).toBeNull();
    writeFileSync(lockFile(root), JSON.stringify({ ...mine, id: "x", pid: gone, place: "elsewhere" }));
    expect("holder" in take(root)).toBe(true);
    utimesSync(lockFile(root), new Date(0), new Date(0));
    expect("release" in take(root)).toBe(true);
  });

  it("goes to one of many processes that find a dead one's at once", async () => {
    const root = tempRepo();
    mkdirSync(path.dirname(lockFile(root)), { recursive: true });
    writeFileSync(lockFile(root), "{}");
    utimesSync(lockFile(root), new Date(0), new Date(0));
    const script = `import { takeLock } from ${JSON.stringify(pathToFileURL("src/core/lock.ts").href)};
      const got = takeLock({ cache: ${JSON.stringify(path.join(root, ".mandrill/cache"))} }, "checkout", "x");
      console.log("release" in got ? "got" : "no"); process.stdin.resume(); process.stdin.on("end", () => process.exit());`;
    const kids = Array.from({ length: 5 }, () => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "inherit"] }));
    const said = await Promise.all(kids.map((k) => new Promise<string>((r) => k.stdout.once("data", (d: Buffer) => r(String(d).trim())))));
    const closed = kids.map((k) => new Promise((r) => k.once("close", r)));
    for (const k of kids) k.stdin.end();
    await Promise.all(closed);
    expect(said.filter((s) => s === "got")).toHaveLength(1);
    expect(existsSync(lockFile(root))).toBe(false); // given back at exit
  }, 30_000);

  it("orders work that waits for it", async () => {
    const paths = mandrillPaths(tempRepo());
    const seen: string[] = [];
    const job = (n: string) => inTurn(paths, "memory", n, async () => {
      seen.push(`${n} in`);
      await new Promise((r) => setTimeout(r, 20));
      seen.push(`${n} out`);
    });
    await Promise.all([job("a"), job("b")]);
    expect(seen).toEqual(["a in", "a out", "b in", "b out"]);
    const held = takeLock(paths, "memory", "x");
    await inTurn(paths, "memory", "c", async () => void seen.push("c"), { waitMs: 1 }); // never given up for a lock
    expect(seen.at(-1)).toBe("c");
    if ("release" in held) held.release();
  });
});

// Each runs dozens of git commands, which take seconds on a slow Windows machine.
describe("a change made beside other work", { timeout: 30_000 }, () => {
  const config = ConfigSchema.parse({ work: { review: false, maxRepairs: 0 } });
  const does = (act: (cwd: string) => void) => ({
    worker: vi.fn(async (req: WorkerRequest) => {
      act(req.cwd);
      return { output: { summary: "Done.", filesChanged: [], notes: null }, denied: [], costUsd: 0, turns: 1, durationMs: 1 };
    }),
    reviewer: vi.fn(),
    command: runCommandGate,
  });
  const put = (file: string, text: string) => (cwd: string) => writeFileSync(path.join(cwd, file), text);
  const trees = (root: string) => run(root, "worktree", "list").trim().split("\n").length;

  it("leaves the checkout alone, goes on where it was, and merges once it passes", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    put("app.ts", "someone is at this\n")(root);
    const first = await runApart(paths, config, does(put("new.ts", "1\n")), { goal: "add new.ts", commands: ["exit 3"] });
    const { id, branch } = first.record.apart!;
    expect([first.record.status, first.record.files, trees(root)]).toEqual(["failed", ["new.ts"], 1]);
    expect(first.finished().files).toEqual([{ path: "new.ts", blob: run(root, "rev-parse", `${branch}:new.ts`).trim() }]);
    expect([existsSync(path.join(root, "new.ts")), readFileSync(path.join(root, "app.ts"), "utf8")]).toEqual([false, "someone is at this\n"]);
    expect(renderRun(first.record, "r")).toContain(`mandrill do --on ${id}`);
    expect(() => mergePlan(paths, id)).toThrow(/did not pass/);

    let saw = "";
    const second = await runApart(paths, config, does((cwd) => ((saw = readFileSync(path.join(cwd, "new.ts"), "utf8")), put("new.ts", "2\n")(cwd))), { goal: "make it 2", commands: [] }, id);
    expect([saw, second.record.status, second.record.apart]).toEqual(["1\n", "passed", { id, branch }]);
    expect(renderRun(second.record, "r")).toContain(`mandrill merge ${id}`);
    expect(changesApart(paths).map((c) => [c.id, c.record.node.goal])).toEqual([[id, "make it 2"]]);

    expect(() => mergePlan(paths, id)).toThrow(/uncommitted/);
    run(root, "checkout", "-q", "app.ts");
    writeFileSync(path.join(root, ".git/info/exclude"), ".mandrill\n");
    expect(mergePlan(paths, id)).toMatchObject({ branch, into: "main" });
    expect(readFileSync(path.join(root, "new.ts"), "utf8")).toBe("2\n");
    expect(changesApart(paths)).toEqual([]);
    await expect(runApart(paths, config, does(() => {}), { goal: "more" }, id)).rejects.toThrow(/no change/);
  });

  it("keeps what an agent did before it broke off, and no branch when it did nothing", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const breaks = (act: (cwd: string) => void) => does((cwd) => { act(cwd); throw new Error("no credit"); });
    await expect(runApart(paths, config, breaks(() => {}), { goal: "g" })).rejects.toThrow("no credit");
    expect([run(root, "branch", "--list", "mandrill/*"), trees(root)]).toEqual(["", 1]);
    await expect(runApart(paths, config, breaks(put("half.ts", "x")), { goal: "g" })).rejects.toThrow("no credit");
    expect(run(root, "show", `mandrill/${changesApart(paths)[0]!.id}:half.ts`)).toBe("x");
  });

  it("has the checkout's packages, which stay when the worktree goes", async () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "node_modules/x"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/x/i.js"), "");
    const { record } = await runApart(mandrillPaths(root), config, does(put("n.ts", "")), { goal: "g", commands: ["node -e \"fs.statSync('node_modules/x/i.js')\""] });
    expect([record.status, record.files]).toEqual(["passed", ["n.ts"]]);
    expect(existsSync(path.join(root, "node_modules/x/i.js"))).toBe(true);
  });

  it("clears up after one that was killed, not one at work", async () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const { record } = await runApart(paths, config, does(put("n.ts", "")), { goal: "g" });
    const { id, branch } = record.apart!;
    const dir = path.join(worktreesRoot(root), "_do", id);
    addWorktree(root, dir, { branch });
    const held = takeLock(paths, id, "mandrill do");
    await runApart(paths, config, does(() => {}), { goal: "h" });
    expect(existsSync(dir)).toBe(true);
    await expect(runApart(paths, config, does(() => {}), { goal: "h" }, id)).rejects.toThrow(/Another Mandrill/);
    if ("release" in held) held.release();
    await runApart(paths, config, does(() => {}), { goal: "h" });
    expect([existsSync(dir), changesApart(paths).map((c) => c.id)]).toEqual([false, [id]]); // its commits stay
  });

  it("takes links out without touching what they lead to", () => {
    const at = mkdtempSync(path.join(tmpdir(), "mandrill-links-"));
    mkdirSync(path.join(at, "real"));
    writeFileSync(path.join(at, "real/f"), "");
    mkdirSync(path.join(at, "tree/deep"), { recursive: true });
    symlinkSync(path.join(at, "real"), path.join(at, "tree/deep/link"), process.platform === "win32" ? "junction" : "dir");
    unlinkAll(path.join(at, "tree"));
    expect([readdirSync(path.join(at, "tree/deep")), readdirSync(path.join(at, "real"))]).toEqual([[], ["f"]]);
  });
});
