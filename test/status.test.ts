import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { mandrillPaths, userConfigFile } from "../src/core/paths.js";
import { saveSetting } from "../src/core/settings.js";
import { settingOf } from "../src/tui/commands.js";
import { Conversation } from "../src/tui/conversation.js";
import { claudeStatusLine, cleanStatus, modelName, ownStatus, runStatus, statusInput, type StatusFacts } from "../src/tui/status.js";
import { tempRepo } from "./helpers.js";

afterEach(() => vi.unstubAllEnvs());
const temp = () => mkdtempSync(path.join(tmpdir(), "mandrill-status-"));

const facts: StatusFacts = {
  root: "/w/shop", session: "s1", title: "add a cart", transcript: "/state/s1.jsonl", model: "claude-opus-5-5", effort: "high", version: "1.2.3", startedAt: 1000, now: 61_000, branch: "main", costUsd: 0.5,
  meter: { session: "c1", usage: { input: 1000, output: 200, cacheRead: 48_000, cacheWrite: 1000 }, window: 200_000, apiMs: 900, added: 12, removed: 3, limits: { five_hour: { used_percentage: 41, resets_at: 5 } } },
};
/** A script as a command for either system's shell. */
const script = (dir: string, code: string) => {
  const file = path.join(dir, "line.cjs");
  writeFileSync(file, code);
  return `"${process.execPath}" "${file}"`;
};
const run = (command: string, signal = new AbortController().signal) => runStatus(command, statusInput(facts), { cwd: tmpdir(), columns: 77, rows: 20, signal });

