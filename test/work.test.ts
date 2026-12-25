import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ReviewRequest, ReviewRunner } from "../src/agents/howler.js";
import { Command } from "commander";
import { CAPUCHIN_SYSTEM_PROMPT } from "../src/agents/capuchin.js";
import { MACAQUE_SYSTEM_PROMPT } from "../src/agents/macaque.js";
import { decideToolCall, enforcePolicy } from "../src/agents/policy.js";
import { gateRunHandler, type WorkerRequest, type WorkerRunner } from "../src/agents/worker.js";
import { collect, explicitFlag } from "../src/cli-helpers.js";
import { runPoints } from "../src/graph/open.js";
import { ConfigSchema, type MandrillConfig } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import type { Finding } from "../src/review/findings.js";
import { compileContext } from "../src/work/context.js";
import { WriteGuard } from "../src/work/contract.js";
import { makeCommandRunner, runCommandGate, type CommandGateResult, type CommandRunner } from "../src/work/gates.js";
import { renderRun } from "../src/work/render.js";
import { dirtyPaths, runWork, WorkInputError, type RunRecord } from "../src/work/run.js";
import { run, tempRepo } from "./helpers.js";

describe("WriteGuard", () => {
  it("allows matching paths and refuses everything else", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "src"));
    const guard = new WriteGuard(root, ["src/**", "README.md"]);
    expect(guard.check("src/a.ts")).toEqual({ ok: true, rel: "src/a.ts" });
    expect(guard.check(path.join(root, "src/new/deep.ts")).ok).toBe(true);
    expect(guard.check("README.md").ok).toBe(true);
    expect(guard.check("app.ts")).toMatchObject({ ok: false, reason: expect.stringMatching(/outside this node's writes/) });
    expect(guard.check("../escape.ts")).toMatchObject({ ok: false, reason: expect.stringMatching(/outside the repository/) });
  });

  it("protects git internals, Mandrill state and secrets even under **", () => {
    const guard = new WriteGuard(tempRepo(), ["**"]);
    for (const p of [".git/config", ".mandrill/config.json", ".env", "deploy/server.pem", "apikey", "conf/api_key.txt"]) {
      expect(guard.check(p)).toMatchObject({ ok: false, reason: expect.stringMatching(/protected/) });
    }
  });

  it("refuses reads of git internals and writes to gitignored paths, but allows names starting with ..", () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    const guard = new WriteGuard(root, ["**"]);
    expect(guard.checkRead(".git/config")).toMatchObject({ ok: false, reason: expect.stringMatching(/git internals/) });
    expect(guard.check("node_modules/lib/index.js")).toMatchObject({ ok: false, reason: expect.stringMatching(/gitignored/) });
    expect(guard.check("..notes.md")).toEqual({ ok: true, rel: "..notes.md" });
    expect(guard.checkRead("..notes.md").ok).toBe(true);
  });

  it("follows symlinked directories before deciding", () => {
    const root = tempRepo();
    const outside = mkdtempSync(path.join(tmpdir(), "mandrill-outside-"));
    symlinkSync(outside, path.join(root, "linked"));
    const guard = new WriteGuard(root, ["**"]);
    expect(guard.check("linked/file.ts")).toMatchObject({ ok: false, reason: expect.stringMatching(/outside the repository/) });
  });
});

