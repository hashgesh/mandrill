import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// runQuery is the only code that talks to the Agent SDK; fake the SDK's stream.
let messages: unknown[] = [];
let throwAfter: Error | null = null;
let lastOptions: Record<string, unknown> = {};
const prompts: string[] = [];
/** What each call in turn does; when used up, `messages` and `throwAfter` apply. */
let script: { messages?: unknown[]; error?: string }[] = [];
const waits: number[] = [];
let onWait: () => void = () => {};
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number, _v: unknown, o: { signal?: AbortSignal }) => {
    waits.push(ms);
    onWait();
    o.signal?.throwIfAborted();
  },
}));
const started: Record<string, unknown>[] = [];
const warmPrompts: string[] = [];
let startFails = false;
let closed = 0;
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: (o: unknown) => o,
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
  startup: async (p: { options: Record<string, unknown> }) => {
    started.push(p.options);
    if (startFails) throw new Error("no program");
    return {
      query: async function* (prompt: AsyncIterable<{ message: { content: string } }>) {
        for await (const m of prompt) {
          warmPrompts.push(m.message.content);
          for (const m of messages) yield m;
        }
      },
      close: () => void closed++,
    };
  },
  query: (q: { prompt: string; options: Record<string, unknown> }) =>
    (async function* () {
      lastOptions = q.options;
      prompts.push(q.prompt);
      const step = script.shift();
      if (step) {
        for (const m of step.messages ?? []) yield m;
        if (step.error) throw new Error(step.error);
        return;
      }
      for (const m of messages) yield m;
      if (throwAfter) throw throwAfter;
    })(),
}));

const sdk = await import("../src/agents/sdk.js");
const { runQuery, runTalk, startAhead, dropAhead, mandrillServer, tool } = sdk;
const { AgentError } = await import("../src/agents/errors.js");
const { configureLedger, memorySink, withCtx } = await import("../src/obs/ledger.js");

const result = (extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.12,
  num_turns: 3,
  duration_ms: 4500,
  usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
  structured_output: { ok: true },
  ...extra,
});

afterEach(() => {
  messages = [];
  throwAfter = null;
  script = [];
  waits.length = 0;
  prompts.length = 0;
  onWait = () => {};
  configureLedger(null);
});

describe("runQuery", () => {
  it("returns the result and records cost, turns, time and tokens", async () => {
    const sink = memorySink();
    configureLedger(sink);
    messages = [{ type: "assistant" }, result()];
    const r = await withCtx({ command: "review" }, () => runQuery("howler", "p", { model: "claude-opus-5-5" }));
    expect(r.structured_output).toEqual({ ok: true });
    expect(sink.entries).toEqual([
      expect.objectContaining({
        type: "agent",
        agent: "howler",
        model: "claude-opus-5-5",
        ok: true,
        costUsd: 0.12,
        turns: 3,
        durationMs: 4500,
        usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
        ctx: { command: "review" },
      }),
    ]);
  });

  it("keeps the account's MCP connectors out of agents, and records which crew agent ran", async () => {
    const sink = memorySink();
    configureLedger(sink);
    messages = [result()];
    await runQuery("capuchin", "p", { model: "m" }, undefined, "colobus-css");
    expect(lastOptions.strictMcpConfig).toBe(true);
    expect(sink.entries[0]).toMatchObject({ agent: "capuchin", as: "colobus-css" });
  });

  it("runs the Claude Code named in the environment, else the Agent SDK's own", async () => {
    messages = [result()];
    await runQuery("howler", "p", { model: "m" });
    expect(lastOptions).not.toHaveProperty("pathToClaudeCodeExecutable");
    vi.stubEnv("MANDRILL_CLAUDE_PATH", "/apps/claude");
    await runQuery("howler", "p", { model: "m" });
    vi.unstubAllEnvs();
    expect(lastOptions.pathToClaudeCodeExecutable).toBe("/apps/claude");
  });

  it("always loads Mandrill's own tools, since agents have no tool search to find them with", () => {
    expect(sdk.mandrillServer([])).toEqual({ mandrill: { name: "mandrill", tools: [], alwaysLoad: true } });
  });

  it("records and throws when the run does not succeed", async () => {
    const sink = memorySink();
    configureLedger(sink);
    messages = [result({ subtype: "error_max_turns", is_error: true, total_cost_usd: 0.8 })];
    await expect(runQuery("capuchin", "p", { model: "m" })).rejects.toThrow(new AgentError("Capuchin failed (error_max_turns)."));
    expect(sink.entries[0]).toMatchObject({ ok: false, error: "error_max_turns", costUsd: 0.8 });
  });

  it("records a stream that breaks or ends without a result", async () => {
    const sink = memorySink();
    configureLedger(sink);
    throwAfter = new Error("stream broke");
    await expect(runQuery("gibbon", "p", { model: "m" })).rejects.toThrow("Gibbon failed: stream broke");
    throwAfter = null;
    messages = [];
    await expect(runQuery("tarsier", "p", { model: "m" })).rejects.toThrow("Tarsier finished without a result.");
    expect(sink.entries.map((e) => e.type === "agent" && [e.agent, e.ok, e.error])).toEqual([
      ["gibbon", false, "stream broke"],
      ["tarsier", false, "no result"],
    ]);
  });
});