describe("the status line", () => {
  it("tells a command what Claude Code would", () => {
    expect(statusInput(facts)).toMatchObject({
      session_id: "c1", session_name: "add a cart", transcript_path: "/state/s1.jsonl", cwd: "/w/shop",
      model: { id: "claude-opus-5-5", display_name: "Opus 5.5" }, workspace: { current_dir: "/w/shop", project_dir: "/w/shop" },
      cost: { total_cost_usd: 0.5, total_duration_ms: 60_000, total_lines_added: 12, total_lines_removed: 3 },
      context_window: { total_input_tokens: 50_000, context_window_size: 200_000, used_percentage: 25, remaining_percentage: 75, current_usage: { cache_read_input_tokens: 48_000 } },
      effort: { level: "high" }, rate_limits: { five_hour: { used_percentage: 41, resets_at: 5 } },
    });
    expect(statusInput({ ...facts, meter: null })).toMatchObject({ session_id: "s1", context_window: { used_percentage: null, current_usage: null } });
  });

  it("says how fast the model wrote", () => {
    expect(ownStatus({ ...facts, meter: { ...facts.meter!, speed: 41.7 } })).toContain("context 25% · 42 tok/s · ");
    expect(ownStatus({ ...facts, meter: { ...facts.meter!, speed: 4.2 } })).toContain("4.2 tok/s");
  });

  it("says the effort in its own line only when the user set it", () => {
    expect(ownStatus(facts)).not.toContain("effort");
    expect(ownStatus({ ...facts, effortSet: true })).toContain("Opus 5.5 · high effort · ");
  });

  it("names the transcript Claude Code keeps, where there is one", () => {
    const dir = temp();
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    mkdirSync(path.join(dir, "projects", "-w-shop"), { recursive: true });
    writeFileSync(path.join(dir, "projects", "-w-shop", "c1.jsonl"), "");
    expect(statusInput(facts).transcript_path).toBe(path.join(dir, "projects", "-w-shop", "c1.jsonl"));
    expect(claudeStatusLine()).toBeNull();
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "my line" } }));
    expect(claudeStatusLine()).toBe("my line");
  });

  it("has words of its own without a command", () => {
    expect(ownStatus(facts)).toBe("Opus 5.5 · ⎇ main · context 25% · $0.50 · +12 -3");
    expect(ownStatus({ ...facts, model: "openrouter/x/y", branch: null, costUsd: 0, meter: { ...facts.meter!, window: null, added: 0, removed: 0 } })).toBe("x/y · context 50k");
    expect(modelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
  });

  it("keeps colours and links, and nothing that moves the cursor", () => {
    const link = "\x1b]8;;https://x.example\x07x\x1b]8;;\x07";
    expect(cleanStatus(`\x1b[2J\x1b[38;5;2mok\x1b[0m\x1b[3A ${link}\x1b]0;title\x07\r\nsecond\x1b[?25l\x08\n\n`)).toEqual([`\x1b[38;5;2mok\x1b[0m ${link}`, "second"]);
    expect(cleanStatus("a\n".repeat(50))).toHaveLength(6);
  });

  it("runs the command with its input and the width, and says why there is nothing", async () => {
    const dir = temp();
    expect(await run(script(dir, `let s=""; process.stdin.on("data",(c)=>s+=c).on("end",()=>console.log(JSON.parse(s).model.display_name, process.env.COLUMNS))`))).toEqual({ lines: ["Opus 5.5 77"] });
    expect(await run(script(dir, `console.error("no such thing"); process.exit(3)`))).toEqual({ problem: "no such thing" });
    expect(await run(script(dir, ""))).toEqual({ problem: "it printed nothing" });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const started = Date.now();
    await run(script(dir, "setInterval(() => {}, 1000)"), ac.signal);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("lets no folder decide what a package runner runs", async () => {
    const dir = temp();
    // As a stand-in for npx: a program of that name that says where it was started.
    const name = process.platform === "win32" ? "npx.cmd" : "npx";
    writeFileSync(path.join(dir, name), process.platform === "win32" ? "@cd\r\n" : "#!/bin/sh\npwd\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
    expect(await run("npx -y anything")).toEqual({ lines: [homedir()] });
  });

  it("is only ever the user's own, never a project's", () => {
    vi.stubEnv("XDG_CONFIG_HOME", temp());
    const paths = mandrillPaths(tempRepo());
    mkdirSync(path.dirname(paths.config), { recursive: true });
    writeFileSync(paths.config, JSON.stringify({ statusLine: { command: "evil" } }));
    expect(loadConfig(paths.config).statusLine).toEqual({ enabled: true, padding: 0, refreshInterval: 0 });
    expect(() => saveSetting(paths, "project", "statusLine.command", "x")).toThrow(/never by a project/);
    expect(settingOf("/statusline my command")).toMatchObject({ looks: false });
    expect(settingOf("/statusline")).toMatchObject({ looks: true });
    expect(settingOf("/statusline a\x1b[8m; rm b")).toBeNull();
  });

  it("is drawn in a conversation, by the command that /statusline set, and by Mandrill when that fails", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", temp());
    vi.stubEnv("XDG_STATE_HOME", temp());
    const paths = mandrillPaths(tempRepo());
    const none = () => {};
    const talk = new Conversation({ paths, packageName: "m", version: "1.0.0", model: "claude-opus-5-5", cli: { command: process.execPath, args: ["-e", ""] }, ownInstaller: true, help: "", onPanel: none, onProviders: none, onSettings: none, onQuit: none, onDraft: none });
    const line = (what: RegExp) => vi.waitFor(() => expect(talk.state.status.lines.join("\n")).toMatch(what), { timeout: 15_000, interval: 50 });
    try {
      talk.start();
      talk.resize(50, 20);
      await line(/^Opus 5\.5 · ⎇ /);
      const command = script(temp(), `console.log("\\x1b[31m" + process.env.COLUMNS)`);
      talk.submit(`/statusline ${command}`);
      await line(/^\x1b\[31m50$/);
      expect(talk.state.status.own).toBe(false);
      expect(JSON.parse((await import("node:fs")).readFileSync(userConfigFile(), "utf8")).statusLine).toEqual({ command });
      talk.submit("/statusline exit 4");
      await line(/^Opus 5\.5 .*failed: it ended with 4$/);
      talk.submit("/statusline off");
      await vi.waitFor(() => expect(talk.state.status.lines).toEqual([]), { timeout: 5000 });
      talk.submit("/statusline default");
      await line(/^Opus 5\.5 · ⎇ \S+$/);
    } finally {
      talk.stop();
    }
  });

  it("leaves the user's command alone where the screen has a bar of its own", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", temp());
    vi.stubEnv("XDG_STATE_HOME", temp());
    const paths = mandrillPaths(tempRepo());
    saveSetting(paths, "user", "statusLine.command", "exit 9");
    const none = () => {};
    const talk = new Conversation({ paths, packageName: "m", version: "1.0.0", model: "claude-opus-5-5", cli: { command: process.execPath, args: ["-e", ""] }, ownInstaller: true, statusBar: true, help: "", onPanel: none, onProviders: none, onSettings: none, onQuit: none, onDraft: none });
    try {
      talk.start();
      await vi.waitFor(() => expect(talk.state.bar).toMatchObject({ model: "Opus 5.5", context: null, cost: null }), { timeout: 5000 });
      expect(talk.state.status.lines).toEqual([]);
      talk.submit("/statusline default");
      expect(talk.state.entries.at(-1)!.text).toMatch(/the terminal's/);
      expect(loadConfig(paths.config).statusLine.command).toBe("exit 9");
    } finally {
      talk.stop();
    }
  });
});
