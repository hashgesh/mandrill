import type { Asked } from "../src/tui/commands.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// No model is called: a server in this process plays a provider, and speaks as it is written.
vi.mock("node:timers/promises", () => ({ setTimeout: async (_ms: number, _v: unknown, o: { signal?: AbortSignal }) => o.signal?.throwIfAborted() }));

const { talkWith } = await import("../src/agents/talk.js");
const { callsFile, loadChat, undoTurn } = await import("../src/chat/store.js");
const { crewTools } = await import("../src/chat/tools.js");
const { fileList, instructions, runTurn } = await import("../src/chat/turn.js");
const { ConfigSchema } = await import("../src/core/config.js");
const { CHECKOUT, holderOf, takeLock } = await import("../src/core/lock.js");
const { mandrillPaths } = await import("../src/core/paths.js");
const { configureProviders } = await import("../src/core/providers.js");
const { runCommandGate } = await import("../src/work/gates.js");
const { permissions } = await import("../src/work/shell.js");
const { run, tempRepo } = await import("./helpers.js");
type ChatEvent = import("../src/chat/events.js").ChatEvent;
type TurnAsked = import("../src/chat/events.js").TurnAsked;

type Json = Record<string, any>;
/** Events to stream, a whole reply, an error, or a stream that breaks off after its events. */
type Step = { events?: Json[]; cut?: true; json?: Json; status?: number; hold?: () => void };
let server: http.Server;
let seen: Json[] = [];
let script: Step[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      seen.push(JSON.parse(data));
      const step = script.shift() ?? { status: 400, json: { error: { message: "script used up" } } };
      if (!step.events) {
        res.writeHead(step.status ?? 200, { "content-type": "application/json" });
        return res.end(JSON.stringify(step.json));
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const all = Buffer.from(step.events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + (step.cut || step.hold ? "" : "data: [DONE]\n\n"));
      // In pieces that fall within lines and letters, as a network does it.
      for (let i = 0; i < all.length; i += 7) res.write(all.subarray(i, i + 7));
      if (step.hold) step.hold();
      else if (step.cut) setTimeout(() => res.destroy(), 20);
      else res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  configureProviders({ fake: { baseUrl: base, key: false }, resp: { baseUrl: base, api: "responses", key: false } });
});
afterAll(() => {
  configureProviders({});
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  script = [];
});
afterEach(() => vi.unstubAllEnvs());

const delta = (d: Json, finish?: string) => ({ choices: [{ delta: d, finish_reason: finish ?? null }] });
const says = (text: string): Step => ({ events: [...text.match(/\S+\s*/g)!.map((w) => delta({ content: w })), delta({}, "stop"), { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }] });
const calls = (...all: [string, Json][]): Step => ({
  events: [
    ...all.flatMap(([name, input], index) => {
      const args = JSON.stringify(input);
      return [delta({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name, arguments: "" } }] }), delta({ tool_calls: [{ index, function: { arguments: args.slice(0, 9) } }] }), delta({ tool_calls: [{ index, function: { arguments: args.slice(9) } }] })];
    }),
    delta({}, "tool_calls"),
  ],
});

function setup(over: Json = {}, model = "fake/m") {
  const root = tempRepo();
  const paths = mandrillPaths(root);
  const events: ChatEvent[] = [];
  const typed: string[] = [];
  const cli = vi.fn(async (_args: string[]): Promise<{ code: number | null; stdout: string; said: string }> => ({ code: 0, stdout: "crew report", said: "" }));
  const config = ConfigSchema.parse({ model, ...over });
  const turn = (asked: string | Partial<TurnAsked>, o: { signal?: AbortSignal; ask?: (a: Asked) => Promise<string[]>; onTell?: (e: ChatEvent) => void } = {}) =>
    runTurn(
      paths, config,
      {
        talk: talkWith, command: runCommandGate, permissions: permissions(root, async () => ({ allow: true })), cli, ask: o.ask ?? null,
        tell: (e) => void (events.push(e), o.onTell?.(e)),
        heard: () => typed.splice(0),
      },
      { text: "", talk: "", since: "", ...(typeof asked === "string" ? { text: asked } : asked) },
      { session: "s", signal: o.signal },
    );
  const of = (kind: ChatEvent["kind"]) => events.filter((e) => e.kind === kind) as Json[];
  return { root, paths, events, typed, cli, turn, of, read: (f: string) => readFileSync(path.join(root, f), "utf8") };
}
/** The roles and texts of what the model was last sent, without the system prompt. */
/** Without the list of files, which has a test of its own. */
const sent = (i = -1) => (seen.at(i)!.messages as Json[]).slice(1).map((m) => `${m.role}: ${m.content ?? JSON.stringify(m.tool_calls.map((c: Json) => c.function.name))}`.replace(/<files>[^]*?<\/files>\n\n/, ""));