describe("a broken connection", () => {
  // As seen live: Howler's call failed this way and took a finished node with it.
  const ssl = "Claude Code returned an error result: API Error: Unable to connect to API: SSL certificate verification failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE).";
  const toolUse = (name: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } });

  it("is tried again; every try is in the ledger and the lost one is in the cost", async () => {
    const sink = memorySink();
    configureLedger(sink);
    script = [{ messages: [toolUse("Read"), result({ is_error: true, total_cost_usd: 0.3 })], error: ssl }, { messages: [result()] }];
    const r = await runQuery("howler", "p", { model: "m" });
    expect(r.total_cost_usd).toBeCloseTo(0.42);
    expect(waits).toEqual([5_000]);
    expect(sink.entries.map((e) => e.type === "agent" && e.ok)).toEqual([false, true]);
  });

  it("is given up on after two more tries", async () => {
    throwAfter = new Error(ssl);
    await expect(runQuery("howler", "p", { model: "m" })).rejects.toThrow("Howler failed: Claude Code returned");
    expect(waits).toEqual([5_000, 20_000]);
  });

  it("tells the next session which files the broken ones had begun to change", async () => {
    const edit = (name: string, file_path: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { file_path } }] } });
    script = [
      { messages: [edit("Read", "/repo/c.ts"), edit("Edit", "/repo/src/a.ts"), edit("Edit", "/repo/src/a.ts")], error: ssl },
      { messages: [edit("Write", "b.ts")], error: ssl },
      { messages: [result()] },
    ];
    await runQuery("capuchin", "p", { model: "m", cwd: "/repo" });
    expect(prompts[0]).toBe("p");
    expect(prompts[1]).toMatch(/^p\n\n<interrupted_session>[^]*still in them:\n- src\/a\.ts\nRead them/);
    expect(prompts[2]).toContain("still in them:\n- src/a.ts\n- b.ts\nRead them");
    expect(prompts[2]!.match(/<interrupted_session>/g)).toHaveLength(1);
  });

  it("is the only failure tried again", async () => {
    script = [{ error: "You've hit your usage limit" }, { messages: [result()] }];
    await expect(runQuery("howler", "p", { model: "m" })).rejects.toThrow("usage limit");
    expect(waits).toEqual([]);
  });

  it("stops waiting when the run is cancelled", async () => {
    const stop = new AbortController();
    onWait = () => stop.abort();
    script = [{ error: ssl }, { messages: [result()] }];
    await expect(runQuery("howler", "p", { model: "m" }, stop.signal)).rejects.toThrow("Unable to connect");
    expect(script).toHaveLength(1);
  });
});

