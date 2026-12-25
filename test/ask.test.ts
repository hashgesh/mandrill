import { beforeEach, describe, expect, it, vi } from "vitest";

// The SDK is replaced: no model is called.
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query, tool: vi.fn(), createSdkMcpServer: (o: object) => o }));

const { bonobo, bonoboPrompt, INTENTS } = await import("../src/agents/bonobo.js");
const { describeProject } = await import("../src/agents/describe.js");
const { checkModels, ConfigSchema } = await import("../src/core/config.js");

const says = (structured_output: unknown) =>
  query.mockImplementation(async function* () {
    yield { type: "result", subtype: "success", structured_output, total_cost_usd: 0.01, num_turns: 1, duration_ms: 5, usage: {} };
  });
const ask = (over: object = {}) => bonobo({ cwd: process.cwd(), message: "add a flag", intents: ["do", "plan"], model: "m", effort: "low", maxTurns: 5, ...over });

describe("bonobo", () => {
  beforeEach(() => query.mockReset());

  it("offers only the intents that make sense now, and always an answer", async () => {
    says({ intent: "do", answer: "", context: null });
    expect(await ask()).toEqual({ intent: "do", answer: "", context: null, costUsd: 0.01 });
    const { options } = query.mock.calls[0]![0];
    expect(options.outputFormat.schema.properties.intent.enum).toEqual(["answer", "do", "plan"]);
    expect(options.systemPrompt).toContain("- plan:");
    expect(options.systemPrompt).not.toContain("- merge:");
    for (const i of INTENTS) expect(bonoboPrompt(INTENTS)).toContain(`- ${i}:`);
  });

  it("refuses an intent that was not offered, and an answer without words", async () => {
    says({ intent: "run", answer: "", context: null });
    await expect(ask()).rejects.toThrow("does not match the schema");
    says({ intent: "answer", answer: " ", context: null });
    await expect(ask()).rejects.toThrow("empty answer");
  });

  it("can read and nothing else, and gets the message apart from the conversation", async () => {
    says({ intent: "answer", answer: "In src/a.ts:1.", context: null });
    await ask({ message: "where is it?", conversation: "User: hi", situation: "A plan is shown." });
    const { prompt, options } = query.mock.calls[0]![0];
    expect(prompt).toContain("<conversation>\nUser: hi\n</conversation>");
    expect(prompt).toContain("<message>\nwhere is it?\n</message>");
    expect(options.tools).toEqual(["Read", "Grep", "Glob"]);
    const hook = options.hooks.PreToolUse[0].hooks[0];
    const decide = async (tool_name: string, tool_input: object) =>
      (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "id", { signal: new AbortController().signal })).hookSpecificOutput?.permissionDecision;
    expect(await decide("Write", { file_path: "a.ts", content: "" })).toBe("deny");
    expect(await decide("Bash", { command: "ls" })).toBe("deny");
  });

  it("has its model checked before it is asked", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", ""); // set, it allows any model name
    expect(() => checkModels(ConfigSchema.parse({ ask: { model: "nobody/x" } }), "ask")).toThrow('there is no provider "nobody"');
    vi.unstubAllEnvs();
  });
});

describe("describeProject", () => {
  it("reads and nothing else, and refuses an empty description", async () => {
    const req = { cwd: process.cwd(), about: "for small shops", previous: "# Old", model: "m", effort: "low" as const, maxTurns: 5 };
    says({ description: "# Shop" });
    expect(await describeProject(req)).toEqual({ description: "# Shop", costUsd: 0.01 });
    const { prompt, options } = query.mock.calls.at(-1)![0];
    expect(prompt).toContain("<the_user_says>\nfor small shops\n</the_user_says>");
    expect(prompt).toContain("<current_description>\n# Old\n</current_description>");
    expect(options.tools).toEqual(["Read", "Grep", "Glob"]);
    const hook = options.hooks.PreToolUse[0].hooks[0];
    const out = await hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "a.ts", content: "" } }, "id", { signal: new AbortController().signal });
    expect(out.hookSpecificOutput?.permissionDecision).toBe("deny");
    says({ description: "  " });
    await expect(describeProject(req)).rejects.toThrow("does not match the schema");
  });
});
