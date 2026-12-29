import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fileTools } from "../src/agents/files.js";
import { decideToolCall } from "../src/agents/policy.js";
import type { WorkerRequest } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { beforeDir, lockedRepo, userConfigDir, workPaths } from "../src/core/paths.js";
import { FolderGuard, WriteGuard } from "../src/work/contract.js";
import { runInFolder } from "../src/work/direct.js";
import { runCommandGate } from "../src/work/gates.js";
import { permissions, type Asker } from "../src/work/shell.js";
import { tempRepo } from "./helpers.js";

const plain = () => realpathSync(mkdtempSync(path.join(tmpdir(), "mandrill-plain-")));
const write = (file: string, text: string) => (mkdirSync(path.dirname(file), { recursive: true }), writeFileSync(file, text));
const temp = (name: string) => mkdtempSync(path.join(tmpdir(), `mandrill-${name}-`));

beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", temp("cfg"));
  vi.stubEnv("XDG_STATE_HOME", temp("state"));
});

describe("a folder that is no repository", () => {
  it("keeps what Mandrill writes out of it", () => {
    const root = plain();
    const paths = workPaths(root);
    expect(paths.plain).toBe(true);
    for (const p of [paths.cache, paths.ledger, paths.graphs, paths.memory]) expect(p.startsWith(root), p).toBe(false);
    expect(paths.config).toBe(path.join(root, ".mandrill/config.json"));
    expect(workPaths(tempRepo()).plain).toBeUndefined();
    expect(lockedRepo(root)).toBe(false);
    write(path.join(root, "x/.git/HEAD"), "not one git opens");
    expect(lockedRepo(path.join(root, "x"))).toBe(true);
  });

  it("does the work there, asks about commands, and keeps what files were", async () => {
    const root = plain();
    write(path.join(root, "app.conf"), "old");
    write(path.join(root, "same.conf"), "same");
    const ask = vi.fn<Asker>(async (q) => ({ allow: !q.command.includes("rm") }));
    const said: string[] = [];
    let seen: WorkerRequest | undefined;
    const worker = async (req: WorkerRequest) => {
      seen = req;
      for (const f of ["app.conf", "same.conf", "sub/new.conf"]) {
        expect(req.guard.check(f)).toMatchObject({ ok: true });
        if (f !== "same.conf") write(path.join(root, f), "new");
      }
      expect(req.guard.check(".env").ok).toBe(false);
      for (const c of ["mkdir made", "rm -r sub", "git init"]) said.push((await req.shell!(c, {})).text);
      return { output: { summary: "Set up.", filesChanged: [], notes: null }, denied: [], costUsd: 0, turns: 1, durationMs: 1 };
    };
    const config = ConfigSchema.parse({ work: { gates: ["mkdir made"] } }); // no gates run here, so none runs unasked
    const done = await runInFolder(workPaths(root), config, { worker, command: runCommandGate, permissions: permissions(root, ask) }, { task: "set it up" });
    expect(ask.mock.calls.map(([q]) => q.command)).toEqual(["mkdir made", "rm -r sub", "git init"]);
    expect(said[1]).toMatch(/the user said no/);
    expect(existsSync(path.join(root, "sub/new.conf"))).toBe(true);
    expect(done).toMatchObject({ answer: "Set up.", files: ["app.conf", "sub/new.conf"] });
    expect(readFileSync(path.join(done.before!, "app.conf"), "utf8")).toBe("old");
    expect(seen!.prompt).toContain("set it up");
    expect(existsSync(path.join(root, ".mandrill"))).toBe(false);
  });

  it("guards secrets and Mandrill's own files without git", () => {
    const home = plain();
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
    vi.stubEnv("XDG_STATE_HOME", path.join(home, ".local/state"));
    write(path.join(userConfigDir(), "keys.json"), "{}");
    write(path.join(home, ".local/state/mandrill/x.json"), "{}");
    write(path.join(home, "code/app/.git/config"), "");
    write(path.join(home, "code/app/a.txt"), "");
    write(path.join(home, "deep/er/.env"), "KEY=1");
    const guard = new FolderGuard(home, ["**"], beforeDir(home, "r"));
    for (const f of [".config/mandrill/keys.json", ".config/mandrill/config.json", ".local/state/mandrill/x.json", "code/app/.git/config", "deep/er/.env"]) expect(guard.check(f).ok, f).toBe(false);
    for (const f of [".config/mandrill/keys.json", ".local/state/mandrill/x.json", "code/app/.git/config", "deep/er/.env"]) expect(guard.checkRead(f).ok, f).toBe(false);
    expect(guard.checkRead(".config/mandrill/config.json").ok).toBe(true);
    expect(guard.check(".config/other/app.toml").ok).toBe(true);
    const grep = (at: string, g: WriteGuard) => decideToolCall(g, "Grep", { pattern: "KEY", path: at, output_mode: "files_with_matches" }, { allowWrites: false });
    expect(grep("deep", guard)).toMatchObject({ allow: true, input: { glob: expect.stringContaining("!**/.env") } });
    expect(grep(".config", guard).allow).toBe(false); // the keys lie there
    expect(grep("code", guard).allow).toBe(true);
    expect(grep(".", new WriteGuard(home, [])).allow).toBe(false); // an agent that only reads
  });

  it("finds files there with the tools of other providers", async () => {
    const root = plain();
    write(path.join(root, "a/one.conf"), "port = 1");
    write(path.join(root, "node_modules/x/two.conf"), "port = 2");
    const tools = fileTools(root);
    const use = (name: string, input: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(input);
    expect(await use("Glob", { pattern: "**/*.conf" })).toBe("a/one.conf");
    expect(await use("Grep", { pattern: "port", output_mode: "files_with_matches" })).toContain("a/one.conf");
  });
});

describe("the command line without a repository", () => {
  const cli = (cwd: string, ...args: string[]) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("src/cli.ts"), ...args], { cwd, encoding: "utf8", stdio: "pipe" }) };
    } catch (err) {
      const e = err as { status: number; stderr: string };
      return { code: e.status, out: e.stderr };
    }
  };
  it("says which commands need one", () => {
    const root = plain();
    expect(cli(root, "review")).toMatchObject({ code: 2, out: expect.stringContaining("git init makes this folder one") });
    expect(cli(root, "do", "--worktree", "x")).toMatchObject({ code: 2, out: expect.stringContaining("--worktree works on a git repository") });
    expect(cli(root, "stats").code).toBe(0);
  }, 60_000);
});
