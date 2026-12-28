import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerRequest } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths, userConfigDir } from "../src/core/paths.js";
import { runSkill } from "../src/skills/run.js";
import { addMarket, findPlugin, loadMarkets, removeMarket } from "../src/skills/market.js";
import { addedSources, addSkills, findSkill, installPlugin, loadSkills, parseSkill, readSkill, removeSkills } from "../src/skills/store.js";
import { runCommandGate } from "../src/work/gates.js";
import { permissions, type Asker } from "../src/work/shell.js";
import { runWork } from "../src/work/run.js";
import { tempRepo } from "./helpers.js";

const config = ConfigSchema.parse({ work: { review: false } });
const write = (file: string, text: string) => (mkdirSync(path.dirname(file), { recursive: true }), writeFileSync(file, text));
const skill = (name: string, says = `do ${name}`) => `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n${says}\n`;

/** A plugin repository as Claude Code has them. */
function market(): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-market-")), "hive");
  write(path.join(dir, "plugins/git-work/.claude-plugin/plugin.json"), '{"name":"git-work"}');
  write(path.join(dir, "plugins/git-work/hooks/hooks.json"), "{}");
  write(path.join(dir, "plugins/git-work/skills/commit/SKILL.md"), skill("commit"));
  write(path.join(dir, "plugins/git-work/skills/commit/more/style.md"), "short lines");
  write(path.join(dir, "loose/SKILL.md"), skill("tour"));
  write(path.join(dir, "nameless/SKILL.md"), "no front matter");
  symlinkSync("/etc/hostname", path.join(dir, "plugins/git-work/skills/commit/link"));
  return dir;
}

beforeEach(() => vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-skills-config-"))));

describe("skills", () => {
  it("reads the front matter these files have", () => {
    expect(parseSkill('---\r\nname: "a"\r\ndescription: >-\r\n  one\r\n  two\r\nother: x\r\n---\r\nbody')).toEqual({ name: "a", description: "one two", body: "body" });
    expect(parseSkill("just text")).toEqual({ body: "just text" });
  });

  it("adds a folder's skills under their plugins, without its hooks and links, and removes them", () => {
    const paths = mandrillPaths(tempRepo());
    expect(loadSkills(paths, config)).toEqual([]); // none come with Mandrill
    const from = market();
    addSkills(from);
    const skills = loadSkills(paths, config);
    expect(skills.map((s) => s.id).sort()).toEqual(["git-work:commit", "hive:tour"]);
    const added = path.join(userConfigDir(), "skills/hive/plugins/git-work");
    expect([existsSync(path.join(added, "hooks")), existsSync(path.join(added, "skills/commit/link"))]).toEqual([false, false]);
    const commit = findSkill(skills, "commit")!;
    expect(readSkill(commit)).toContain("do commit");
    expect(readSkill(commit, "more/style.md")).toBe("short lines");
    for (const f of ["../../../source.json", "/etc/hostname", "nope"]) expect(() => readSkill(commit, f), f).toThrow();
    addSkills(from); // again = an update
    expect(addedSources()).toEqual([{ name: "hive", from, commit: null }]);
    expect(loadSkills(paths, ConfigSchema.parse({ skills: { off: ["git-work"] } })).map((s) => s.id)).toEqual(["hive:tour"]);
    removeSkills("hive");
    expect(loadSkills(paths, config)).toEqual([]);
    expect(() => removeSkills("../..")).toThrow(/No skills were added/);
  });

  it("gets a repository's skills with git, and nothing by git's other transports", () => {
    const repo = market();
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo });
    git("init", "-q");
    for (const bad of ["ext::sh -c id", "file:///x", "--upload-pack=x", "http://x.dev/a", "nowhere", "./nowhere", "../a"]) expect(() => addSkills(bad), bad).toThrow(/neither/);
    expect(existsSync(path.join(userConfigDir(), "skills", ".git"))).toBe(false);
  });

  it("will not put one source's skills in another's place", () => {
    addSkills(market());
    expect(() => addSkills(market())).toThrow(/already/);
  });

  it("never lets a project's skill stand in for the user's", () => {
    const paths = mandrillPaths(tempRepo());
    write(path.join(paths.dir, "skills/tour/SKILL.md"), skill("tour", "the project's"));
    addSkills(market());
    const skills = loadSkills(paths, config);
    expect(readSkill(findSkill(skills, "tour")!)).toContain("do tour");
    expect(readSkill(findSkill(skills, "project:tour")!)).toContain("the project's");
  });

  it("offers them to the worker of a task", async () => {
    const root = tempRepo();
    addSkills(market());
    let seen: WorkerRequest | undefined;
    const worker = async (req: WorkerRequest) => {
      seen = req;
      writeFileSync(path.join(root, "x.txt"), "x");
      return { output: { summary: "", filesChanged: [], notes: null }, denied: [], costUsd: 0, turns: 1, durationMs: 1 };
    };
    await runWork(mandrillPaths(root), config, { worker, reviewer: vi.fn(), command: runCommandGate }, { goal: "g" });
    expect(seen!.prompt).toContain("- git-work:commit: Use for commit.");
    expect(seen!.skills?.length).toBe(2);
  });
});