describe("tool policy", () => {
  const allowed = (d: ReturnType<typeof decideToolCall>) => d.allow;

  it("limits reads to the repository and keeps secrets out", () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".env"), "TOKEN=x\n");
    const guard = new WriteGuard(root, ["src/**"]);
    const d = (tool: string, input: Record<string, unknown>) => allowed(decideToolCall(guard, tool, input, { allowWrites: true }));
    expect(d("Read", { file_path: path.join(root, "app.ts") })).toBe(true);
    expect(d("Read", { file_path: "/etc/passwd" })).toBe(false);
    expect(d("Read", { file_path: path.join(root, ".env") })).toBe(false);
    expect(guard.checkRead("apikey").ok).toBe(false);
    expect(d("Glob", { pattern: "**/*.ts" })).toBe(true);
    expect(d("Glob", { pattern: "/home/user/.ssh/*" })).toBe(false);
    expect(d("Glob", { pattern: "../../**" })).toBe(false);
    expect(d("Glob", { pattern: "*", path: "/home" })).toBe(false);
  });

  it("makes large files readable only in ranges", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "lib"));
    writeFileSync(path.join(root, "lib", "big.js"), "// line\n".repeat(5000)); // 40 KB
    const guard = new WriteGuard(root, ["**"]);
    const read = (input: Record<string, unknown>, opts: Parameters<typeof decideToolCall>[3] = { allowWrites: false }) =>
      decideToolCall(guard, "Read", { file_path: path.join(root, "lib", "big.js"), ...input }, opts);
    const whole = read({});
    expect(whole).toMatchObject({ allow: false, reason: expect.stringMatching(/lib\/big\.js is 40 KB, too large to read whole\. Find the lines you need with Grep/) });
    expect(read({ offset: 100 }).allow).toBe(false); // an offset alone still reads to the end
    expect(read({ offset: 100, limit: 5000 }).allow).toBe(false);
    expect(read({ offset: 100, limit: 400 }).allow).toBe(true);
    expect(read({ limit: 50 }, { allowWrites: false, maxRangeLines: 40 }).allow).toBe(false);
    expect(read({}, { allowWrites: false, largeFileBytes: 100_000 }).allow).toBe(true);
    // Small files are read whole as before.
    expect(decideToolCall(guard, "Read", { file_path: path.join(root, "app.ts") }, { allowWrites: false }).allow).toBe(true);
  });

  it("lets Grep show content only within a single readable file", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "deploy"));
    writeFileSync(path.join(root, "deploy", "server.pem"), "-----BEGIN PRIVATE KEY-----\n");
    const guard = new WriteGuard(root, ["**"]);
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    const d = (input: Record<string, unknown>) => allowed(decideToolCall(guard, "Grep", input, { allowWrites: false }));
    // Even file names are an oracle over secret contents, so no Grep across a scope holding secrets.
    expect(d({ pattern: "PRIVATE KEY" })).toBe(false);
    expect(d({ pattern: "BEGIN", path: "deploy" })).toBe(false);
    expect(d({ pattern: "export", path: "src" })).toBe(true);
    expect(d({ pattern: "export", path: "src", output_mode: "content" })).toBe(false);
    expect(d({ pattern: "PRIVATE KEY", path: ".", output_mode: "content" })).toBe(false);
    expect(d({ pattern: "PRIVATE KEY", path: "deploy", output_mode: "content" })).toBe(false);
    expect(d({ pattern: "PRIVATE KEY", path: "deploy/server.pem", output_mode: "content" })).toBe(false);
    expect(d({ pattern: "answer", path: "app.ts", output_mode: "content" })).toBe(true);
  });

  it("finds gitignored secrets too when deciding a Grep", () => {
    const root = tempRepo();
    writeFileSync(path.join(root, ".gitignore"), ".env\n");
    writeFileSync(path.join(root, ".env"), "TOKEN=x\n");
    const guard = new WriteGuard(root, ["**"]);
    expect(guard.secretsUnder("")).toContain(".env");
    expect(allowed(decideToolCall(guard, "Grep", { pattern: "TOKEN" }, { allowWrites: false }))).toBe(false);
  });

  it("gives Howler reads but no writes", () => {
    const root = tempRepo();
    const guard = new WriteGuard(root, []);
    expect(allowed(decideToolCall(guard, "Read", { file_path: path.join(root, "app.ts") }, { allowWrites: false }))).toBe(true);
    for (const tool of ["Write", "Edit"]) {
      expect(allowed(decideToolCall(guard, tool, { file_path: path.join(root, "app.ts") }, { allowWrites: false }))).toBe(false);
    }
  });

  it("allows writes only for writing agents and only within the contract", () => {
    const root = tempRepo();
    const guard = new WriteGuard(root, ["src/**"]);
    const write = (allowWrites: boolean, file: string) =>
      allowed(decideToolCall(guard, "Write", { file_path: path.join(root, file) }, { allowWrites }));
    expect(write(true, "src/x.ts")).toBe(true);
    expect(write(true, "app.ts")).toBe(false);
    expect(write(false, "src/x.ts")).toBe(false);
    expect(allowed(decideToolCall(guard, "Bash", { command: "ls" }, { allowWrites: true }))).toBe(false);
    // The SDK returns structured output through this tool; refusing it breaks every agent.
    expect(allowed(decideToolCall(guard, "StructuredOutput", { summary: "s" }, { allowWrites: false }))).toBe(true);
  });

  it("gives run_gates only to writing agents that were given the tool", () => {
    const guard = new WriteGuard(tempRepo(), ["**"]);
    const gate = (opts: Parameters<typeof decideToolCall>[3]) => allowed(decideToolCall(guard, "mcp__mandrill__run_gates", {}, opts));
    expect(gate({ allowWrites: true, gateTool: true })).toBe(true);
    expect(gate({ allowWrites: true })).toBe(false);
    expect(gate({ allowWrites: false, gateTool: true })).toBe(false);
    expect(allowed(decideToolCall(guard, "mcp__other__run_gates", {}, { allowWrites: true, gateTool: true }))).toBe(false);
  });

  it("refuses through the PreToolUse hook and records why", async () => {
    const root = tempRepo();
    const denied: string[] = [];
    const policy = enforcePolicy(new WriteGuard(root, ["src/**"]), { allowWrites: true }, denied);
    const hook = policy.hooks.PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error("no hook");
    const call = (tool_name: string, tool_input: Record<string, unknown>) =>
      hook(
        { hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: root } as never,
        "t",
        { signal: new AbortController().signal },
      );
    expect(await call("Read", { file_path: path.join(root, "app.ts") })).toEqual({});
    const refused = (await call("Edit", { file_path: path.join(root, "app.ts") })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(refused.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(denied).toEqual([expect.stringMatching(/^Edit: app.ts is outside this node's writes/)]);

    const opts = { signal: new AbortController().signal } as Parameters<typeof policy.canUseTool>[2];
    expect((await policy.canUseTool("Bash", { command: "ls" }, opts))?.behavior).toBe("deny");
  });
});

describe("CLI helpers", () => {
  const parse = (args: string[]) => {
    const cmd = new Command()
      .exitOverride()
      .option("--no-review", "skip review")
      .option("-g, --gate <command>", "gate", collect)
      .argument("[task...]");
    cmd.parse(args, { from: "user" });
    return cmd;
  };

  it("leaves --no-review undefined unless given, so config decides", () => {
    const none = parse([]);
    expect(explicitFlag(none, "review", none.opts().review)).toBeUndefined();
    const off = parse(["--no-review"]);
    expect(explicitFlag(off, "review", off.opts().review)).toBe(false);
  });

  it("makes --gate take one value per occurrence and keeps the task words", () => {
    const cmd = parse(["-g", "npm test", "add", "validation", "-g", "npm run lint"]);
    expect(cmd.opts().gate).toEqual(["npm test", "npm run lint"]);
    expect(cmd.processedArgs[0]).toEqual(["add", "validation"]);
  });
});

describe("runCommandGate", () => {
  it("reports exit codes, output and timeouts", async () => {
    const dir = tempRepo();
    const ok = await runCommandGate("echo hello", dir, 10_000);
    expect(ok).toMatchObject({ passed: true, exitCode: 0, timedOut: false });
    expect(ok.outputTail).toContain("hello");

    const bad = await runCommandGate("echo broken >&2; exit 3", dir, 10_000);
    expect(bad).toMatchObject({ passed: false, exitCode: 3 });
    expect(bad.outputTail).toContain("broken");

    const slow = await runCommandGate("sleep 5", dir, 200);
    expect(slow).toMatchObject({ passed: false, timedOut: true });
  });

  it("kills a gate that ignores SIGTERM", async () => {
    const dir = tempRepo();
    const started = Date.now();
    const res = await makeCommandRunner(200)("trap '' TERM; sleep 30", dir, 200);
    expect(res).toMatchObject({ passed: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("dirtyPaths", () => {
  it("lists modified, untracked and renamed paths", () => {
    const root = tempRepo();
    expect(dirtyPaths(root)).toEqual([]);
    run(root, "mv", "app.ts", "main.ts");
    writeFileSync(path.join(root, "new.ts"), "x\n");
    expect(dirtyPaths(root).sort()).toEqual(["main.ts", "new.ts"]);
  });
});

// ---- runWork with fake agents ----------------------------------------------

type Step = (req: WorkerRequest) => void | Promise<void>;

function fakeWorker(steps: Step[]): WorkerRunner & { calls: WorkerRequest[] } {
  const calls: WorkerRequest[] = [];
  const runner: WorkerRunner = async (req) => {
    calls.push(req);
    await steps[calls.length - 1]?.(req);
    return {
      output: { summary: `${req.role} did step ${calls.length}`, filesChanged: [], notes: null },
      denied: [],
      costUsd: 0.1,
      turns: 3,
      durationMs: 10,
    };
  };
  return Object.assign(runner, { calls });
}

function fakeReviewer(results: Finding[][]): ReviewRunner & { calls: ReviewRequest[] } {
  const calls: ReviewRequest[] = [];
  const runner: ReviewRunner = async (req) => {
    calls.push(req);
    return { output: { summary: "reviewed", findings: results[calls.length - 1] ?? [] }, costUsd: 0.05, turns: 1, durationMs: 1 };
  };
  return Object.assign(runner, { calls });
}

function fakeCommand(results: boolean[]): CommandRunner & { calls: string[] } {
  const calls: string[] = [];
  const runner: CommandRunner = async (command) => {
    calls.push(command);
    const passed = results[calls.length - 1] ?? true;
    const res: CommandGateResult = {
      type: "command",
      command,
      passed,
      exitCode: passed ? 0 : 1,
      timedOut: false,
      outputTail: passed ? "ok" : "FAIL test/app.test.ts > answer is 42",
      durationMs: 5,
    };
    return res;
  };
  return Object.assign(runner, { calls });
}

const write = (rel: string, content: string): Step => (req) => {
  mkdirSync(path.dirname(path.join(req.cwd, rel)), { recursive: true });
  writeFileSync(path.join(req.cwd, rel), content);
};

const major: Finding = { severity: "major", category: "correctness", file: "app.ts", line: 1, title: "Wrong answer", detail: "d", suggestion: "use 42" };

function setup(work: Record<string, unknown> = {}): { root: string; config: MandrillConfig } {
  return { root: tempRepo(), config: ConfigSchema.parse({ work }) };
}

describe("compileContext", () => {
  it("includes readable files up front, names large and over-budget ones, and leaves out secrets", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(root, "src/b.ts"), "export const b = 2;\n");
    writeFileSync(path.join(root, "src/big.ts"), "x".repeat(200));
    writeFileSync(path.join(root, "src/.env"), "TOKEN=x\n");
    const guard = new WriteGuard(root, ["src/**"]);
    const out = compileContext(guard, ["src/**", "app.ts"], { maxFileBytes: 100, budgetBytes: 50 });
    expect(out).toContain('<file path="app.ts">\nexport const answer = 41;\n</file>');
    expect(out).toContain('<file path="src/a.ts">');
    expect(out).toContain("not included here (read them as needed): src/b.ts, src/big.ts (0 KB, read in ranges)");
    expect(out).not.toContain("TOKEN");
    expect(out).not.toContain(".env");
    expect(compileContext(guard, ["src/**"], { maxFileBytes: 100, budgetBytes: 0 })).toBeUndefined();
    expect(compileContext(guard, ["nothing/**"], { maxFileBytes: 100, budgetBytes: 1000 })).toBeUndefined();
  });

  it("packs the files named by a more specific glob first", () => {
    const root = tempRepo();
    mkdirSync(path.join(root, "a"));
    writeFileSync(path.join(root, "a/b.ts"), "export const b = 2;\n");
    writeFileSync(path.join(root, "zzz.ts"), "export const z = 3;\n");
    const guard = new WriteGuard(root, ["a/**", "zzz.ts"]);
    const out = compileContext(guard, ["a/**", "zzz.ts"], { maxFileBytes: 100, budgetBytes: 20 });
    expect(out).toContain('<file path="zzz.ts">');
    expect(out).not.toContain('<file path="a/b.ts">');
    expect(out).toContain("a/b.ts");
  });

  it("tells workers how to search a directory without losing a turn", () => {
    expect(CAPUCHIN_SYSTEM_PROMPT).toContain('output_mode "content"');
    expect(MACAQUE_SYSTEM_PROMPT).toContain('output_mode "content"');
  });

  it("goes into the worker's prompt when work.contextBytes is set", async () => {
    const { root, config } = setup({ contextBytes: 10_000 });
    const worker = fakeWorker([write("app.ts", "export const answer = 42;\n")]);
    await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([[]]), command: fakeCommand([]) }, { goal: "g", contextGlobs: ["*.ts"] });
    expect(worker.calls[0]?.prompt).toContain('<context_files>\n<file path="app.ts">\nexport const answer = 41;\n</file>\n</context_files>');
  });
});

describe("run_gates", () => {
  it("runs the gates in order up to the first failure, a limited number of times", async () => {
    const command = fakeCommand([true, false, true, true]);
    const handler = gateRunHandler({ commands: ["lint", "test", "types"], limit: 2, run: (c) => command(c, ".", 1000) });
    const first = await handler();
    expect(command.calls).toEqual(["lint", "test"]);
    expect(first.isError).toBe(false);
    expect(first.text).toMatch(/\$ lint\npassed\n\n\$ test\nexited with 1\. Output \(tail\):\nFAIL/);
    expect(first.text).toContain("(1 run(s) left)");
    expect((await handler()).text).not.toContain("exited");
    expect(await handler()).toMatchObject({ isError: true, text: expect.stringMatching(/No gate runs left/) });
    expect(command.calls).toHaveLength(5);
  });
});

describe("work.format", () => {
  // A real command: upper-cases the files it is given.
  const upper = `node -e 'const fs=require("fs");for(const f of process.argv.slice(1))fs.writeFileSync(f,fs.readFileSync(f,"utf8").toUpperCase())' -- {files}`;

  it("formats only the files the agent changed, before the gates, whatever their names", async () => {
    const { root, config } = setup({ format: [upper], gates: ["grep -q CHANGED app.ts"], review: false });
    const odd = "it's $(touch pwned) x.ts";
    const worker = fakeWorker([(req) => { write("app.ts", "changed\n")(req); write(odd, "odd\n")(req); }]);
    run(root, "commit", "-q", "--allow-empty", "-m", "x");
    writeFileSync(path.join(root, "other.ts"), "other\n");
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([]), command: runCommandGate }, { goal: "g", allowDirty: true });
    expect(record).toMatchObject({ status: "passed", gateFiles: [] });
    expect(record.attempts).toHaveLength(1);
    expect(readFileSync(path.join(root, odd), "utf8")).toBe("ODD\n");
    expect(readFileSync(path.join(root, "other.ts"), "utf8")).toBe("other\n");
    expect(dirtyPaths(root).some((f) => f.includes("pwned") && f !== odd)).toBe(false);
  });

  it("leaves a failing formatter to the gates, and skips it when files were only deleted", async () => {
    const { root, config } = setup({ format: ["false {files}"], review: false });
    const events: string[] = [];
    const agents = (step: Step) => ({ worker: fakeWorker([step]), reviewer: fakeReviewer([]), command: runCommandGate });
    const go = (step: Step) => runWork(mandrillPaths(root), config, agents(step), { goal: "g", allowDirty: true, onEvent: (e) => events.push(e) });
    expect((await go(write("app.ts", "x\n"))).record.status).toBe("passed");
    expect(events.join("\n")).toContain("warning: format command exited with 1");
    events.length = 0;
    expect((await go((req) => void run(req.cwd, "rm", "-qf", "app.ts"))).record.status).toBe("passed");
    expect(events.join("\n")).not.toContain("format");
  });

  it("refuses a formatter that would run on the whole repository", () => {
    expect(ConfigSchema.safeParse({ work: { format: ["npx prettier --write ."] } }).success).toBe(false);
  });
});

describe("runWork", () => {
  it("lets the worker run the command gates when configured, keeping their output out of its changes", async () => {
    const { root, config } = setup({ gates: ["npm test"], agentGateRuns: 1 });
    const command: CommandRunner = async (c, cwd) => {
      writeFileSync(path.join(cwd, "coverage.txt"), String(Math.random()));
      return { type: "command", command: c, passed: true, exitCode: 0, timedOut: false, outputTail: "ok", durationMs: 1 };
    };
    const worker = fakeWorker([
      async (req) => {
        write("app.ts", "export const answer = 42;\n")(req);
        await req.gateRuns!.run("npm test");
      },
    ] as Step[]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([[]]), command }, { goal: "g" });
    expect(worker.calls[0]?.gateRuns).toMatchObject({ commands: ["npm test"], limit: 1 });
    expect(worker.calls[0]?.prompt).toContain("run_gates tool, at most 1 time(s)");
    expect(record.files).toEqual(["app.ts"]);
    expect(record.gateFiles).toEqual(["coverage.txt"]);
    expect(record.status).toBe("passed");

    const off = setup({ gates: ["npm test"] });
    const plain = fakeWorker([write("app.ts", "export const answer = 42;\n")]);
    await runWork(mandrillPaths(off.root), off.config, { worker: plain, reviewer: fakeReviewer([[]]), command: fakeCommand([true]) }, { goal: "g" });
    expect(plain.calls[0]?.gateRuns).toBeUndefined();
    expect(plain.calls[0]?.prompt).not.toContain("run_gates");
  });

  it("keeps a file the agent edited as the agent's when a gate run then rewrites it", async () => {
    const { root, config } = setup({ gates: ["npm test"], agentGateRuns: 1 });
    const command: CommandRunner = async (c, cwd) => {
      writeFileSync(path.join(cwd, "app.ts"), "export const answer = 42; // fixed by the gate\n");
      return { type: "command", command: c, passed: true, exitCode: 0, timedOut: false, outputTail: "ok", durationMs: 1 };
    };
    const worker = fakeWorker([
      async (req) => {
        write("app.ts", "export const answer = 42;\n")(req);
        await req.gateRuns!.run("npm test");
      },
    ] as Step[]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([[]]), command }, { goal: "g" });
    expect(record.status).toBe("passed");
    expect(record.files).toEqual(["app.ts"]);
  });

  it("counts a file the agent edits after a gate run touched it as the agent's", async () => {
    const { root, config } = setup({ gates: ["npm test"], agentGateRuns: 1 });
    const command: CommandRunner = async (c, cwd) => {
      writeFileSync(path.join(cwd, "app.ts"), "// formatted by the gate\n");
      return { type: "command", command: c, passed: true, exitCode: 0, timedOut: false, outputTail: "ok", durationMs: 1 };
    };
    const worker = fakeWorker([
      async (req) => {
        await req.gateRuns!.run("npm test");
        write("app.ts", "export const answer = 42;\n")(req);
      },
    ] as Step[]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([[]]), command }, { goal: "g" });
    expect(record.files).toEqual(["app.ts"]);
  });

  it("passes on the first attempt and saves the run record", async () => {
    const { root, config } = setup({ gates: ["npm test"] });
    const paths = mandrillPaths(root);
    const worker = fakeWorker([write("app.ts", "export const answer = 42;\n")]);
    const reviewer = fakeReviewer([[]]);
    const command = fakeCommand([true]);

    const { record, recordPath } = await runWork(paths, config, { worker, reviewer, command }, { goal: "make the answer 42" });

    expect(record.status).toBe("passed");
    expect(record.attempts.map((a) => a.agent)).toEqual(["capuchin"]);
    expect(record.attempts[0]?.gates.map((g) => [g.type, g.passed])).toEqual([["contract", true], ["command", true], ["review", true]]);
    expect(record.files).toEqual(["app.ts"]);
    expect(record.costUsd).toBeCloseTo(0.15);
    expect(worker.calls[0]?.prompt).toContain("<task>\nmake the answer 42\n</task>");
    expect(worker.calls[0]?.prompt).toContain("- command: npm test (must exit 0)");
    expect(worker.calls[0]).toMatchObject({ largeFileBytes: 32_000, maxRangeLines: 400 });
    // Howler is told what the node was for, so it can check the task's own constraints.
    expect(reviewer.calls[0]?.goal).toBe("make the answer 42");
    expect((JSON.parse(readFileSync(recordPath, "utf8")) as RunRecord).status).toBe("passed");
  });

  it("hands failing command output to Macaque and passes after the repair", async () => {
    const { root, config } = setup({ gates: ["npm test"] });
    const worker = fakeWorker([write("app.ts", "export const answer = 43;\n"), write("app.ts", "export const answer = 42;\n")]);
    const command = fakeCommand([false, true]);
    const reviewer = fakeReviewer([[]]);

    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer, command }, { goal: "make the answer 42" });

    expect(record.status).toBe("passed");
    expect(record.attempts.map((a) => a.agent)).toEqual(["capuchin", "macaque"]);
    // The review gate is skipped while a command gate fails.
    expect(record.attempts[0]?.gates.map((g) => g.type)).toEqual(["contract", "command"]);
    expect(reviewer.calls).toHaveLength(1);
    const repair = worker.calls[1];
    expect(repair?.role).toBe("macaque");
    expect(repair?.prompt).toContain("Repair attempt 1 of 2.");
    expect(repair?.prompt).toContain("FAIL test/app.test.ts > answer is 42");
    expect(repair?.prompt).toContain("+export const answer = 43;");
  });

  it("hands blocking review findings to Macaque", async () => {
    const { root, config } = setup();
    const worker = fakeWorker([write("app.ts", "export const answer = 43;\n"), write("app.ts", "export const answer = 42;\n")]);
    const reviewer = fakeReviewer([[major], []]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer, command: fakeCommand([]) }, { goal: "g" });
    expect(record.status).toBe("passed");
    expect(worker.calls[1]?.prompt).toContain("[major] app.ts:1 Wrong answer");
    expect(worker.calls[1]?.prompt).toContain("Suggested fix: use 42");
  });

  it("does not block on a finding in a file outside the task's writes, which no repair could touch", async () => {
    const { root, config } = setup();
    const worker = fakeWorker([write("app.ts", "export const answer = 42;\n")]);
    const elsewhere: Finding = { ...major, file: "README.md", title: "README still describes the old behavior" };
    const events: string[] = [];
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([[elsewhere]]), command: fakeCommand([]) }, {
      goal: "g",
      writes: ["app.ts"],
      onEvent: (e) => events.push(e),
    });
    expect(record.status).toBe("passed");
    expect(worker.calls).toHaveLength(1); // no Macaque
    expect(events).toContain("Howler: 1 finding(s) in files outside this task's writes, left to the rest of the plan");
    const review = record.attempts[0]!.gates.find((g) => g.type === "review");
    expect(review).toMatchObject({ passed: true, blocking: [] });
    expect((review as { reportPath: string }).reportPath).toMatch(/^\.mandrill\/reviews\//);
  });

  it("stops after maxRepairs", async () => {
    const { root, config } = setup({ gates: ["npm test"], maxRepairs: 1 });
    const worker = fakeWorker([write("app.ts", "a\n"), write("app.ts", "b\n")]);
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      { worker, reviewer: fakeReviewer([]), command: fakeCommand([false, false]) },
      { goal: "g" },
    );
    expect(record.status).toBe("failed");
    expect(record.reason).toMatch(/after 1 repair attempt/);
    expect(worker.calls).toHaveLength(2);
  });

  it("fails without repair when the changes break the writes contract", async () => {
    const { root, config } = setup();
    // A worker that bypasses the permission callback; the post-run contract gate still catches it.
    const worker = fakeWorker([write("app.ts", "changed\n")]);
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      { worker, reviewer: fakeReviewer([]), command: fakeCommand([]) },
      { goal: "g", writes: ["src/**"] },
    );
    expect(record.status).toBe("failed");
    expect(record.reason).toMatch(/writes contract/);
    expect(worker.calls).toHaveLength(1);
    expect(record.attempts[0]?.gates[0]).toMatchObject({ type: "contract", passed: false });
  });

  it("fails when the worker changes nothing", async () => {
    const { root, config } = setup();
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      { worker: fakeWorker([]), reviewer: fakeReviewer([]), command: fakeCommand([]) },
      { goal: "g" },
    );
    expect(record).toMatchObject({ status: "failed", reason: "Capuchin made no changes." });
  });

  it("refuses a dirty tree unless allowed, and then ignores the existing changes", async () => {
    const { root, config } = setup();
    writeFileSync(path.join(root, "mine.ts"), "user work in progress\n");
    const agents = () => ({ worker: fakeWorker([write("app.ts", "x\n")]), reviewer: fakeReviewer([[]]), command: fakeCommand([]) });

    await expect(runWork(mandrillPaths(root), config, agents(), { goal: "g" })).rejects.toThrow(WorkInputError);

    const { record } = await runWork(mandrillPaths(root), config, agents(), { goal: "g", writes: ["app.ts"], allowDirty: true });
    expect(record.status).toBe("passed"); // mine.ts is outside writes but predates the run
    expect(record.files).toEqual(["app.ts"]);
  });

  it("skips the review gate when disabled", async () => {
    const { root, config } = setup();
    const reviewer = fakeReviewer([]);
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      { worker: fakeWorker([write("app.ts", "x\n")]), reviewer, command: fakeCommand([]) },
      { goal: "g", review: false },
    );
    expect(record.status).toBe("passed");
    expect(reviewer.calls).toHaveLength(0);
  });

  it("records an agent error and rethrows it", async () => {
    const { root, config } = setup();
    const paths = mandrillPaths(root);
    const worker: WorkerRunner = async () => {
      throw new Error("model unavailable");
    };
    await expect(runWork(paths, config, { worker, reviewer: fakeReviewer([]), command: fakeCommand([]) }, { goal: "g" })).rejects.toThrow(
      "model unavailable",
    );
    const [id] = (await import("node:fs")).readdirSync(paths.graphs);
    const saved = JSON.parse(readFileSync(path.join(paths.graphs, id as string, "run.json"), "utf8")) as RunRecord;
    expect(saved).toMatchObject({ status: "error", reason: "model unavailable" });
  });

  it("fails the run, without repair, when the review gate cannot run", async () => {
    const { root } = setup();
    const config = ConfigSchema.parse({ review: { maxDiffBytes: 10 } });
    const worker = fakeWorker([write("app.ts", "export const answer = 'a much longer answer';\n")]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([]), command: fakeCommand([]) }, { goal: "g" });
    expect(record.status).toBe("failed");
    expect(record.reason).toMatch(/review gate could not run.*maxDiffBytes/);
    expect(worker.calls).toHaveLength(1);
  });

  it("uses config work.review when the caller does not decide", async () => {
    const { root } = setup();
    const reviewer = fakeReviewer([]);
    const config = ConfigSchema.parse({ work: { review: false } });
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      { worker: fakeWorker([write("app.ts", "x\n")]), reviewer, command: fakeCommand([]) },
      { goal: "g", review: undefined },
    );
    expect(record.status).toBe("passed");
    expect(reviewer.calls).toHaveLength(0);
  });

  it("does not blame the agent for files written by gate commands", async () => {
    const { root, config } = setup({ gates: ["npm test"], maxRepairs: 1 });
    const worker = fakeWorker([write("src/app.ts", "a\n"), write("src/app.ts", "b\n")]);
    const reviewer = fakeReviewer([[]]);
    let call = 0;
    // A gate that rewrites a lockfile outside `writes`, failing the first time.
    const command: CommandRunner = async (cmd, cwd) => {
      call++;
      writeFileSync(path.join(cwd, "package-lock.json"), `{"run": ${call}}\n`);
      return { type: "command", command: cmd, passed: call > 1, exitCode: call > 1 ? 0 : 1, timedOut: false, outputTail: "", durationMs: 1 };
    };
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer, command }, { goal: "g", writes: ["src/**"] });
    expect(record.status).toBe("passed");
    expect(record.files).toEqual(["src/app.ts"]);
    expect(record.gateFiles).toEqual(["package-lock.json"]);
    expect(record.attempts.map((a) => a.changed)).toEqual([["src/app.ts"], ["src/app.ts"]]);
    // Howler reviews only the agents' files.
    expect(reviewer.calls[0]?.files).toEqual(["src/app.ts"]);
    expect(reviewer.calls[0]?.diff).not.toContain("package-lock.json");
  });

  it("ends as cancelled when interrupted during a gate", async () => {
    const { root, config } = setup({ gates: ["npm test"] });
    const ac = new AbortController();
    const command: CommandRunner = async (cmd) => {
      ac.abort();
      return { type: "command", command: cmd, passed: false, exitCode: null, timedOut: false, outputTail: "", durationMs: 1 };
    };
    const worker = fakeWorker([write("app.ts", "x\n")]);
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([]), command }, { goal: "g", signal: ac.signal });
    expect(record).toMatchObject({ status: "cancelled", reason: "Interrupted." });
    expect(worker.calls).toHaveLength(1);
  });

  it("ends as cancelled when the agent is interrupted", async () => {
    const { root, config } = setup();
    const ac = new AbortController();
    const worker: WorkerRunner = async () => {
      ac.abort();
      throw new Error("aborted by user");
    };
    const { record } = await runWork(mandrillPaths(root), config, { worker, reviewer: fakeReviewer([]), command: fakeCommand([]) }, { goal: "g", signal: ac.signal });
    expect(record.status).toBe("cancelled");
  });

  it("rejects an empty goal", async () => {
    const { root, config } = setup();
    await expect(
      runWork(mandrillPaths(root), config, { worker: fakeWorker([]), reviewer: fakeReviewer([]), command: fakeCommand([]) }, { goal: "  " }),
    ).rejects.toThrow(WorkInputError);
  });
});

