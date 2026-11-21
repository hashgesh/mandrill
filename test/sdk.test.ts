import { afterEach, describe, expect, it, vi } from "vitest";

// runQuery is the only code that talks to the Agent SDK; fake the SDK's stream.
let messages: unknown[] = [];
let throwAfter: Error | null = null;
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () =>
    (async function* () {
      for (const m of messages) yield m;
      if (throwAfter) throw throwAfter;
    })(),
}));

const sdk = await import("../src/agents/sdk.js");
const { runQuery } = sdk;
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
    throwAfter = new Error("connection reset");
    await expect(runQuery("gibbon", "p", { model: "m" })).rejects.toThrow("Gibbon failed: connection reset");
    throwAfter = null;
    messages = [];
    await expect(runQuery("tarsier", "p", { model: "m" })).rejects.toThrow("Tarsier finished without a result.");
    expect(sink.entries.map((e) => e.type === "agent" && [e.agent, e.ok, e.error])).toEqual([
      ["gibbon", false, "connection reset"],
      ["tarsier", false, "no result"],
    ]);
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