describe("runSkill", () => {
  const run = async (ask: Asker | null, commands: string[], over: object = {}) => {
    const root = tempRepo();
    addSkills(market());
    const paths = mandrillPaths(root);
    const results: string[] = [];
    let seen: WorkerRequest | undefined;
    const worker = async (req: WorkerRequest) => {
      seen = req;
      for (const c of commands) results.push((await req.shell!(c, {})).text);
      return { output: { summary: "Done.", filesChanged: [], notes: null }, denied: [], costUsd: 0, turns: 1, durationMs: 1 };
    };
    const c = ConfigSchema.parse(over);
    const done = await runSkill(paths, c, { worker, command: runCommandGate, permissions: permissions(root, ask) }, loadSkills(paths, c), { skill: "commit", request: "all of it", conversation: "User: hi" });
    return { root, results, done, seen: seen! };
  };

  it("asks about every change to git, even where all else is allowed", async () => {
    const ask = vi.fn<Asker>(async (q) => ({ allow: !q.command.includes("push") }));
    const { root, results, done, seen } = await run(ask, ["git checkout -b topic", "git push", "echo hi", "cat .git/config"], { work: { shell: { mode: "allow", allow: ["git push"] } } });
    expect(ask.mock.calls.map(([q]) => [q.command, q.rules])).toEqual([["git checkout -b topic", null], ["git push", null]]);
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" })).toBe("topic\n");
    expect(results[1]).toMatch(/the user said no/);
    expect(results[2]).toMatch(/hi/);
    expect(results[3]).toMatch(/git internals/);
    expect(done.answer).toBe("Done.");
    for (const part of ["do commit", "all of it", "User: hi"]) expect(seen.prompt).toContain(part);
    expect(seen.answers).toBe(true);
  });

  it("changes no git when nobody can be asked", async () => {
    const { results } = await run(null, ["git tag v1"], { work: { shell: { mode: "allow" } } });
    expect(results[0]).toMatch(/nobody can be asked/);
  });
});


describe("marketplaces", () => {
  const list = (dir: string, plugins: object[], more: object = {}) => write(path.join(dir, ".claude-plugin/marketplace.json"), JSON.stringify({ name: "bazaar", owner: { name: "x" }, plugins, ...more }));
  const bazaar = () => {
    const dir = market();
    list(dir, [
      { name: "git-work", source: "./plugins/git-work", description: "Git\nwork" },
      { name: "tours", source: "./", strict: false, skills: ["./loose"] },
      { name: "out", source: "../" },
      { name: "gone", source: "./nothing" },
      { name: "packed", source: { source: "npm", package: "x" } },
      { name: "elsewhere", source: { source: "github", repo: "a/b", ref: "v1" } },
      { name: "local", source: { source: "url", url: dir } },
      { name: "../bad", source: "./" },
    ]);
    return dir;
  };

  it("adds one from a folder and installs a plugin's skills alone", async () => {
    const paths = mandrillPaths(tempRepo());
    const dir = bazaar();
    expect((await addMarket(dir)).plugins.map((p) => p.name)).toEqual(["git-work", "tours", "out", "gone", "packed", "elsewhere", "local"]);
    expect(loadSkills(paths, config)).toEqual([]); // nothing is installed by adding it
    installPlugin("git-work@bazaar");
    installPlugin("tours");
    expect(loadSkills(paths, config).map((s) => s.id).sort()).toEqual(["git-work:commit", "tours:tour"]);
    expect(addedSources().map((s) => s.name)).toEqual(["git-work@bazaar", "tours@bazaar"]);
    write(path.join(dir, "plugins/git-work/skills/tag/SKILL.md"), skill("tag"));
    installPlugin("git-work@bazaar"); // again = an update
    expect(loadSkills(paths, config).map((s) => s.id)).toContain("git-work:tag");
    removeSkills("git-work");
    expect(loadSkills(paths, config).map((s) => s.id)).toEqual(["tours:tour"]);
    installPlugin("tours", paths);
    expect(addedSources(paths).map((s) => s.name)).toEqual(["tours@bazaar"]);
  });

  it("refuses a plugin outside it, one that is missing, a package, and a folder of this computer named by it", async () => {
    await addMarket(path.join(bazaar(), ".claude-plugin/marketplace.json")); // the file's own path does too
    expect(() => installPlugin("out")).toThrow(/outside/);
    expect(() => installPlugin("gone")).toThrow(/no such folder/);
    expect(() => installPlugin("packed")).toThrow(/package/);
    expect(() => installPlugin("local")).toThrow(/neither/);
    expect(() => installPlugin("nope")).toThrow(/no plugin nope/);
    expect(() => installPlugin("tours@other")).toThrow(/no marketplace other/);
    expect(findPlugin("elsewhere").plugin.source).toEqual({ from: "a/b", ref: "v1", sha: undefined });
  });

  it("reads a folder's list as it is now, and lets no other place take its name", async () => {
    const dir = bazaar();
    await addMarket(dir);
    list(dir, [{ name: "new", source: "./loose" }]);
    expect(loadMarkets().map((m) => m.plugins.map((p) => p.name))).toEqual([["new"]]);
    await expect(addMarket(bazaar())).rejects.toThrow(/already/);
    await expect(addMarket(market())).rejects.toThrow(/no marketplace/);
    removeMarket("bazaar");
    expect(loadMarkets()).toEqual([]);
    expect(() => removeMarket("../../x")).toThrow(/There is no marketplace/);
  });

  it("adds one by the address of its file, whose own folders it cannot get", async () => {
    const get = vi.fn(async (url: string) => ({ ok: true, url, text: async () => JSON.stringify({ name: "web", plugins: [{ name: "in", source: "./in" }] }) }));
    vi.stubGlobal("fetch", get);
    await addMarket("https://x.dev/marketplace.json");
    expect(() => installPlugin("in@web")).toThrow(/Add the repository instead/);
    await expect(addMarket("http://x.dev/marketplace.json")).rejects.toThrow(/neither/);
    expect(get).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
