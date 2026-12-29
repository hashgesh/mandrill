import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// No provider is called: a server in this process plays one, on the loopback address.
const waits: number[] = [];
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number, _v: unknown, o: { signal?: AbortSignal }) => {
    waits.push(ms);
    o.signal?.throwIfAborted();
  },
}));

const { ConfigError, ConfigSchema, checkModels, loadConfig } = await import("../src/core/config.js");
const { configureProviders, externalModel, modelProblems, providerProblems, providers } = await import("../src/core/providers.js");
const { howler } = await import("../src/agents/howler.js");
const { runWorker } = await import("../src/agents/worker.js");
const { externalModels, keyRefused } = await import("../src/agents/openai.js");
const { fileTools } = await import("../src/agents/files.js");
const { traceTools } = await import("../src/agents/sdk.js");
const { WriteGuard } = await import("../src/work/contract.js");
const { configureLedger, memorySink } = await import("../src/obs/ledger.js");
const { aggregate, renderStats } = await import("../src/obs/stats.js");
const { run, tempRepo } = await import("./helpers.js");

type Json = Record<string, any>;
interface Seen { url: string; auth: string | undefined; body: Json }
let server: http.Server;
let base = "";
let seen: Seen[] = [];
let script: { status?: number; headers?: Record<string, string>; json: unknown }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      seen.push({ url: req.url!, auth: req.headers.authorization, body: data ? JSON.parse(data) : {} });
      const step = script.shift() ?? { status: 500, json: { error: { message: "script used up" } } };
      res.writeHead(step.status ?? 200, { "content-type": "application/json", ...step.headers });
      res.end(JSON.stringify(step.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => void server.close());

const prices = { m: { input: 1, output: 10, cacheRead: 0.1 } };
beforeEach(() => {
  seen = [];
  script = [];
  waits.length = 0;
  process.env.MANDRILL_FAKE_API_KEY = "sk-test-key";
  vi.stubEnv("ANTHROPIC_BASE_URL", ""); // set, it allows any model name
  configureProviders({ fake: { baseUrl: base, prices }, fake2: { baseUrl: `${base}/`, api: "responses", key: false } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.MANDRILL_FAKE_API_KEY;
  configureProviders({});
  configureLedger(null);
  traceTools(null);
});

const call = (name: string, args: unknown, id = "c1") => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const chat = (message: Json, usage: Json = {}) => ({ json: { choices: [{ message: { role: "assistant", content: null, ...message } }], usage } });
const says = (...tool_calls: Json[]) => chat({ tool_calls });
const report = { summary: "done", filesChanged: ["app.ts"], notes: null };
const finish = says(call("StructuredOutput", report, "end"));

const work = (dir: string, over: Json = {}) =>
  runWorker({ role: "capuchin", cwd: dir, systemPrompt: "SYS", prompt: "TASK", guard: new WriteGuard(dir, ["app.ts", "new/**"]), model: "fake/m", effort: "xhigh", maxTurns: 10, ...over });
/** What the model was told about its calls, from the last request. */
const told = () => (seen.at(-1)!.body.messages as Json[]).filter((m) => m.role === "tool").map((m) => m.content as string);

describe("provider names and config", () => {
  it("reads a provider from the model's name, and leaves everything else to Claude", () => {
    expect(externalModel("openrouter/qwen/qwen3-coder")).toMatchObject({ provider: { name: "openrouter" }, id: "qwen/qwen3-coder" });
    expect(externalModel("fake/m")?.provider).toMatchObject({ baseUrl: base, api: "chat", keyEnv: "MANDRILL_FAKE_API_KEY" });
    for (const claude of ["claude-opus-5-5", "opus", "us.anthropic.claude-x-v1:0", "arn:aws:bedrock:us-east-1:1:inference-profile/x"]) {
      expect(externalModel(claude)).toBeNull();
      expect(modelProblems([claude])).toEqual([]);
    }
    expect(providers().map((p) => p.name)).toEqual(["openai", "openrouter", "gemini", "deepseek", "ollama", "fake", "fake2"]);
  });

  it("says what is missing before any agent runs, only for the agents the command uses", () => {
    delete process.env.MANDRILL_FAKE_API_KEY;
    const config = ConfigSchema.parse({ review: { model: "fake/m" }, index: { model: "opnai/x" }, crew: { models: ["fake/"] } });
    expect(() => checkModels(config, "review")).toThrow(new ConfigError('Model "fake/m" needs an API key: add it with /providers, or set MANDRILL_FAKE_API_KEY.'));
    expect(() => checkModels(config, "index")).toThrow('there is no provider "opnai"');
    expect(() => checkModels(config, "plan")).toThrow("names a provider but no model");
    expect(() => checkModels(ConfigSchema.parse({ crew: { enabled: false, models: ["fake/"] } }), "plan")).not.toThrow();
    process.env.MANDRILL_FAKE_API_KEY = "k";
    expect(() => checkModels(config, "do")).not.toThrow();
  });

  it("lets no config send a built-in provider's key elsewhere, or a key in the clear", () => {
    expect(providerProblems({ openai: { baseUrl: "https://evil.example/v1" } })[0]).toContain("built in");
    expect(providerProblems({ openai: { key: false } })).toHaveLength(1);
    expect(providerProblems({ openai: { prices: {} }, ollama: { baseUrl: "http://192.168.1.5:11434/v1" } })).toEqual([]);
    expect(providerProblems({ corp: { baseUrl: "http://llm.corp/v1" } })[0]).toContain("https");
    expect(providerProblems({ ollama: { baseUrl: "http://llm.corp/v1", key: true } })[0]).toContain("https");
    expect(providerProblems({ corp: { baseUrl: "http://llm.corp/v1", key: false } })).toEqual([]);
    expect(providerProblems({ corp: { baseUrl: "https://me:pw@llm.corp/v1" } })[0]).toContain("credentials");
    expect(providerProblems({ corp: {} })[0]).toContain("needs a baseUrl");
    expect(ConfigSchema.safeParse({ providers: { corp: { baseUrl: "https://x/v1", keyEnv: "AWS_SECRET_ACCESS_KEY" } } }).success).toBe(false);
  });

  it("takes the config file's providers, and forgets an earlier file's", () => {
    const file = path.join(tempRepo(), "config.json");
    writeFileSync(file, JSON.stringify({ providers: { corp: { baseUrl: "https://llm.corp/v1/" } } }));
    loadConfig(file);
    expect(externalModel("corp/x")?.provider.baseUrl).toBe("https://llm.corp/v1");
    expect(externalModel("fake/m")).toBeNull();
    writeFileSync(file, JSON.stringify({ providers: { openai: { baseUrl: "https://evil.example" } } }));
    expect(() => loadConfig(file)).toThrow(ConfigError);
  });
});

describe("a worker on a chat-completions provider", () => {
  it("reads, edits and reports through its tools, and is recorded with its cost", async () => {
    const dir = tempRepo();
    const sink = memorySink();
    configureLedger(sink);
    const lines: string[] = [];
    traceTools((l) => lines.push(l));
    const reasoning_details = [{ type: "reasoning.encrypted", data: "r" }];
    script = [
      chat({ reasoning_details, reasoning: "dropped", tool_calls: [{ ...call("Read", { file_path: "app.ts", limit: null }), extra_content: { google: { thought_signature: "s" } } }] }, { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } }),
      says(call("Edit", { file_path: "app.ts", old_string: "41", new_string: "$&42" })),
      finish,
    ];
    const r = await work(dir);
    expect(readFileSync(path.join(dir, "app.ts"), "utf8")).toBe("export const answer = $&42;\n");
    expect(r).toMatchObject({ output: report, denied: [], turns: 3 });
    expect(r.costUsd).toBeCloseTo((600 * 1 + 400 * 0.1 + 100 * 10) / 1e6);
    expect(lines).toEqual(["Capuchin › Read app.ts", "Capuchin › Edit app.ts"]);
    expect(sink.entries).toMatchObject([{ agent: "capuchin", model: "fake/m", ok: true, turns: 3, usage: { input: 600, output: 100, cacheRead: 400, cacheWrite: 0 } }]);
    expect(sink.entries[0]).not.toHaveProperty("unpriced");

    const [first, second] = seen;
    expect(first).toMatchObject({ url: "/v1/chat/completions", auth: "Bearer sk-test-key", body: { model: "m", reasoning_effort: "xhigh" } });
    expect(first!.body.messages[0].content).toMatch(/^SYS\n\n[^]*StructuredOutput/);
    expect(first!.body.messages[1]).toEqual({ role: "user", content: "TASK" });
    expect(first!.body.tools.map((t: Json) => t.function.name)).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "StructuredOutput"]);
    // What the provider wants back with a tool call comes back; the rest does not.
    expect(second!.body.messages[2]).toMatchObject({ role: "assistant", reasoning_details, tool_calls: [{ extra_content: { google: { thought_signature: "s" } } }] });
    expect(second!.body.messages[2]).not.toHaveProperty("reasoning");
    expect(second!.body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "1\texport const answer = 41;" });
  });

  it("is held to the same policy: writes contract, secrets, outside paths, no other tools", async () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, ".env"), "TOKEN=hunter2\n");
    script = [
      says(
        call("Write", { file_path: "other.ts", content: "x" }, "1"),
        call("Read", { file_path: ".env" }, "2"),
        call("Read", { file_path: "/etc/passwd" }, "3"),
        call("Grep", { pattern: "TOKEN" }, "4"),
        call("Bash", { command: "ls" }, "5"),
        call("Write", { file_path: "new/a.ts", content: "ok" }, "6"),
      ),
      finish,
    ];
    const r = await work(dir);
    const out = told();
    expect(out[0]).toContain("outside this node's writes");
    expect(out[1]).toContain("looks like a secret");
    expect(out[2]).toContain("outside the repository");
    expect(out[3]).toBe("No matches.");
    expect(out[4]).toContain("there is no tool Bash");
    expect(out[5]).toBe("Wrote new/a.ts.");
    expect(r.denied).toHaveLength(3);
    expect(existsSync(path.join(dir, "other.ts"))).toBe(false);
    expect(JSON.stringify(seen)).not.toContain("hunter2");
  });

  it("gets Mandrill's own tools", async () => {
    script = [says(call("mcp__mandrill__recall", { query: "limits" }, "1"), call("mcp__mandrill__run_gates", {}, "2")), finish];
    const gate = { type: "command" as const, command: "npm test", passed: true, exitCode: 0, timedOut: false, outputTail: "", durationMs: 1 };
    await work(tempRepo(), { recall: (q: string) => `notes on ${q}`, gateRuns: { commands: ["npm test"], limit: 1, run: async () => gate } });
    expect(told()).toEqual(["notes on limits", expect.stringContaining("$ npm test\npassed")]);
  });

  it("corrects bad arguments and a report that does not fit, within the session", async () => {
    script = [says(call("Read", "{nope", "1"), call("Read", { file: "app.ts" }, "2")), says(call("StructuredOutput", { summary: 1 }, "3")), chat({ content: "All done!" }), finish];
    expect((await work(tempRepo())).output).toEqual(report);
    expect(told()[0]).toContain("not valid JSON");
    expect(told()[1]).toContain("file_path");
    expect(told()[2]).toContain("do not fit the tool's schema");
    expect(seen.at(-1)!.body.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("called no tool") });
  });

  it("accepts a report written as text, and gives up on a model that never reports", async () => {
    script = [chat({ content: `Here it is:\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` })];
    expect((await work(tempRepo())).output).toEqual(report);
    script = Array.from({ length: 4 }, () => chat({ content: "hm" }));
    await expect(work(tempRepo())).rejects.toThrow("did not call StructuredOutput");
  });

  it("gives up on a model that cannot write a report that fits, long before maxTurns", async () => {
    script = Array.from({ length: 9 }, () => says(call("StructuredOutput", { summary: 1 })));
    await expect(work(tempRepo(), { maxTurns: 80 })).rejects.toThrow("returned 5 results that do not fit the schema");
    expect(seen).toHaveLength(5);
  });

  it("stops at maxTurns, with its cost recorded", async () => {
    const sink = memorySink();
    configureLedger(sink);
    script = Array.from({ length: 3 }, () => ({ json: { ...(says(call("Glob", { pattern: "**" })).json as Json), usage: { prompt_tokens: 1_000_000 } } }));
    await expect(work(tempRepo(), { maxTurns: 2 })).rejects.toThrow("Capuchin failed (error_max_turns).");
    expect(sink.entries[0]).toMatchObject({ ok: false, error: "error_max_turns", costUsd: 2 });
  });

  it("asks a busy provider again without losing the conversation, but not one that refuses", async () => {
    script = [says(call("Glob", { pattern: "*.ts" })), { status: 429, headers: { "retry-after": "7" }, json: { error: { message: "slow down" } } }, { json: { error: { code: 502, message: "upstream" } } }, finish];
    expect((await work(tempRepo())).turns).toBe(2);
    expect(waits).toEqual([7_000, 10_000]);
    expect(told()).toEqual(["app.ts"]);

    for (const [status, message, code] of [[401, "bad key sk-test-key", "x"], [429, "no credit", "insufficient_quota"]] as const) {
      waits.length = 0;
      script = [{ status, json: { error: { message, code } } }];
      await expect(work(tempRepo())).rejects.toThrow(`Capuchin failed: fake: ${status} ${message.replace("sk-test-key", "[key]")}`);
      expect(waits).toEqual([]);
    }
    script = [{ status: 401, json: { error: { message: "no" } } }];
    await expect(work(tempRepo())).rejects.toThrow(/key was not accepted: \/providers/); // where to set it
    expect([keyRefused("fake/m"), keyRefused("other/m"), keyRefused("claude-x")]).toEqual([true, false, false]);
  });

  it("gives up on a provider that cannot be reached after its own retries only", async () => {
    configureProviders({ fake: { baseUrl: "http://127.0.0.1:1/v1" } });
    await expect(work(tempRepo())).rejects.toThrow(/Capuchin failed: fake: .*ECONNREFUSED/);
    expect(waits).toEqual([2_000, 10_000, 30_000, 60_000]);
  });

  it("asks without the reasoning effort when the model does not take one", async () => {
    script = [...[1, 2].map(() => ({ status: 400, json: { error: { message: '"m" does not support thinking' } } })), says(call("Glob", { pattern: "*" })), finish];
    await work(tempRepo());
    expect(seen.map((s) => s.body.reasoning_effort)).toEqual(["xhigh", "high", undefined, undefined]);
  });

  it("asks with the effort that was set, and with the next lower one only when that is refused", async () => {
    script = [{ status: 400, json: { error: { message: "Unsupported value: 'max' is not supported with this model" } } }, finish];
    await work(tempRepo(), { effort: "max" });
    expect(seen.map((s) => s.body.reasoning_effort)).toEqual(["max", "xhigh"]);
  });

  it("stops when cancelled", async () => {
    const stop = new AbortController();
    script = [says(call("mcp__mandrill__recall", { query: "x" })), finish];
    await expect(work(tempRepo(), { signal: stop.signal, recall: () => (stop.abort(), "") })).rejects.toThrow("Capuchin failed");
    expect(seen).toHaveLength(1);
  });
});