describe("renderRun", () => {
  it("shows attempts, gates and the outcome", async () => {
    const { root, config } = setup({ gates: ["npm test"] });
    const { record } = await runWork(
      mandrillPaths(root),
      config,
      {
        worker: fakeWorker([write("app.ts", "a\n"), write("app.ts", "b\n")]),
        reviewer: fakeReviewer([[]]),
        command: fakeCommand([false, true]),
      },
      { goal: "fix it" },
    );
    const text = renderRun(record, "rec.json", false);
    expect(text).toContain("Task: fix it");
    expect(text).toContain("Macaque (repair 1)");
    expect(text).toContain("FAIL  npm test (exit 1)");
    expect(text).toContain("Passed: all gates green.");
    expect(text).not.toContain("worth a look");
  });

  it("lists the last review's findings that did not block, also a major one outside the task's writes", async () => {
    const { root, config } = setup();
    const paths = mandrillPaths(root);
    const minor: Finding = { ...major, severity: "minor", title: "Odd name" };
    const elsewhere: Finding = { ...major, file: "README.md", title: "README is outdated" };
    const go = (findings: Finding[][], maxRepairs: number) =>
      runWork(paths, config, { worker: fakeWorker([write("app.ts", "a\n"), write("app.ts", "b\n")]), reviewer: fakeReviewer(findings), command: fakeCommand([]) }, { goal: "g", writes: ["app.ts"], allowDirty: true, maxRepairs });

    const { record } = await go([[major, minor], [minor, elsewhere]], 1);
    const text = renderRun(record, "rec.json", false, runPoints(paths, record));
    expect(text).toContain("Not blocking, worth a look:\n  - [Howler, major] README.md:1 README is outdated\n  - [Howler, minor] app.ts:1 Odd name\n\nPassed:");
    expect(text).not.toContain("Wrong answer"); // repaired

    run(root, "checkout", "--", ".");
    const failed = (await go([[major, minor]], 0)).record;
    expect(failed.status).toBe("failed");
    expect(runPoints(paths, failed)).toEqual([]);
  });
});