describe("a reply as it is written", () => {
  it("shows each piece as it comes, and puts text, calls and tokens together", async () => {
    const t = setup();
    script = [{ events: [delta({ role: "assistant", content: "Bir " }), delta({ content: "göz atıyorum ✓" }), ...calls(["Read", { file_path: "app.ts" }]).events!] }, says("Hazır.")];
    await t.turn("bak");
    expect(seen[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(t.of("text").map((e) => e.text).join("|")).toBe("|Bir |göz atıyorum ✓||Hazır.");
    expect(t.of("said").map((e) => e.text)).toEqual(["Bir göz atıyorum ✓", "Hazır."]);
    expect(sent()).toEqual(["user: bak", "assistant: Bir göz atıyorum ✓", expect.stringMatching(/^tool: /)]);
    expect(seen[1]!.messages[2].tool_calls[0]).toMatchObject({ id: "c0", function: { name: "Read", arguments: '{"file_path":"app.ts"}' } });
  });

  it("asks again after a broken connection, and begins the text anew", async () => {
    const t = setup();
    script = [{ events: [delta({ content: "half" })], cut: true }, says("whole answer")];
    await t.turn("x");
    expect(t.of("text").filter((e) => e.start)).toHaveLength(2);
    expect(t.of("said").map((e) => e.text)).toEqual(["whole answer"]);
  });

  it("does with a server that does not stream, or does not know how to count while it does", async () => {
    const t = setup();
    script = [
      { status: 400, json: { error: { message: "Unknown parameter: stream_options" } } },
      { json: { choices: [{ message: { role: "assistant", content: "whole" } }] } },
    ];
    await t.turn("x");
    expect(seen[1]!.stream_options).toBeUndefined();
    expect(t.of("said").map((e) => e.text)).toEqual(["whole"]);
  });

  it("says why when the stream itself carries the error", async () => {
    const t = setup();
    script = [{ events: [{ error: { message: "model is not loaded", code: 400 } }] }];
    await expect(t.turn("x")).rejects.toThrow(/model is not loaded/);
  });

  it("reads the Responses API's events", async () => {
    const t = setup({}, "resp/m");
    const response = (output: Json[]) => ({ type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 3, output_tokens: 1 } } });
    script = [
      { events: [response([{ type: "function_call", call_id: "f1", name: "Read", arguments: '{"file_path":"app.ts"}' }])] },
      { events: [{ type: "response.output_text.delta", delta: "Oku" }, { type: "response.output_text.delta", delta: "dum" }, response([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Okudum" }] }])] },
    ];
    await t.turn("oku");
    expect(seen[0]!.stream).toBe(true);
    expect(t.of("text").map((e) => e.text).join("|")).toBe("||Oku|dum");
    expect(t.of("said").map((e) => e.text)).toEqual(["Okudum"]);
  });
});

describe("what it is at while nothing is written", () => {
  it("tells the thinking a server shows, and what is being written", async () => {
    const t = setup();
    script = [{ events: [delta({ reasoning_content: "The price " }), delta({ reasoning: "is in app.ts." }), ...calls(["Write", { file_path: "src/new.ts", content: "x" }]).events!] }, says("ok")];
    await t.turn("go");
    expect(t.of("thought").map((e) => e.text)).toEqual(["The price ", "is in app.ts."]);
    expect(t.of("doing").map((e) => e.text)).toEqual(["writing a file", "writing src/new.ts", "Write src/new.ts"]);
  });

  it("asks the Responses API for a summary of the thinking, and does without where there is none", async () => {
    const t = setup({ effort: "medium" }, "resp/m");
    const done = { type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } };
    script = [
      { status: 400, json: { error: { message: "Your organization must be verified to generate reasoning summaries." } } },
      { events: [{ type: "response.output_item.added", item: { type: "reasoning" } }, { type: "response.reasoning_summary_text.delta", delta: "**Looking**" }, done] },
    ];
    await t.turn("go");
    expect(seen.map((s) => s.reasoning)).toEqual([{ effort: "medium", summary: "auto" }, { effort: "medium" }]);
    expect(t.of("thought").map((e) => e.text)).toEqual(["", "**Looking**"]);
  });

  it("says once when the model does not take the effort that was set, and asks right from then on", async () => {
    const t = setup({ effort: "xhigh" });
    script = [{ status: 400, json: { error: { message: "bad value" } } }, says("one"), says("two")];
    await t.turn("a");
    await t.turn("b");
    expect(seen.map((s) => s.reasoning_effort)).toEqual(["xhigh", "high", "high"]);
    expect(t.of("info").map((e) => e.text)).toEqual(["fake/m does not take xhigh effort, so it is asked with high."]);
  });
});

describe("a turn of the conversation", () => {
  it("remembers the ones before, and tells what happened between them", async () => {
    const t = setup();
    script = [says("one"), says("two")];
    await t.turn({ text: "first", talk: "User: earlier" });
    expect(sent()[0]).toMatch(/<conversation>[^]*User: earlier[^]*first$/);
    await t.turn({ text: "second", since: "User ran: ls", situation: "The plan failed" });
    expect(sent().slice(0, 2)).toEqual([expect.stringMatching(/first$/), "assistant: one"]);
    expect(sent()[2]).toMatch(/User ran: ls[^]*The plan failed[^]*second$/);
  });

  it("answers a side question from what was said, without tools and without a trace", async () => {
    const t = setup();
    script = [says("one"), says("It was app.ts."), calls(["Read", { file_path: "app.ts" }]), says("I do not know."), says("two")];
    await t.turn("first");
    const before = loadChat(t.root, "s");
    await t.turn({ text: "which file?", aside: [{ question: "q0", answer: "a0" }], situation: "You are at work: x." });
    expect(sent().slice(0, 2)).toEqual(["user: first", "assistant: one"]);
    expect(sent()[2]).toMatch(/You are at work: x\.[^]*Q: q0\nA: a0[^]*<side_question>[^]*which file\?$/);
    await t.turn({ text: "and?", aside: [] });
    expect(sent().at(-1)).toMatch(/^tool: Error: .*without tools/);
    expect(t.of("said").map((e) => e.text)).toEqual(["one", "It was app.ts.", "I do not know."]);
    expect(loadChat(t.root, "s")).toEqual(before);
    await t.turn("second");
    expect(sent()).toEqual(["user: first", "assistant: one", "user: second"]);
  });

  it("keeps how long each reply took, in the words of Claude Code's transcripts", async () => {
    const t = setup();
    script = [calls(["Read", { file_path: "app.ts" }]), says("done")];
    await t.turn("go");
    const lines = readFileSync(callsFile(t.root, "s"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Json);
    expect(lines.map((l) => l.type)).toEqual(["user", "assistant"]); // the first reply said nothing of its tokens
    expect(lines[1]!.message).toMatchObject({ model: "fake/m", usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0 } });
    expect(Date.parse(lines[1]!.timestamp)).toBeGreaterThanOrEqual(Date.parse(lines[0]!.timestamp));
    expect(t.of("meter").at(-1)!.meter.apiMs).toBeGreaterThan(0);
  });

  it("shows each of its steps as one row, however the model wrote it", async () => {
    const t = setup();
    script = [calls(["mcp__mandrill__todo", { items: [{ text: "Read it\n- a\n- b", status: "done" }, { text: "Plan\tthe \x1b[2Jchange ", status: "now" }, { text: " \n", status: "open" }] }]), says("ok")];
    await t.turn("go");
    expect(t.of("todo")[0]!.items).toEqual([{ text: "Read it - a - b", status: "done" }, { text: "Plan the \ufffd[2Jchange", status: "now" }]);
  });

  it("hears the user after a tool call, or when it is done", async () => {
    const t = setup();
    script = [calls(["Read", { file_path: "app.ts" }]), says("ok"), says("that too")];
    await t.turn("go", { onTell: (e) => void (((e.kind === "doing" && e.text.startsWith("Read")) || (e.kind === "said" && e.text === "ok")) && t.typed.push(`now ${e.kind}`)) });
    expect(sent(1).at(-1)).toMatch(/^user: .*[^]*now doing/);
    expect(sent(2).at(-1)).toMatch(/^user: .*[^]*now said/);
    expect(t.of("heard").map((e) => e.count)).toEqual([1, 1]);
  });

  it("runs a check once for the same files: not again when Mandrill ran it, nor when a failure led to no change", async () => {
    const gate = "node -e \"require('fs').appendFileSync('.git/ran','x')\"";
    const t = setup({ work: { gates: [gate] } });
    script = [calls(["Read", { file_path: "app.ts" }]), calls(["Write", { file_path: "app.ts", content: "1" }]), calls(["mcp__mandrill__bash", { command: gate }]), says("done")];
    await t.turn("go");
    expect(t.read(".git/ran")).toBe("x");
    script = [calls(["Read", { file_path: "app.ts" }]), calls(["Write", { file_path: "app.ts", content: "2" }]), says("done")];
    await t.turn("more");
    expect(t.read(".git/ran")).toBe("xx");

    const red = setup({ work: { gates: ["node -e \"require('fs').appendFileSync('.git/ran','x');process.exit(1)\""], maxRepairs: 3 } });
    script = [calls(["Read", { file_path: "app.ts" }]), calls(["Write", { file_path: "app.ts", content: "1" }]), says("done"), says("It failed before my change too.")];
    await red.turn("go");
    expect(red.read(".git/ran")).toBe("x");
    expect(script).toHaveLength(0);
    expect(red.of("bad").map((e) => e.text)).toEqual([expect.stringMatching(/checks still fail/)]);
  });

  it("runs the project's checks on what changed, and has a failure repaired, so often and no more", async () => {
    const t = setup({ work: { gates: ["node -e \"process.exit(require('fs').readFileSync('app.ts','utf8').includes('GOOD')?0:1)\""], maxRepairs: 1 } });
    const edit = (text: string): Step => calls(["Write", { file_path: "app.ts", content: text }]);
    script = [calls(["Read", { file_path: "app.ts" }]), edit("bad\n"), says("Done."), edit("GOOD\n"), says("Fixed."), says("An answer only.")];
    await t.turn("change it");
    expect(sent(3).at(-1)).toMatch(/^user: Mandrill ran the project's checks[^]*exited with 1/);
    expect(t.of("tool").filter((e) => e.tool.title.startsWith("Check(")).map((e) => !!e.tool.bad)).toEqual([true, false]);
    expect(t.of("tool")[0]!.tool).toMatchObject({ title: "Write(app.ts)", diff: true });
    expect(holderOf(t.paths, CHECKOUT)).toBeNull();

    await t.turn("just a question"); // the changes are there, but they passed
    expect(t.of("tool").filter((e) => e.tool.title.startsWith("Check("))).toHaveLength(2);

    script = [calls(["Read", { file_path: "app.ts" }]), edit("bad\n"), says("Done."), says("I cannot.")];
    await t.turn("break it");
    expect(t.of("bad").map((e) => e.text)).toEqual([expect.stringMatching(/checks still fail/)]);
  });

  it("changes nothing in plan mode, nor while another Mandrill holds the checkout", async () => {
    const t = setup({ work: { gates: ["exit 1"] } });
    script = [calls(["Write", { file_path: "new.ts", content: "x" }], ["mcp__mandrill__bash", { command: "touch made" }]), says("I would.")];
    await t.turn({ text: "go", planMode: true });
    const other = takeLock(t.paths, CHECKOUT, "do");
    script = [calls(["Write", { file_path: "new.ts", content: "x" }]), says("Later.")];
    await t.turn("go");
    if ("release" in other) other.release();
    expect([existsSync(path.join(t.root, "new.ts")), existsSync(path.join(t.root, "made"))]).toEqual([false, false]);
    expect(t.of("tool").map((e) => e.tool.detail)).toEqual([expect.stringMatching(/plan mode/), expect.stringMatching(/plan mode/), expect.stringMatching(/another Mandrill/)]);
    expect((seen[0]!.tools as Json[]).map((x) => x.function.name)).not.toContain("mcp__mandrill__delegate");
  });

  it("begins with the names of the project's files, none that looks like a secret, and only once", async () => {
    const t = setup();
    writeFileSync(path.join(t.root, "new.ts"), "x\n");
    writeFileSync(path.join(t.root, ".env"), "KEY=1\n");
    expect(fileList(t.root)).toBe("app.ts\nnew.ts");
    script = [says("Merhaba."), says("Yine.")];
    await t.turn("selam");
    await t.turn("naber");
    const users = (n: number) => JSON.stringify(seen[n]!.messages.filter((m: Json) => m.role === "user"));
    expect(users(0)).toContain("<files>\\napp.ts\\nnew.ts\\n</files>");
    expect(users(1).split("<files>")).toHaveLength(2);
    for (let i = 0; i < 200; i++) writeFileSync(path.join(t.root, `f${i}.ts`), "");
    expect(fileList(t.root)).toBe("");
  });

  it("never reads secrets, nor takes them for instructions", async () => {
    const t = setup();
    writeFileSync(path.join(t.root, ".env"), "KEY=1\n");
    writeFileSync(path.join(t.root, "CLAUDE.md"), "Rule one\n<!-- hidden -->\n@more.md\n@.env\n@../../outside.md\n");
    writeFileSync(path.join(t.root, "more.md"), "Rule two\n@CLAUDE.md");
    script = [calls(["Read", { file_path: ".env" }]), says("no")];
    await t.turn("read it");
    expect(sent().at(-1)).toMatch(/^tool: Error: /);
    const text = instructions(t.root, t.root);
    expect(text).toContain("Rule one");
    expect(text).toContain("Rule two");
    expect(text).not.toMatch(/KEY|hidden/);
    expect(seen[0]!.messages[0].content).toContain("Rule two");
  });

  it("can be stopped, and gone on with", async () => {
    const t = setup();
    const ac = new AbortController();
    script = [{ events: [delta({ content: "I beg" })], hold: () => setTimeout(() => ac.abort(), 30) }, says("Going on.")];
    expect(await t.turn("long work", { signal: ac.signal })).toMatchObject({ stopped: true });
    await t.turn("go on");
    expect(sent()[0]).toBe("user: long work");
    expect(sent().at(-1)).toMatch(/^user: go on/);
  });

  it("is taken back with its edits, and the model does not know of it any more", async () => {
    const t = setup();
    const was = t.read("app.ts");
    script = [says("hello"), calls(["Read", { file_path: "app.ts" }]), calls(["Write", { file_path: "app.ts", content: "new" }], ["Write", { file_path: "deep/made.ts", content: "x" }]), says("changed"), says("fresh")];
    await t.turn("hi");
    await t.turn("change");
    expect(t.read("app.ts")).toBe("new");
    expect(undoTurn(t.root, "s")).toEqual({ prompt: "change", restored: ["app.ts", "deep/made.ts"], kept: [] });
    expect([t.read("app.ts"), existsSync(path.join(t.root, "deep/made.ts"))]).toEqual([was, false]);
    await t.turn("again");
    expect(sent()).toEqual(["user: hi", "assistant: hello", "user: again"]);
    expect(run(t.root, "status", "--porcelain").trim()).toBe("");
  });

  it("is summed up, and goes on from the summary", async () => {
    const t = setup();
    await t.turn({ compact: true });
    expect(t.of("info")[0]!.text).toMatch(/nothing to sum up/);
    script = [says("one"), { json: { choices: [{ message: { role: "assistant", content: "SUMMARY" } }] } }, says("two")];
    await t.turn("first");
    await t.turn({ compact: true });
    await t.turn("second");
    expect(sent()).toEqual([expect.stringContaining("SUMMARY"), expect.stringMatching(/^assistant/), "user: second"]);
    expect(loadChat(t.root, "s")!.turns.map((x) => x.prompt)).toEqual(["second"]);
  });
});

describe("the crew, called by Mandrill", () => {
  const graph = { version: 1, id: "p1", goal: "g", summary: "", createdAt: "2026-01-01T00:00:00Z", model: "m", costUsd: 0, expansions: [], nodes: [{ id: "a", kind: "work", goal: "do a", dependsOn: [], writes: ["a.ts"], reads: [], gates: { commands: null, review: null } }] };
  function crew(answer: string | null, over: Json = {}) {
    const ran: string[] = [];
    const asked: string[] = [];
    const tools = crewTools({
      cli: async (args) => (ran.push(args.join(" ")), { code: 0, stdout: args[0] === "plan" && args.includes("--json") ? JSON.stringify(graph) : "report", said: "" }),
      ask: answer === null ? null : async (a) => (asked.push(...a.questions.map((q) => q.question)), a.questions.map(() => answer)),
      tell: () => {}, dirty: () => true, plain: false, planMode: false, ...over,
    });
    const use = async (name: string, input: Json) => {
      const tool = tools.find((t) => t.name === name)! as unknown as { handler: (i: Json, x: unknown) => Promise<{ content: { text: string }[] }> };
      return (await tool.handler(input, {})).content[0]!.text;
    };
    return { ran, asked, tools, use };
  }

  it("runs a plan, merges and changes settings only with the user's plain yes", async () => {
    for (const answer of ["no", "yes, but smaller", null]) {
      const c = crew(answer);
      await c.use("run_plan", { plan: "p1" });
      await c.use("merge", { id: "p1" });
      await c.use("setting", { command: "/skills add a/b" });
      await c.use("plan", { goal: "g" });
      expect(c.ran, String(answer)).toEqual(["plan --json -- g"]);
    }
    const c = crew("evet");
    await c.use("run_plan", { plan: "p1" });
    await c.use("merge", { id: "p1" });
    await c.use("setting", { command: "/skills add a/b" });
    await c.use("plan", { goal: "g" });
    expect(c.ran).toEqual(["run --yes p1", "merge p1", "skill add -- a/b", "plan --json -- g", "plan --save p1", "run --yes p1"]);
    expect(c.asked).toHaveLength(4);
  });

  it("takes what the user says about a plan back to the agent, which may have it revised", async () => {
    const c = crew("use sqlite instead");
    expect(await c.use("plan", { goal: "g" })).toMatch(/use sqlite instead[^]*revise: "p1"/);
    await c.use("plan", { goal: "sqlite", revise: "p1" });
    expect(c.ran.at(-1)).toBe("plan --revise p1 --json -- sqlite");
  });

  it("hands on one task, and takes no command that is not a setting", async () => {
    const c = crew("yes");
    await c.use("delegate", { task: "t", where: "here" });
    await c.use("delegate", { task: "t", where: "worktree" });
    await c.use("delegate", { task: "t", where: "home" });
    await c.use("setting", { command: "/run x" });
    expect(c.ran).toEqual(["do --allow-dirty -- t", "do --worktree -- t", "do --home -- t"]);
    expect(crew("yes", { plain: true }).tools.map((t) => t.name)).toEqual(["ask_user", "todo", "setting"]);
  });

  it("puts several questions to the user at once, with nothing hidden in them, and says what was left open", async () => {
    let asked: Asked | undefined;
    const c = crew("yes", { ask: async (a: Asked) => ((asked = a), ["redis, disk", "-"]) });
    const said = await c.use("ask_user", { questions: [{ question: "Which \u202estores?", header: "The stores we use", options: [{ label: "redis", description: "fast" }, { label: "disk" }], multi_select: true }, { question: "Why?", multi_select: true }] });
    expect(asked).toMatchObject({ questions: [{ question: "Which \ufffdstores?", header: "The stores we us", options: ["redis", "disk"], details: ["fast", ""], multi: true }, { question: "Why?", options: [] }], aside: { label: "Chat about this" } });
    expect(asked!.questions[1]!.multi).toBeUndefined(); // nothing to tick
    expect(said).toMatch(/stores\?\n→ redis, disk\nWhy\?\n→ \(not answered/);
  });
});

describe("what the conversation has used", () => {
  it("is told as it goes, and kept for the next turn", async () => {
    const t = setup();
    script = [calls(["Read", { file_path: "app.ts" }]), calls(["Write", { file_path: "app.ts", content: "a\nb\n" }]), says("done"), says("more")];
    await t.turn("go");
    expect(t.of("meter").at(-1)!.meter).toMatchObject({ session: null, usage: { input: 5, output: 2 }, added: 2, removed: 0 });
    expect(loadChat(t.root, "s")!.meter).toMatchObject({ added: 2 });
    await t.turn("again");
    expect(t.of("meter").at(-1)!.meter).toMatchObject({ added: 2 });
  });
});