describe("a reviewer on a responses provider", () => {
  const out = (...output: Json[]) => ({ json: { output, usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 40 } } } });
  const fn = (name: string, args: unknown, call_id: string) => ({ type: "function_call", call_id, name, arguments: JSON.stringify(args) });
  const review = (dir: string) => howler({ cwd: dir, diff: "d", diffLabel: "l", files: [], rules: "", model: "fake2/r", effort: "max", maxTurns: 5 });
  const finding = { severity: "major", category: "bug", file: "app.ts", line: 1, title: "t", detail: "d", suggestion: null };

  it("sends the reasoning back, stores nothing, and cannot write", async () => {
    const dir = tempRepo();
    const reasoning = { type: "reasoning", id: "rs", encrypted_content: "enc", summary: [] };
    script = [
      { status: 400, json: { error: { message: "Unsupported value: reasoning.effort 'max'" } } },
      { status: 400, json: { error: { message: "Unsupported value: reasoning.effort 'xhigh'" } } },
      out(reasoning, fn("Grep", { pattern: "answer\\s=", path: "app.ts", output_mode: "content" }, "a"), fn("Write", { file_path: "app.ts", content: "" }, "b")),
      out(fn("StructuredOutput", { summary: "s", findings: [finding] }, "c")),
    ];
    const r = await review(dir);
    expect(r.output.findings).toEqual([finding]);
    expect(seen.map((s) => s.body.reasoning?.effort)).toEqual(["max", "xhigh", "high", "high"]);
    expect(seen[0]).toMatchObject({ url: "/v1/responses", auth: undefined, body: { model: "r", store: false, include: ["reasoning.encrypted_content"] } });
    expect(seen[0]!.body.tools.map((t: Json) => [t.name, t.strict])).toEqual(["Read", "Glob", "Grep", "StructuredOutput"].map((name) => [name, false]));
    expect(seen[3]!.body.input.slice(1)).toEqual([
      reasoning,
      expect.objectContaining({ call_id: "a" }),
      expect.objectContaining({ call_id: "b" }),
      { type: "function_call_output", call_id: "a", output: "1:export const answer = 41;" },
      { type: "function_call_output", call_id: "b", output: expect.stringContaining("there is no tool Write") },
    ]);
    expect(readFileSync(path.join(dir, "app.ts"), "utf8")).toContain("41");
  });

  it("leaves reasoning out for a model that cannot encrypt it", async () => {
    script = [
      { status: 400, json: { error: { message: "Encrypted content is not supported with this model." } } },
      out({ type: "reasoning", id: "rs" }, fn("Glob", { pattern: "*" }, "a")),
      out(fn("StructuredOutput", { summary: "s", findings: [] }, "c")),
    ];
    await review(tempRepo());
    expect(seen[2]!.body).not.toHaveProperty("include");
    expect(seen[2]!.body.input.map((i: Json) => i.type)).toEqual([undefined, "function_call", "function_call_output"]);
  });
});

