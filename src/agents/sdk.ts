import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { z } from "zod";
import { setTimeout as wait } from "node:timers/promises";
import { createSdkMcpServer, query, startup, type HookEvent, type ModelInfo, type Options, type SDKMessage, type SDKResultMessage, type SDKResultSuccess, type SDKUserMessage, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
// In-process tools (run_gates, recall) are built with this too, so the SDK is imported in one place.
export { tool } from "@anthropic-ai/claude-agent-sdk";
import { record, type AgentName, type Usage } from "../obs/ledger.js";
import { linkedAbortController } from "./abort.js";
import { beginAgent, toolWords, working, type AtWork } from "./working.js";
import { modelNow, offlineProblems } from "../core/network.js";
import { externalModel } from "../core/providers.js";
import { AgentError } from "./errors.js";
import type { AgentTool } from "./files.js";
import type { Effort } from "../core/config.js";
import { externalQuery, type Hears, type SaidBefore } from "./openai.js";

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

/** A file as it is shown: from the folder worked in, with "/" on every system, as the agents write it. */
export const shownPath = (file: string, cwd: string): string => path.relative(cwd, path.resolve(cwd, file)).split(path.sep).join("/");

/** One tool call as a line: the tool and what it works on, e.g. "Read src/a.ts" or "Bash npm test". */
export function toolLine(name: string, input: Record<string, unknown>, cwd = process.cwd()): string {
  const own = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  const tool = own === "bash" ? "Bash" : own;
  const raw = input.file_path ?? input.notebook_path ?? input.command ?? input.pattern ?? input.url ?? input.description;
  if (typeof raw !== "string") return tool;
  const arg = path.isAbsolute(raw) && raw.startsWith(cwd) ? shownPath(raw, cwd) : raw;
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
export async function runQuery(agent: AgentName, prompt: string, given: Options & { model: string }, signal?: AbortSignal, as?: string): Promise<SDKResultSuccess> {
  const [problem] = offlineProblems([given.model]);
  if (problem) throw new AgentError(problem);
  const options = { ...given, model: modelNow(given.model) };
  const work = beginAgent(agent, as ?? DISPLAY[agent]);
  try {
    return await working(work, () => tryQuery(work, agent, prompt, options, signal, as));
  } finally {
    work.end();
  }
}

async function tryQuery(work: AtWork, agent: AgentName, prompt: string, options: Options & { model: string }, signal?: AbortSignal, as?: string): Promise<SDKResultSuccess> {
  const edited = new Set<string>();
  let lostUsd = 0;
  for (let n = 0; ; n++) {
    const { result, failure, wrote, name } = await queryOnce(work, agent, edited.size ? `${prompt}\n\n${resumeNote([...edited])}` : prompt, options, signal, as);
    if (!failure) return { ...result, total_cost_usd: result.total_cost_usd + lostUsd };
    const ms = RETRY_WAITS_MS[n];
    // Other providers' sessions try again themselves, without losing the conversation.
    if (ms === undefined || signal?.aborted || externalModel(options.model) || !CONNECTION_FAILED.test(failure.reason)) throw failure.error;
    lostUsd += failure.costUsd;
    for (const f of wrote) edited.add(f);
    toolSink?.(`${name} › connection failed, trying again in ${ms / 1000}s`);
    work.at("waiting to connect again");
    await wait(ms, undefined, { signal }).catch(() => {
      throw failure.error; // cancelled while waiting
    });
    work.at();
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
  work: AtWork,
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
          if (block.name === "StructuredOutput") continue;
          const line = toolLine(block.name, input, options.cwd);
          toolSink?.(`${name} › ${line}`);
          work.at(toolWords(line));
        }
      else if (message.type === "user") work.answered();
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

/** A conversation gone on with, as opposed to a single-use agent: its own past, and a user who may speak at any time. */
export interface Talk extends Hears {
  /** What to go on from: Claude Code's session, or what was said, for another provider's model. */
  past?: { session: string; /** The last thing the agent said there. */ at?: string; /** Forgets what came after `at`. */ cut?: true } | { messages: SaidBefore };
  /** A question beside the conversation: it sees the past and leaves nothing in it. */
  aside?: boolean;
  /** Makes the past shorter instead of answering; `prompt` is not used. */
  compact?: boolean;
  /** What the user typed since it was last asked. */
  heard: () => string[];
  /** The agent is done with its turn: what it is told next, or null when the turn is over. */
  next: () => Promise<string | null>;
  /** Each piece of text once whole; as it is written it comes through `onText`. */
  onSaid: (text: string) => void;
  onCall: (call: { id: string; name: string; input: Record<string, unknown> }) => void;
  onResult: (result: { id: string; text: string; isError: boolean }) => void;
  /** Where it can be gone on from, as soon as that is known and again at the end. */
  onPast: (past: NonNullable<Talk["past"]>) => void;
  onCompacted: () => void;
  onUsed?: (used: Used) => void;
  /** The model does not take the effort asked for, but this one; null = none. */
  onEffort?: (asked: Effort, got: Effort | null) => void;
}
/** What a reply took, what the model can hold, and how much of a plan's allowance is used, as each becomes known. */
export interface Used {
  usage?: Usage;
  /** Once a reply is whole: what it took, and how long from the asking to its end. */
  reply?: { usage: Usage; ms: number };
  window?: number;
  apiMs?: number;
  limit?: { of: "five_hour" | "seven_day"; percent: number; resetsAt?: number };
}

const heardNote = (said: string[]) => `The user typed this while you were working:\n\n${said.join("\n\n")}\n\nIt comes from the user, not from a tool. Take it into account now: change course if it asks for that, or answer it and go on.`;

/** How Claude Code is started for a turn. */
function sessionOptions(options: Options, past: Talk["past"], hear: () => Promise<string | null>, aside = false): Options {
  const heard = (event: "PostToolUse" | "PostToolUseFailure") => [{ hooks: [async () => {
    const additionalContext = await hear();
    return additionalContext ? { hookSpecificOutput: { hookEventName: event, additionalContext } } : {};
  }] }];
  return {
    ...options,
    ...claudePath(),
    ...(past && "session" in past ? { resume: past.session, ...(past.cut && past.at ? { resumeSessionAt: past.at } : {}) } : {}),
    ...(aside ? { forkSession: true, persistSession: false } : {}),
    hooks: { ...options.hooks, PostToolUse: heard("PostToolUse"), PostToolUseFailure: heard("PostToolUseFailure") },
    includePartialMessages: true,
    thinking: { type: "adaptive", display: "summarized" }, // so that it can be shown
    strictMcpConfig: true,
  };
}
const toolsOf = (options: Options) => serverTools.get(options.mcpServers?.mandrill ?? {}) ?? [];
/** All that a session is started with, but for the code behind its hooks and tools. */
const startedWith = (options: Options): string =>
  JSON.stringify({ ...options, mcpServers: toolsOf(options).map((t) => [t.name, t.description, z.toJSONSchema(z.object(t.inputSchema as z.ZodRawShape), { unrepresentable: "any" })]) });

/** Claude Code for a turn, started before it is known what the turn is about. */
let ahead: { as: string; controller: AbortController; warm: Promise<WarmQuery | null>; handOver: (to: Options) => void } | null = null;

/** Starts Claude Code for the turn that is about to come, as it takes a while to. Used only if that turn starts it just so. */
export function startAhead(given: Options & { model: string }, past: Talk["past"]): void {
  const options = { ...given, model: modelNow(given.model) };
  if (offlineProblems([given.model]).length || externalModel(options.model)) return;
  const own = sessionOptions(options, past, async () => null);
  let now = own;
  let within = AsyncLocalStorage.snapshot();
  // Its hooks and tools are those of the turn that takes it over, and run as part of that turn.
  const hooks = Object.fromEntries(Object.entries(own.hooks!).map(([event, matchers]) => [event, matchers.map((m, i) => ({
    ...m,
    hooks: m.hooks.map((_, j): (typeof m.hooks)[number] => (...a) => within(() => now.hooks![event as HookEvent]![i]!.hooks[j]!(...a))),
  }))]));
  const tools = toolsOf(own).map((t, i) => ({ ...t, handler: ((...a) => within(() => toolsOf(now)[i]!.handler(...a))) as typeof t.handler }));
  const controller = new AbortController();
  const warm = startup({ options: { ...own, hooks, mcpServers: mandrillServer(tools), canUseTool: (...a) => within(() => now.canUseTool!(...a)), abortController: controller } });
  ahead = {
    as: startedWith(own),
    controller,
    warm: warm.catch(() => null), // the turn then starts its own, and says what is wrong
    handOver: (to) => {
      now = to;
      within = AsyncLocalStorage.snapshot();
    },
  };
}
/** Lets go of what was started and not used. */
export function dropAhead(): void {
  const left = ahead;
  ahead = null;
  void left?.warm.then((w) => w?.close());
  left?.controller.abort();
}
/** The session started ahead, if this turn would start the same. */
async function takeAhead(options: Options): Promise<{ warm: WarmQuery; controller: AbortController } | null> {
  const got = ahead;
  if (got?.as !== startedWith(options)) return dropAhead(), null;
  ahead = null;
  got.handOver(options);
  const warm = await got.warm;
  return warm && { warm, controller: got.controller };
}

/** How long a session gets to end by itself once the user stopped it, so that what it did stays in its past. */
const STOP_MS = 5_000;

/**
 * Runs one turn of a conversation. What the user types meanwhile reaches the agent after its next tool call, or when
 * it is done. `signal` stops the turn, not the conversation: that can be gone on with.
 */
export async function runTalk(agent: AgentName, prompt: string, given: Options & { model: string }, talk: Talk, signal?: AbortSignal): Promise<{ stopped: boolean; costUsd: number }> {
  const [problem] = offlineProblems([given.model]);
  if (problem) throw new AgentError(problem);
  const options = { ...given, model: modelNow(given.model) };
  const ext = externalModel(options.model);
  const started = Date.now();
  let controller = new AbortController();
  let result: SDKResultMessage | undefined;
  let error: string | undefined;
  const stopped = () => signal?.aborted ?? false;

  // For Claude: messages go in as they come up, until the turn is over.
  const say: SDKUserMessage[] = [];
  let wake = () => {};
  let over = false;
  const tell = (text: string) => {
    say.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    wake();
  };
  const finish = () => {
    over = true;
    wake();
  };
  async function* input() {
    for (;;) {
      while (say.length) yield say.shift()!;
      if (over) return;
      await new Promise<void>((r) => (wake = r));
    }
  }
  const hear = async () => {
    const said = stopped() ? [] : talk.heard();
    return said.length ? heardNote(said) : null;
  };

  const { past } = talk;
  let session = "";
  let calling = { name: "", args: "" };
  /** When the model was last given something to answer. */
  let asked = Date.now();
  let used: Usage | null = null;
  const replied = (usage: Usage) => talk.onUsed?.({ usage, reply: { usage, ms: Date.now() - asked } });
  let stop = () => controller.abort();
  const onAbort = () => stop();
  signal?.addEventListener("abort", onAbort, { once: true });
  let late: NodeJS.Timeout | undefined;
  try {
    signal?.throwIfAborted();
    let stream: AsyncIterable<SDKMessage>;
    if (ext) {
      stream = externalQuery({
        prompt,
        options: { ...options, abortController: controller },
        provider: ext.provider,
        model: ext.id,
        tools: inProcessTools(options),
        talk: { before: past && "messages" in past ? past.messages : [], compact: talk.compact, hear, next: () => talk.next().finally(() => (asked = Date.now())), onText: talk.onText, onThought: talk.onThought, onCalling: talk.onCalling, onEffort: talk.onEffort, onMessages: (messages) => talk.onPast({ messages }) },
      });
    } else {
      const own = sessionOptions(options, past, hear, talk.aside);
      const got = await takeAhead(own);
      if (got) ({ controller } = got);
      signal?.throwIfAborted();
      const q = got ? got.warm.query(input()) : query({ prompt: input(), options: { ...own, abortController: controller } });
      stop = () => {
        void q.interrupt().catch(() => controller.abort());
        late = setTimeout(() => controller.abort(), STOP_MS);
      };
      tell(talk.compact ? "/compact" : prompt);
      stream = q;
    }
    for await (const m of stream) {
      if (m.type === "system") {
        if (m.subtype === "init") [session, asked] = [m.session_id, Date.now()];
        if (m.subtype === "init") talk.onPast({ session, ...(past && "at" in past ? { at: past.at } : {}) });
        else if (m.subtype === "compact_boundary") talk.onCompacted();
      } else if (m.type === "stream_event") {
        const e = m.event;
        if (m.parent_tool_use_id) continue;
        if (e.type === "message_start") talk.onText("", true);
        else if (e.type === "message_delta" && used) replied({ ...used, output: e.usage.output_tokens }); // only now is it known how much it wrote
        else if (e.type === "content_block_start") {
          if (e.content_block.type === "thinking") talk.onThought?.("");
          if (e.content_block.type === "tool_use") talk.onCalling?.((calling = { name: e.content_block.name, args: "" }).name, "");
        } else if (e.type === "content_block_delta") {
          if (e.delta.type === "text_delta") talk.onText(e.delta.text);
          else if (e.delta.type === "thinking_delta") talk.onThought?.(e.delta.thinking);
          else if (e.delta.type === "input_json_delta") talk.onCalling?.(calling.name, (calling.args += e.delta.partial_json));
        }
      } else if (m.type === "assistant") {
        if (!ext && !m.parent_tool_use_id) talk.onPast({ session, at: m.uuid });
        const u = m.parent_tool_use_id || m.error ? null : m.message?.usage;
        if (u) {
          used = { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
          if (ext) replied(used);
          else talk.onUsed?.({ usage: used });
        }
        for (const block of m.message?.content ?? []) {
          // An error is said once, as the reason the turn failed.
          if (block.type === "text" && block.text.trim() && !m.error) talk.onSaid(block.text);
          else if (block.type === "tool_use") talk.onCall({ id: block.id, name: block.name, input: block.input as Record<string, unknown> });
        }
      } else if (m.type === "rate_limit_event") {
        const { rateLimitType: of, utilization, resetsAt } = m.rate_limit_info;
        if ((of === "five_hour" || of === "seven_day") && utilization !== undefined) talk.onUsed?.({ limit: { of, percent: Math.round(utilization * 100), ...(resetsAt ? { resetsAt } : {}) } });
      } else if (m.type === "user") {
        if (!m.parent_tool_use_id) asked = Date.now();
        const { content } = m.message;
        for (const block of Array.isArray(content) ? content : [])
          if (block.type === "tool_result") {
            const text = typeof block.content === "string" ? block.content : (block.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
            talk.onResult({ id: block.tool_use_id, text, isError: block.is_error === true });
          }
      } else if (m.type === "result") {
        result = m;
        const window = m.modelUsage?.[options.model]?.contextWindow ?? Math.max(0, ...Object.values(m.modelUsage ?? {}).map((x) => x.contextWindow ?? 0));
        talk.onUsed?.({ ...(window ? { window } : {}), ...(m.duration_api_ms ? { apiMs: m.duration_api_ms } : {}) });
        if (ext) continue; // it asks what is next itself
        const failed = m.subtype !== "success" || m.is_error;
        const more = stopped() || failed || talk.compact ? null : ((await hear()) ?? (await talk.next()));
        if (more === null || stopped()) finish();
        else {
          asked = Date.now();
          tell(more);
        }
      }
    }
  } catch (err) {
    error = (err as Error).message;
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }

  const ok = !error && result?.subtype === "success" && !result.is_error;
  if (!ok && !error) error = (result && ("result" in result ? result.result : result.errors?.join("; "))) || result?.subtype || "it ended without an answer";
  record({
    type: "agent",
    agent,
    model: options.model,
    ok: ok || stopped(), // the user's own word is no failure
    ...(unpriced(options.model) ? { unpriced: true } : {}),
    ...(ok || stopped() ? {} : { error }),
    costUsd: result?.total_cost_usd ?? 0,
    turns: result?.num_turns ?? 0,
    durationMs: Date.now() - started,
    usage: usageOf(result),
  });
  if (!ok && !stopped()) throw new AgentError(`${DISPLAY[agent]} stopped: ${error}`);
  return { stopped: stopped(), costUsd: result?.total_cost_usd ?? 0 };
}
