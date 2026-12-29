import { afterEach, expect, it, vi } from "vitest";
import type { Working } from "../src/tui/agents.js";

let stream: () => AsyncGenerator<unknown>;
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ createSdkMcpServer: (o: unknown) => o, query: () => stream() }));
const { runQuery } = await import("../src/agents/sdk.js");
const { asJob, asking, during, toolWords, traceWorking } = await import("../src/agents/working.js");
const { withCtx } = await import("../src/obs/ledger.js");

afterEach(() => traceWorking(null));
const seen = () => {
  const all: Working[][] = [];
  traceWorking((w) => all.push(w));
  return all;
};
const use = (name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name, input }] } });
const answered = { type: "user", message: { content: [] } };
const done = { type: "result", subtype: "success", is_error: false, total_cost_usd: 0, num_turns: 1, duration_ms: 1, usage: {} };

it("tells who begins, what each does at the moment, and who is done, by node", async () => {
  stream = async function* () {
    yield use("Read", { file_path: "/w/src/a.ts" });
    yield answered;
    yield use("Bash", { command: "npm test" });
    yield answered;
    yield use("StructuredOutput", {});
    yield done;
  };
  const all = seen();
  await withCtx({ nodeId: "docs" }, () => runQuery("capuchin", "p", { model: "m", cwd: "/w" }, undefined, "colobus-css"));
  const me = { name: "colobus-css", node: "docs", job: "making the change" };
  expect(all).toEqual([[me], [{ ...me, tool: "reading src/a.ts" }], [{ ...me, tool: "running npm test" }], [me], []]);
});

it("takes an agent off when it fails, and gives a job only to the agent it is meant for", async () => {
  stream = async function* () {
    throw new Error("no such model");
  };
  const all = seen();
  await asJob("howler", "reviewing the whole plan", async () => {
    await runQuery("howler", "p", { model: "m" }).catch(() => {});
    await runQuery("vervet", "p", { model: "m" }).catch(() => {});
  });
  expect(all).toEqual([[{ name: "Howler", job: "reviewing the whole plan" }], [], [{ name: "Vervet", job: "checking a command" }], []]);
});

it("shows a gate as nobody's work, also when it throws", async () => {
  const all = seen();
  await during("running npm test", () => Promise.reject(new Error("x"))).catch(() => {});
  expect(all).toEqual([[{ name: null, job: "running npm test" }], []]);
  expect(["Bash npm test -- a", "Grep foo bar", "run_gates", "Read"].map(toolWords)).toEqual(["running npm test -- a", "searching for foo bar", "running the checks", "using Read"]);
});

it("does not say a command runs while it still waits for a yes", async () => {
  stream = async function* () {
    yield use("Bash", { command: "npm i" });
    await asking("npm i", async () => {});
    yield answered;
    yield done;
  };
  const all = seen();
  await runQuery("capuchin", "p", { model: "m" });
  expect(all.map((w) => w[0]?.tool)).toEqual([undefined, "running npm i", "asking to run npm i", "running npm i", undefined, undefined]);
});
