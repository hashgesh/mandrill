import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeProgram } from "../src/claude.js";
import { pick } from "../src/env.js";
import { Updates } from "../src/update.js";

describe("the desktop app's environment", () => {
  it("takes the shell's PATH and what the app lacks, never what the app already has or runs by", () => {
    const shell = JSON.stringify({ PATH: "/opt/bin:/bin", ANTHROPIC_API_KEY: "k", HOME: "/other", ELECTRON_RUN_AS_NODE: "1", PWD: "/", SHLVL: "2", _: "x" });
    expect(pick(shell, { PATH: "/bin", HOME: "/home/me" })).toEqual({ PATH: "/opt/bin:/bin", ANTHROPIC_API_KEY: "k" });
  });

  it("changes nothing when the shell printed no environment", () => {
    expect(pick(undefined, {})).toEqual({});
    expect(pick("welcome!", {})).toEqual({});
  });
});

describe("the desktop app's updates", () => {
  const fake = (o: { active?: boolean; answer?: () => Promise<unknown>; download?: () => Promise<unknown> }) => ({
    autoDownload: false,
    autoInstallOnAppQuit: false,
    logger: null,
    isUpdaterActive: () => o.active ?? true,
    checkForUpdates: vi.fn(o.answer ?? (async () => ({ isUpdateAvailable: true, updateInfo: { version: "2.0.0" } }))),
    downloadUpdate: vi.fn(o.download ?? (async () => [])),
    quitAndInstall: vi.fn(),
  });
  const make = (updater: ReturnType<typeof fake>, how: "install" | "page" = "install", file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-update-")), "update.json")) => {
    const told: unknown[] = [];
    return { told, updates: new Updates(updater as never, how, (u) => told.push(u), file) };
  };

  it("tells of a new version once, after it is downloaded", async () => {
    let done = () => {};
    const { told, updates } = make(fake({ download: () => new Promise<void>((r) => (done = r)) }));
    const looking = updates.look();
    await new Promise((r) => setTimeout(r));
    expect(told).toEqual([]);
    done();
    await looking;
    await updates.look();
    expect(told).toEqual([{ version: "2.0.0", how: "install" }]);
  });

  it("downloads and installs nothing where it can only show the page", async () => {
    const updater = fake({});
    const { told, updates } = make(updater, "page");
    await updates.look();
    expect(told).toEqual([{ version: "2.0.0", how: "page" }]);
    expect([updater.autoDownload, updater.autoInstallOnAppQuit, updater.downloadUpdate.mock.calls.length]).toEqual([false, false, 0]);
  });

  it("does not install a version again and again when that did not work", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-update-")), "update.json");
    const first = make(fake({}), "install", file);
    await first.updates.look();
    first.updates.quitting();
    const updater = fake({}); // started again, and still the older version
    const again = make(updater, "install", file);
    await again.updates.look();
    expect(again.told).toEqual([{ version: "2.0.0", how: "page" }]);
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    const later = make(fake({ answer: async () => ({ isUpdateAvailable: true, updateInfo: { version: "2.0.1" } }) }), "install", file);
    await later.updates.look();
    expect(later.told).toEqual([{ version: "2.0.1", how: "install" }]);
  });

  it("says so when there is nothing newer, no connection, or no release behind this copy", async () => {
    const said = (o: Parameters<typeof fake>[0]) => make(fake(o)).updates.look();
    expect(await said({ answer: async () => ({ isUpdateAvailable: false }) })).toMatch(/up to date/);
    expect(await said({ answer: () => Promise.reject(new Error("404")) })).toMatch(/Could not/);
    const source = fake({ active: false });
    expect(await make(source).updates.look()).toMatch(/not installed from a release/);
    expect(source.checkForUpdates).not.toHaveBeenCalled();
  });
});

describe("the desktop app's Claude Code", () => {
  const NAME = process.platform === "win32" ? "claude.exe" : "claude";
  /** A package as npm packs it, and a folder with the version before it. */
  const setup = (o: { file?: string; integrity?: string; fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response> } = {}) => {
    const temp = mkdtempSync(path.join(tmpdir(), "mandrill-claude-"));
    mkdirSync(path.join(temp, "package"));
    writeFileSync(path.join(temp, "package", o.file ?? NAME), "the program");
    chmodSync(path.join(temp, "package", o.file ?? NAME), 0o755);
    execFileSync("tar", ["czf", "package.tgz", "package"], { cwd: temp });
    const tgz = readFileSync(path.join(temp, "package.tgz"));
    const dir = path.join(temp, "claude");
    mkdirSync(path.join(dir, "1.0.0"), { recursive: true });
    const fetch = vi.fn(o.fetch ?? (async () => new Response(tgz, { headers: { "content-length": String(tgz.length) } })));
    const pkg = { version: "2.0.0", url: "https://registry.npmjs.org/x.tgz", integrity: o.integrity ?? `sha512-${createHash("sha512").update(tgz).digest("base64")}` };
    const told: string[] = [];
    const make = () => new ClaudeProgram(dir, pkg, fetch, (s) => told.push(s.state), 50);
    return { dir, fetch, told, make, claude: make() };
  };

  it("is fetched once, runnable, and replaces the version before", async () => {
    const { dir, fetch, told, make, claude } = setup();
    expect([claude.state.state, claude.path]).toEqual(["getting", undefined]);
    await Promise.all([claude.get(), claude.get()]);
    expect(claude.path).toBe(path.join(dir, "2.0.0", NAME));
    if (process.platform !== "win32") expect(statSync(claude.path!).mode & 0o111).not.toBe(0);
    expect(readdirSync(dir)).toEqual(["2.0.0"]);
    expect([told[0], told.at(-1)]).toEqual(["getting", "ready"]);
    const next = make();
    await next.get();
    expect([next.path, fetch.mock.calls.length]).toEqual([claude.path, 1]);
  });

  it("is not used when it is not the package that was pinned", async () => {
    const { dir, claude } = setup({ integrity: "sha512-other" });
    await claude.get();
    expect(claude.state).toMatchObject({ state: "failed", reason: "what came is not what was published" });
    expect(claude.path).toBeUndefined();
    expect(readdirSync(dir)).toEqual(["1.0.0"]);
  });

  it("says what went wrong and can be tried again", async () => {
    let down = true;
    const s = setup();
    const real = s.fetch.getMockImplementation()!;
    s.fetch.mockImplementation(async (url, init) => (down ? new Response("", { status: 503 }) : real(url, init)));
    await s.claude.get();
    expect(s.claude.state.reason).toBe("npm answered 503");
    down = false;
    await s.claude.get();
    expect(existsSync(s.claude.path!)).toBe(true);
  });

  it("gives up on a connection that stops answering", async () => {
    const { claude } = setup({ fetch: async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)) })) });
    await claude.get();
    expect(claude.state).toMatchObject({ state: "failed", reason: "the connection stopped answering" });
  });

  it("is left to the Agent SDK in a build from source", async () => {
    const fetch = vi.fn();
    const claude = new ClaudeProgram("/nowhere", undefined, fetch, () => {});
    await claude.get();
    expect([claude.state.state, claude.path, fetch.mock.calls.length]).toEqual(["ready", undefined, 0]);
  });
});