describe("tool trace", () => {
  const { toolLine, traceTools } = sdk;
  afterEach(() => traceTools(null));

  it("names each tool call with its agent as it happens", async () => {
    const lines: string[] = [];
    traceTools((l) => lines.push(l));
    messages = [
      { type: "assistant", message: { content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Edit", input: { file_path: "/repo/src/a.ts" } }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__mandrill__run_gates", input: {} }] } },
      result(),
    ];
    await runQuery("capuchin", "p", { model: "m", cwd: "/repo" });
    expect(lines).toEqual(["Capuchin › Edit src/a.ts", "Capuchin › run_gates"]);
  });

  it("keeps a tool line to its first line, cut short", () => {
    expect(toolLine("Bash", { command: "npm test\necho done" })).toBe("Bash npm test");
    expect(toolLine("Grep", { pattern: "x".repeat(150) })).toHaveLength(105);
  });
});

describe("runTalk", () => {
  const talk = (over: object = {}) => ({ heard: () => [] as string[], next: async () => null, onText: vi.fn(), onSaid: vi.fn(), onCall: vi.fn(), onResult: vi.fn(), onPast: vi.fn(), onCompacted: vi.fn(), ...over });
  const init = { type: "system", subtype: "init", session_id: "s1" };
  const reply = { type: "assistant", uuid: "u9", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Hello" }] } };
  const piece = (text: string) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });

  it("goes on with Claude's session, says each piece, and tells where to go on from", async () => {
    const ledger = memorySink();
    configureLedger(ledger);
    messages = [init, { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }, piece("Hel"), piece("lo"), reply, result()];
    const t = talk({ past: { session: "s0", at: "u1" } });
    expect(await runTalk("mandrill", "hi", { model: "m" }, t)).toEqual({ stopped: false, costUsd: 0.12 });
    expect(lastOptions).toMatchObject({ resume: "s0", includePartialMessages: true });
    expect(lastOptions.resumeSessionAt).toBeUndefined();
    expect(t.onText.mock.calls).toEqual([["", true], ["Hel"], ["lo"]]);
    expect(t.onSaid.mock.calls).toEqual([["Hello"]]);
    expect(t.onPast.mock.calls.map((c) => c[0])).toEqual([{ session: "s1", at: "u1" }, { session: "s1", at: "u9" }]);
    expect(ledger.entries).toHaveLength(1);
  });

  it("passes on what Claude thinks and which call it is writing", async () => {
    const event = (e: object) => ({ type: "stream_event", parent_tool_use_id: null, event: e });
    messages = [
      init,
      event({ type: "content_block_start", content_block: { type: "thinking" } }),
      event({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Hm" } }),
      event({ type: "content_block_start", content_block: { type: "tool_use", name: "Write" } }),
      ...['{"file_', 'path":"a"}'].map((partial_json) => event({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json } })),
      reply,
      result(),
    ];
    const t = { ...talk(), onThought: vi.fn(), onCalling: vi.fn() };
    await runTalk("mandrill", "hi", { model: "m" }, t);
    expect(lastOptions.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(t.onThought.mock.calls).toEqual([[""], ["Hm"]]);
    expect(t.onCalling.mock.calls).toEqual([["Write", ""], ["Write", '{"file_'], ["Write", '{"file_path":"a"}']]);
  });

  it("tells what a reply took once it is whole, and how long it was waited for", async () => {
    const usage = { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 };
    messages = [init, { ...reply, message: { ...reply.message, usage } }, { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 90 } } }, result()];
    const t = talk({ onUsed: vi.fn() });
    await runTalk("mandrill", "hi", { model: "m" }, t);
    const whole = { input: 3, output: 90, cacheRead: 7, cacheWrite: 0 };
    expect((t as any).onUsed.mock.calls.map((c: any) => c[0]).filter((u: any) => u.reply)).toEqual([{ usage: whole, reply: { usage: whole, ms: expect.any(Number) } }]);
  });

  it("asks beside a session without adding to it", async () => {
    messages = [init, reply, result()];
    await runTalk("mandrill", "hi", { model: "m" }, talk({ aside: true, past: { session: "s0" } }));
    expect(lastOptions).toMatchObject({ resume: "s0", forkSession: true, persistSession: false });
  });

  it("goes back to an earlier place once the last turn was taken back", async () => {
    messages = [init, reply, result()];
    await runTalk("mandrill", "hi", { model: "m" }, talk({ past: { session: "s0", at: "u1", cut: true } }));
    expect(lastOptions).toMatchObject({ resume: "s0", resumeSessionAt: "u1" });
  });

  it("gives what the user typed to the agent after a tool call, once", async () => {
    messages = [init, reply, result()];
    const typed = ["use tabs"];
    await runTalk("mandrill", "hi", { model: "m" }, talk({ heard: () => typed.splice(0), next: async () => null }));
    typed.push("and more");
    const [hook] = (lastOptions.hooks as Record<string, { hooks: (() => Promise<Record<string, never>>)[] }[]>).PostToolUse![0]!.hooks;
    expect(JSON.stringify(await hook!())).toMatch(/PostToolUse.*and more/);
    expect(await hook!()).toEqual({});
  });

  it("says why a turn failed, but takes the user's own stop for no failure", async () => {
    messages = [init, result({ subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: s0"] })];
    await expect(runTalk("mandrill", "hi", { model: "m" }, talk())).rejects.toThrow(/No conversation found/);
    const ac = new AbortController();
    ac.abort();
    expect(await runTalk("mandrill", "hi", { model: "m" }, talk(), ac.signal)).toMatchObject({ stopped: true });
  });
});

describe("startAhead", () => {
  const said: string[] = [];
  const talk = (past?: { session: string }) => ({ past, heard: () => [], next: async () => null, onText() {}, onSaid: (t: string) => said.push(t), onCall() {}, onResult() {}, onPast() {}, onCompacted() {} });
  /** What a turn starts Claude Code with; its tool, hook and permission answer with `who`. */
  const given = (who: string, over: Record<string, unknown> = {}) => ({
    model: "m",
    systemPrompt: "s",
    mcpServers: mandrillServer([tool("where", "Says whose it is.", {}, async () => ({ content: [{ type: "text" as const, text: who }] }))]),
    hooks: { PreToolUse: [{ hooks: [async () => ({ systemMessage: who })] }] },
    canUseTool: async () => ({ behavior: "deny" as const, message: who }),
    ...over,
  });
  beforeEach(() => {
    said.length = started.length = warmPrompts.length = closed = 0;
    startFails = false;
    messages = [{ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }, result()];
  });
  afterEach(() => dropAhead());

  it("gives the next turn a session that waits, with the turn's own tools, hooks and permissions", async () => {
    startAhead(given("ahead"), { session: "a" });
    await runTalk("mandrill", "do it", given("turn"), talk({ session: "a" }));
    expect([warmPrompts, prompts, said]).toEqual([["do it"], [], ["hi"]]);
    const o = started[0] as never as { resume: string; mcpServers: { mandrill: { tools: { handler: (...a: unknown[]) => unknown }[] } }; hooks: Record<string, { hooks: (() => unknown)[] }[]>; canUseTool: () => unknown };
    expect(o.resume).toBe("a");
    expect(await o.mcpServers.mandrill.tools[0]!.handler({}, {})).toMatchObject({ content: [{ text: "turn" }] });
    expect(await o.hooks.PreToolUse![0]!.hooks[0]!()).toEqual({ systemMessage: "turn" });
    expect(await o.canUseTool()).toMatchObject({ message: "turn" });
  });

  it.each([
    ["another model", { model: "n" }, "a"],
    ["other instructions", { systemPrompt: "t" }, "a"],
    ["other tools", { mcpServers: mandrillServer([tool("where", "Says more.", {}, async () => ({ content: [] }))]) }, "a"],
    ["another past", {}, "b"],
  ])("starts afresh for a turn with %s", async (_, over, session) => {
    startAhead(given("ahead"), { session: "a" });
    await runTalk("mandrill", "do it", given("turn", over), talk({ session }));
    expect([warmPrompts, prompts.length, said]).toEqual([[], 1, ["hi"]]);
    await vi.waitFor(() => expect(closed).toBe(1));
  });

  it("starts afresh when the session could not be started", async () => {
    startFails = true;
    startAhead(given("ahead"), undefined);
    await runTalk("mandrill", "do it", given("turn"), talk());
    expect([prompts.length, said]).toEqual([1, ["hi"]]);
  });
});