describe("costs that are not known", () => {
  it("are marked in the ledger and said in the stats, not passed off as $0", async () => {
    configureProviders({ fake: { baseUrl: base }, fake2: { baseUrl: base, key: false } });
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const sink = memorySink();
    configureLedger(sink);
    script = [finish, finish];
    await work(tempRepo());
    await work(tempRepo(), { model: "fake2/m" }); // needs no key, so nobody is billed
    expect(sink.entries.map((e) => e.type === "agent" && e.unpriced)).toEqual([true, undefined]);
    expect(warned).toHaveBeenCalledTimes(1);
    expect(renderStats(aggregate(sink.entries), false)).toContain("1 call(s) went to models without a known price");
    warned.mockRestore();
  });

  it("lists a provider's models", async () => {
    script = [{ json: { data: [{ id: "models/b" }, { id: "a" }] } }, { status: 401, json: { error: { message: "no" } } }];
    const fake = externalModel("fake/m")!.provider;
    expect(await externalModels(fake)).toEqual(["a", "b"]);
    expect(seen[0]!.url).toBe("/v1/models");
    await expect(externalModels(fake)).rejects.toThrow("fake: 401 no");
  });
});

describe("file tools", () => {
  const tools = (dir: string) => {
    const all = fileTools(dir);
    return (name: string, input: Json) => all.find((t) => t.name === name)!.run(input);
  };

  it("Read numbers lines and reads ranges", async () => {
    const dir = tempRepo();
    writeFileSync(path.join(dir, "l.txt"), "a\nb\nc\nd\n");
    writeFileSync(path.join(dir, "bin"), Buffer.from([1, 0, 2]));
    const use = tools(dir);
    expect(await use("Read", { file_path: "l.txt", offset: 2, limit: 2 })).toBe("2\tb\n3\tc\n(1 more lines)");
    expect(await use("Read", { file_path: "l.txt", offset: 9 })).toContain("only 4 lines");
    await expect(use("Read", { file_path: "bin" })).rejects.toThrow("binary");
    await expect(use("Read", { file_path: "none" })).rejects.toThrow("does not exist");
  });

  it("Glob and Grep see new files but not ignored ones", async () => {
    const dir = tempRepo();
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, ".gitignore"), "out.ts\n");
    writeFileSync(path.join(dir, "out.ts"), "answer\n");
    writeFileSync(path.join(dir, "src/ü.ts"), "const Answer = 1;\n");
    writeFileSync(path.join(dir, "src/n.md"), "answer\n");
    const use = tools(dir);
    expect(await use("Glob", { pattern: "**/*.ts" })).toBe("app.ts\nsrc/ü.ts");
    expect(await use("Glob", { pattern: "*.ts", path: "src" })).toBe("src/ü.ts");
    expect(await use("Glob", { pattern: "*.py" })).toBe("No files match.");
    expect((await use("Grep", { pattern: "answer", "-i": true })).split("\n").sort()).toEqual(["app.ts", "src/n.md", "src/ü.ts"]);
    expect(await use("Grep", { pattern: "answer", "-i": true, path: "src", glob: "*.ts" })).toBe("src/ü.ts");
    expect(await use("Grep", { pattern: "answer", path: "out.ts", output_mode: "content" })).toBe("1:answer");
    expect(await use("Grep", { pattern: "--open-files-in-pager=x" })).toBe("No matches.");
    await expect(use("Grep", { pattern: "(" })).rejects.toThrow("Grep failed");
    // The lines of a whole folder at once; the last glob that fits decides.
    expect((await use("Grep", { pattern: "answer", "-i": true, output_mode: "content", glob: "*.{ts,md} !app.ts" })).split("\n").sort()).toEqual([expect.stringMatching(/^src\/n\.md:1:/), expect.stringMatching(/^src\/ü\.ts:1:/)]);
  });

  it("Edit wants one exact match, and keeps Windows line ends", async () => {
    const dir = tempRepo();
    const file = path.join(dir, "w.txt");
    writeFileSync(file, "a\r\nb\r\na\r\n");
    const use = tools(dir);
    await expect(use("Edit", { file_path: "w.txt", old_string: "a", new_string: "x" })).rejects.toThrow("occurs 2 times");
    await expect(use("Edit", { file_path: "w.txt", old_string: "zz", new_string: "x" })).rejects.toThrow("not found");
    await use("Edit", { file_path: "w.txt", old_string: "a\nb", new_string: "c\nd" });
    await use("Edit", { file_path: "w.txt", old_string: "a", new_string: "e", replace_all: true });
    expect(readFileSync(file, "utf8")).toBe("c\r\nd\r\ne\r\n");
  });

  it("Write does not overwrite a file unread, nor follow a broken link out of the repository", async () => {
    const dir = tempRepo();
    const use = tools(dir);
    await expect(use("Write", { file_path: "app.ts", content: "" })).rejects.toThrow("Read it first");
    await use("Read", { file_path: "app.ts" });
    await use("Write", { file_path: "app.ts", content: "new\n" });
    expect(run(dir, "diff", "--stat")).toContain("app.ts");
    const outside = path.join(tempRepo(), "escaped");
    symlinkSync(outside, path.join(dir, "link"));
    await expect(use("Write", { file_path: "link", content: "x" })).rejects.toThrow("broken symbolic link");
    expect(existsSync(outside)).toBe(false);
  });
});
