import path from "node:path";
import { z } from "zod";
import { setTimeout as wait } from "node:timers/promises";
import { createSdkMcpServer, query, type ModelInfo, type Options, type SDKResultMessage, type SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
// In-process tools (run_gates, recall) are built with this too, so the SDK is imported in one place.
export { tool } from "@anthropic-ai/claude-agent-sdk";
import { record, type AgentName, type Usage } from "../obs/ledger.js";
import { linkedAbortController } from "./abort.js";
import { modelNow, offlineProblems } from "../core/network.js";
import { externalModel } from "../core/providers.js";
import { AgentError } from "./errors.js";
import type { AgentTool } from "./files.js";
import { externalQuery } from "./openai.js";

/**
 * The one place Mandrill calls a model: Claude through the Agent SDK, other
 * providers' models through openai.ts. Every agent calls this: it links
 * cancellation, drains the message stream, records the call in the
 * ledger (cost, turns, time, tokens — also for failed calls) and returns the
 * successful result, or throws AgentError.
 */

const DISPLAY: Record<AgentName, string> = {
  bonobo: "Bonobo",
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
  vervet: "Vervet",
  team: "Team lead",
};

/** Mandrill's in-process tools as MCP servers. alwaysLoad: else they may wait behind tool search, which no agent has. */
export const mandrillServer = (tools: InProcessTools) => {
  const mandrill = createSdkMcpServer({ name: "mandrill", tools, alwaysLoad: true });
  serverTools.set(mandrill, tools);
  return { mandrill };
};
type InProcessTools = NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>;
/** Each server's tools, for the providers that do not go through the SDK. */
const serverTools = new WeakMap<object, InProcessTools>();

/** The in-process tools of an agent's options, under the names the SDK gives them. */
const inProcessTools = (options: Options): AgentTool[] =>
  Object.entries(options.mcpServers ?? {}).flatMap(([server, s]) =>
    (serverTools.get(s) ?? []).map((t) => ({
      name: `mcp__${server}__${t.name}`,
      description: t.description,
      input: z.object(t.inputSchema as z.ZodRawShape),
      run: async (input) => {
        const r = await t.handler(input as never, {});
        const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
        if (r.isError) throw new Error(text);
        return text;
      },
    })),
  );

/** Names Claude Code's program where the Agent SDK's own copy is not installed, as in the desktop app. */
export const CLAUDE_ENV = "MANDRILL_CLAUDE_PATH";
const claudePath = (): Options => (process.env[CLAUDE_ENV] ? { pathToClaudeCodeExecutable: process.env[CLAUDE_ENV] } : {});

let toolSink: ((line: string) => void) | null = null;

/** Where each agent's tool calls go as they happen ("Capuchin › Edit src/a.ts"); null for nowhere. */
export function traceTools(sink: ((line: string) => void) | null): void {
  toolSink = sink;
}

/** One tool call as a line: the tool and what it works on, e.g. "Read src/a.ts" or "Bash npm test". */
export function toolLine(name: string, input: Record<string, unknown>, cwd = process.cwd()): string {
  const own = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  const tool = own === "bash" ? "Bash" : own;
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
  const q = query({ prompt: (async function* () { await new Promise(() => {}); })(), options: { cwd, settingSources: [], ...claudePath() } });
  try {
    return await q.supportedModels();
  } finally {
    q.close();
  }
}

/** Whether what a call to this model cost cannot be known, so $0 is not its price. */
function unpriced(model: string): boolean {
  const ext = externalModel(model);
  return !!ext && ext.provider.keyEnv !== null && !ext.provider.reportsCost && !ext.provider.prices[ext.id];
}

/** Waits before each new try of a call the connection broke. */
const RETRY_WAITS_MS = [5_000, 20_000];

/** Connection failures only: a usage limit, a refusal or a bad request would fail the same way again. */
const CONNECTION_FAILED =
  /unable to connect to API|connection (error|reset|refused|closed|timed out)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i;

/**
 * Runs one agent. A call the connection broke is made again. Files the broken session changed stay as
 * they are, so the new one, which remembers nothing, is told which they are and to go on from there.
 */
export async function runQuery(...args: Parameters<typeof queryOnce>): Promise<SDKResultSuccess> {
  const [agent, prompt, given, signal, as] = args;
  const [problem] = offlineProblems([given.model]);
  if (problem) throw new AgentError(problem);
  const options = { ...given, model: modelNow(given.model) };
  const edited = new Set<string>();
  let lostUsd = 0;
  for (let n = 0; ; n++) {
    const { result, failure, wrote, name } = await queryOnce(agent, edited.size ? `${prompt}\n\n${resumeNote([...edited])}` : prompt, options, signal, as);
    if (!failure) return { ...result, total_cost_usd: result.total_cost_usd + lostUsd };
    const ms = RETRY_WAITS_MS[n];
    // Other providers' sessions try again themselves, without losing the conversation.
    if (ms === undefined || signal?.aborted || externalModel(options.model) || !CONNECTION_FAILED.test(failure.reason)) throw failure.error;
    lostUsd += failure.costUsd;
    for (const f of wrote) edited.add(f);
    toolSink?.(`${name} › connection failed, trying again in ${ms / 1000}s`);
    await wait(ms, undefined, { signal }).catch(() => {
      throw failure.error; // cancelled while waiting
    });
  }
}

const resumeNote = (files: string[]) =>
  [
    "<interrupted_session>",
    "An earlier session at this same task lost its connection partway. It had begun to change these files, and what it wrote is still in them:",
    ...files.map((f) => `- ${f}`),
    "Read them first. Keep what is right, finish what is half done, and do not make the same change twice. Your report covers the whole task, that session's changes included.",
    "</interrupted_session>",
  ].join("\n");

/** `wrote`: the files the agent asked to edit or write. */
type Tried = { name: string; wrote: string[] } & (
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
  const wrote: string[] = [];
  try {
    const ext = externalModel(options.model);
    // strictMcpConfig: without it the account's claude.ai connectors (Gmail, …) load into every agent, tens of thousands of tokens each.
    const stream = ext
      ? externalQuery({ prompt, options: { ...options, abortController }, provider: ext.provider, model: ext.id, tools: inProcessTools(options) })
      : query({ prompt, options: { ...options, ...claudePath(), strictMcpConfig: true, abortController } });
    for await (const message of stream) {
      if (message.type === "result") result = message;
      else if (message.type === "assistant")
        for (const block of message.message?.content ?? []) {
          if (block.type !== "tool_use") continue;
          const input = block.input as Record<string, unknown>;
          if ((block.name === "Edit" || block.name === "Write") && typeof input.file_path === "string") wrote.push(path.relative(options.cwd ?? process.cwd(), path.resolve(options.cwd ?? process.cwd(), input.file_path)));
          // Handing in the result is the end of every call, not something it did.
          if (block.name !== "StructuredOutput") toolSink?.(`${name} › ${toolLine(block.name, input, options.cwd)}`);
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
    ...(unpriced(options.model) ? { unpriced: true } : {}),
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
