import { query, type Options, type SDKResultMessage, type SDKResultSuccess } from "@anthropic-ai/claude-agent-sdk";
// In-process tools (worker.ts run_gates) are built here too, so the SDK is imported in one place.
export { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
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
  silverback: "Silverback",
  gibbon: "Gibbon",
  capuchin: "Capuchin",
  macaque: "Macaque",
  team: "Team lead",
};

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

export async function runQuery(
  agent: AgentName,
  prompt: string,
  options: Options & { model: string },
  signal?: AbortSignal,
): Promise<SDKResultSuccess> {
  const { controller: abortController, dispose } = linkedAbortController(signal);
  const started = Date.now();
  let result: SDKResultMessage | undefined;
  let error: string | undefined;
  try {
    for await (const message of query({ prompt, options: { ...options, abortController } })) {
      if (message.type === "result") result = message;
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
    model: options.model,
    ok,
    ...(ok ? {} : { error: error ?? (result ? result.subtype : "no result") }),
    costUsd: result?.total_cost_usd ?? 0,
    turns: result?.num_turns ?? 0,
    durationMs: result?.duration_ms ?? Date.now() - started,
    usage: usageOf(result),
  });

  if (error) throw new AgentError(`${DISPLAY[agent]} failed: ${error}`);
  if (!result) throw new AgentError(`${DISPLAY[agent]} finished without a result.`);
  if (result.subtype !== "success" || result.is_error) throw new AgentError(`${DISPLAY[agent]} failed (${result.subtype}).`);
  return result;
}
