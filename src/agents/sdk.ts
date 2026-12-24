import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createSdkMcpServer, query, type ModelInfo, type Options, type SDKResultMessage, type SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
// In-process tools (run_gates, recall) are built with this too, so the SDK is imported in one place.
export { tool } from "@anthropic-ai/claude-agent-sdk";
import { record, type AgentName, type Usage } from "../obs/ledger.js";
import { linkedAbortController } from "./abort.js";
import { AgentError } from "./errors.js";

/**
 * The one place Mandrill talks to the Agent SDK. Every agent calls this: it
 * links cancellation, drains the message stream, records the call in the
 * ledger (cost, turns, time, tokens — also for failed calls) and returns the
 * successful result, or throws AgentError.
 */

const DISPLAY: Record<AgentName, string> = {
  howler: "Howler",
  tarsier: "Tarsier",
  chimp: "Chimp",
  mandrill: "Mandrill",
  silverback: "Silverback",
  orangutan: "Orangutan",
  baboon: "Baboon",
  gibbon: "Gibbon",
  capuchin: "Capuchin",
  macaque: "Macaque",
  team: "Team lead",
};

/** Mandrill's in-process tools as MCP servers. alwaysLoad: else they may wait behind tool search, which no agent has. */
export const mandrillServer = (tools: NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>) => ({
  mandrill: createSdkMcpServer({ name: "mandrill", tools, alwaysLoad: true }),
});

let toolSink: ((line: string) => void) | null = null;

/** Where each agent's tool calls go as they happen ("Capuchin › Edit src/a.ts"); null for nowhere. */
export function traceTools(sink: ((line: string) => void) | null): void {
  toolSink = sink;
}

/** One tool call as a line: the tool and what it works on, e.g. "Read src/a.ts" or "Bash npm test". */
export function toolLine(name: string, input: Record<string, unknown>, cwd = process.cwd()): string {
  const tool = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  const raw = input.file_path ?? input.notebook_path ?? input.command ?? input.pattern ?? input.url ?? input.description;
  if (typeof raw !== "string") return tool;
  const arg = path.isAbsolute(raw) && raw.startsWith(cwd) ? path.relative(cwd, raw) : raw;
  const line = arg.split("\n")[0]!;
  return `${tool} ${line.length > 100 ? `${line.slice(0, 99)}…` : line}`;
}

/**
 * Token use of a whole query. Prefers `modelUsage`, which covers every model
 * call (subagents included); `usage` covers the main loop only.
 */
export function usageOf(result: SDKResultMessage | undefined): Usage {
  const models = Object.values((result as { modelUsage?: Record<string, Record<string, unknown>> } | undefined)?.modelUsage ?? {});
  if (models.length > 0) {
    const sum = (k: string) => models.reduce((acc, m) => acc + (typeof m[k] === "number" ? (m[k] as number) : 0), 0);
    return {
      input: sum("inputTokens"),
      output: sum("outputTokens"),
      cacheRead: sum("cacheReadInputTokens"),
      cacheWrite: sum("cacheCreationInputTokens"),
    };
  }
  const u = (result?.usage ?? {}) as Partial<Record<string, unknown>>;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  return {
    input: n("input_tokens"),
    output: n("output_tokens"),
    cacheRead: n("cache_read_input_tokens"),
    cacheWrite: n("cache_creation_input_tokens"),
  };
}

/**
 * The models Claude Code offers this account, with their names and what each
 * alias resolves to. Asks no model anything: the session gets a prompt stream
 * that never sends a message, answers the request, and is closed.
 */
export async function supportedModels(cwd: string): Promise<ModelInfo[]> {
  const q = query({ prompt: (async function* () { await new Promise(() => {}); })(), options: { cwd, settingSources: [] } });
  try {
    return await q.supportedModels();
  } finally {
    q.close();
  }
}

/** Waits before each new try of a call the connection broke. */
const RETRY_WAITS_MS = [5_000, 20_000];

/** Connection failures only: a usage limit, a refusal or a bad request would fail the same way again. */
const CONNECTION_FAILED =
  /unable to connect to API|connection (error|reset|refused|closed|timed out)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i;

/**
 * Runs one agent. A call the connection broke is made again, unless the agent had started to
 * change files: a fresh session would not know what the broken one left half done.
 */
export async function runQuery(...args: Parameters<typeof queryOnce>): Promise<SDKResultSuccess> {
  const signal = args[3];
  let lostUsd = 0;
  for (let n = 0; ; n++) {
    const { result, failure, wrote, name } = await queryOnce(...args);
    if (!failure) return { ...result, total_cost_usd: result.total_cost_usd + lostUsd };
    const ms = RETRY_WAITS_MS[n];
    if (ms === undefined || wrote || signal?.aborted || !CONNECTION_FAILED.test(failure.reason)) throw failure.error;
    lostUsd += failure.costUsd;
    toolSink?.(`${name} › connection failed, trying again in ${ms / 1000}s`);
    await wait(ms, undefined, { signal }).catch(() => {
      throw failure.error; // cancelled while waiting
    });
  }
}

type Tried = { name: string; wrote: boolean } & (
  | { result: SDKResultSuccess; failure?: undefined }
  | { result?: undefined; failure: { error: AgentError; reason: string; costUsd: number } }
);

async function queryOnce(
  agent: AgentName,
  prompt: string,
  options: Options & { model: string },
  signal?: AbortSignal,
  /** The crew agent this call runs as; shown and recorded beside the role. */
  as?: string,
): Promise<Tried> {
  const name = as ?? DISPLAY[agent];
  const { controller: abortController, dispose } = linkedAbortController(signal);
  const started = Date.now();
  let result: SDKResultMessage | undefined;
  let error: string | undefined;
  let wrote = false;
  try {
    // strictMcpConfig: without it the account's claude.ai connectors (Gmail, …) load into every agent, tens of thousands of tokens each.
    for await (const message of query({ prompt, options: { ...options, strictMcpConfig: true, abortController } })) {
      if (message.type === "result") result = message;
      else if (message.type === "assistant")
        for (const block of message.message?.content ?? []) {
          if (block.type !== "tool_use") continue;
          if (block.name === "Edit" || block.name === "Write") wrote = true;
          toolSink?.(`${name} › ${toolLine(block.name, block.input as Record<string, unknown>, options.cwd)}`);
        }
    }
  } catch (err) {
    error = (err as Error).message;
  } finally {
    dispose();
  }

  const ok = !error && result?.subtype === "success" && !result.is_error;
  record({
    type: "agent",
    agent,
    ...(as ? { as } : {}),
    model: options.model,
    ok,
    ...(ok ? {} : { error: error ?? (result ? result.subtype : "no result") }),
    costUsd: result?.total_cost_usd ?? 0,
    turns: result?.num_turns ?? 0,
    durationMs: result?.duration_ms ?? Date.now() - started,
    usage: usageOf(result),
  });

  const failed = (message: string, reason = ""): Tried => ({ name, wrote, failure: { error: new AgentError(message), reason, costUsd: result?.total_cost_usd ?? 0 } });
  if (error) return failed(`${name} failed: ${error}`, error);
  if (!result) return failed(`${name} finished without a result.`);
  if (result.subtype !== "success") return failed(`${name} failed (${result.subtype}).`);
  if (result.is_error) return failed(`${name} failed (${result.subtype}).`, result.result);
  return { name, wrote, result };
}
