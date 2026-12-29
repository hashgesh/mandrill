import http from "node:http";
import https from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { EFFORT_LEVELS } from "../core/config.js";
import { connection } from "../core/network.js";
import { externalModel, providerKey, type Provider } from "../core/providers.js";
import { fileTools, type AgentTool } from "./files.js";
import { STRUCTURED_OUTPUT_TOOL } from "./policy.js";

/**
 * One agent session on a provider that speaks an OpenAI wire format: the counterpart of the Agent SDK's
 * `query` for the options Mandrill's agents use. It yields the same messages, so runQuery (sdk.ts), its only
 * caller, treats both alike. The tool policy is the agent's own PreToolUse hook, asked before every call;
 * without a hook, nothing but the report is allowed.
 */

type Effort = (typeof EFFORT_LEVELS)[number];
type Json = Record<string, any>;

interface ToolCall {
  id: string;
  name: string;
  /** The arguments as the model wrote them. */
  args: string;
}
interface Reply {
  text: string;
  calls: ToolCall[];
}
/** Tokens of one response; `input` does not include `cacheRead`. */
interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
}

/** Told while a reply is on its way. */
export interface Hears {
  /** Text as it is written; `start`: a reply was asked for, also again after a broken connection. */
  onText: (part: string, start?: boolean) => void;
  /** The model's thinking in words, as far as it shows it; "" = it thinks. */
  onThought?: (part: string) => void;
  /** It writes a call of this tool; `args`: as much of them as is there. */
  onCalling?: (tool: string, args: string) => void;
}

/** What to ask a model for that is to think this much, in turn: which levels it takes is known only by asking. */
const effortsFrom = (effort: Effort): string[] => (effort === "max" ? ["max", "xhigh", "high"] : effort === "xhigh" ? ["xhigh", "high"] : [effort]);

/** One conversation in one wire format. */
interface Wire {
  path: string;
  /** `streamed`: with what asks for the model's thinking in words too, where that is asked for. */
  body(effort: string | null, streamed?: boolean): Json;
  /** Adds the model's reply to the conversation; throws when the response holds none. */
  read(res: Json): Reply;
  answer(call: ToolCall, text: string): void;
  say(text: string): void;
  tokens(res: Json): Tokens;
  /** Answers a refused request by asking for less; false = nothing to change. */
  relax(error: string): boolean;
  /** What asks for the reply as it is written, and what puts its events together into the whole one; null while it is not over. */
  streams: { body: Json; gather: (on: Hears) => { take: (event: Json) => void; whole: () => Json | null } };
  /** What was said, as it is sent. */
  said: Json[];
  /** Shortens the oldest tool results until `keep` characters of them are left; whether that changed anything. */
  prune(keep: number): boolean;
}

/** What was said in a conversation, in its provider's own format. */
export type SaidBefore = Record<string, unknown>[];

const REMOVED = "(removed to save room; call the tool again if this is needed)";
/** `text`: where an item holds a tool's result, if it is one. */
function pruneResults(said: Json[], keep: number, isResult: (m: Json) => boolean, field: string): boolean {
  let changed = false;
  for (const m of [...said].reverse()) {
    if (!isResult(m) || m[field] === REMOVED) continue;
    if ((keep -= String(m[field]).length) >= 0) continue;
    m[field] = REMOVED;
    changed = true;
  }
  return changed;
}

const schemaOf = (t: AgentTool): Json => {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(t.input, { io: "input" }) as Json;
  return schema;
};
const n = (v: unknown): number => (typeof v === "number" ? v : 0);

function chatWire(model: string, system: string, before: Json[], prompt: string, tools: (AgentTool & { schema: Json })[]): Wire {
  /** Some servers do not know the option that tells the tokens of a streamed reply. */
  let counted = true;
  const messages: Json[] = [...before, { role: "user", content: prompt }];
  return {
    path: "/chat/completions",
    body: (effort) => ({
      model,
      messages: [{ role: "system", content: system }, ...messages],
      tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } })),
      ...(effort ? { reasoning_effort: effort } : {}),
    }),
    read(res) {
      const m = res.choices?.[0]?.message as Json | undefined;
      if (!m) throw new Error("the response holds no message");
      // Kept: what providers want back. Reasoning belongs to the tool calls that follow it, and Gemini signs each call.
      const kept = ["tool_calls", "reasoning_details", "reasoning_content"].filter((k) => m[k]?.length);
      messages.push({ role: "assistant", content: m.content ?? "", ...Object.fromEntries(kept.map((k) => [k, m[k]])) });
      return {
        text: typeof m.content === "string" ? m.content : "",
        calls: ((m.tool_calls ?? []) as Json[]).map((c) => ({ id: c.id, name: c.function?.name ?? "", args: c.function?.arguments ?? "" })),
      };
    },
    answer: (call, text) => void messages.push({ role: "tool", tool_call_id: call.id, content: text }),
    say: (text) => void messages.push({ role: "user", content: text }),
    tokens({ usage: u }) {
      const cacheRead = n(u?.prompt_tokens_details?.cached_tokens) || n(u?.prompt_cache_hit_tokens);
      return { input: Math.max(n(u?.prompt_tokens) - cacheRead, 0), output: n(u?.completion_tokens), cacheRead };
    },
    relax(error) {
      if (!counted || !/stream_options/i.test(error)) return false;
      counted = false;
      return true;
    },
    streams: {
      get body() {
        return { stream: true, ...(counted ? { stream_options: { include_usage: true } } : {}) };
      },
      gather: gatherChat,
    },
    said: messages,
    prune: (keep) => pruneResults(messages, keep, (m) => m.role === "tool", "content"),
  };
}

function responsesWire(model: string, system: string, before: Json[], prompt: string, tools: (AgentTool & { schema: Json })[]): Wire {
  const input: Json[] = [...before, { role: "user", content: prompt }];
  // Nothing is stored at the provider, so the model's reasoning comes back encrypted, to be sent again.
  let encrypted = true;
  /** Some models, and some accounts, get no summary of the thinking. */
  let summed = true;
  return {
    path: "/responses",
    body: (effort, streamed) => ({
      model,
      instructions: system,
      input,
      tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.schema, strict: false })),
      store: false,
      ...(encrypted ? { include: ["reasoning.encrypted_content"] } : {}),
      ...(effort ? { reasoning: { effort, ...(streamed && summed ? { summary: "auto" } : {}) } } : {}),
    }),
    read(res) {
      if (!Array.isArray(res.output)) throw new Error("the response holds no output");
      const output = res.output as Json[];
      // Reasoning that is neither stored nor encrypted cannot be sent back.
      input.push(...output.filter((o) => o.type !== "reasoning" || o.encrypted_content));
      return {
        text: output.filter((o) => o.type === "message").flatMap((o) => (o.content ?? []) as Json[]).map((c) => c.text ?? "").join(""),
        calls: output.filter((o) => o.type === "function_call").map((o) => ({ id: o.call_id, name: o.name, args: o.arguments ?? "" })),
      };
    },
    answer: (call, text) => void input.push({ type: "function_call_output", call_id: call.id, output: text }),
    say: (text) => void input.push({ role: "user", content: text }),
    tokens({ usage: u }) {
      const cacheRead = n(u?.input_tokens_details?.cached_tokens);
      return { input: Math.max(n(u?.input_tokens) - cacheRead, 0), output: n(u?.output_tokens), cacheRead };
    },
    relax(error) {
      if (summed && /summar/i.test(error)) return !(summed = false);
      if (!encrypted || !/encrypted/i.test(error)) return false;
      encrypted = false;
      return true;
    },
    streams: {
      body: { stream: true },
      gather: ({ onText, onThought, onCalling }) => {
        let calling = { name: "", args: "" };
        let whole: Json | null = null;
        return {
          take: (e) => {
            if (e.type === "response.output_text.delta") onText(String(e.delta ?? ""));
            else if (e.type === "response.reasoning_summary_text.delta") onThought?.(String(e.delta ?? ""));
            else if (e.type === "response.reasoning_summary_text.done") onThought?.("\n\n");
            else if (e.type === "response.output_item.added" && e.item?.type === "reasoning") onThought?.("");
            else if (e.type === "response.output_item.added" && e.item?.type === "function_call") onCalling?.((calling = { name: String(e.item.name), args: "" }).name, "");
            else if (e.type === "response.function_call_arguments.delta") onCalling?.(calling.name, (calling.args += String(e.delta ?? "")));
            else if (e.type === "response.completed" || e.type === "response.incomplete") whole = e.response as Json;
            else if (e.type === "response.failed") whole = { error: e.response?.error ?? { message: "the response failed" } };
            else if (e.type === "error") whole = { error: e.error ?? { message: e.message, code: e.code } };
          },
          whole: () => whole,
        };
      },
    },
    said: input,
    prune: (keep) => pruneResults(input, keep, (m) => m.type === "function_call_output", "output"),
  };
}

/** Puts a streamed chat completion together as the one it would have been unstreamed. */
function gatherChat({ onText, onThought, onCalling }: Hears) {
  const message: Json = { role: "assistant", content: "" };
  const calls: Json[] = [];
  let usage: Json | undefined;
  let error: unknown;
  let over = false;
  return {
    take(e: Json) {
      if (e.error) error = e.error;
      if (e.usage) usage = e.usage as Json;
      const choice = e.choices?.[0] as Json | undefined;
      if (choice?.finish_reason) over = true;
      const { content, tool_calls, reasoning, reasoning_content, reasoning_details } = (choice?.delta ?? {}) as Json;
      if (typeof content === "string" && content) {
        message.content += content;
        onText(content);
      }
      // Each server has its own name for it; some send it under two.
      const thought = [reasoning_content, reasoning].find((t) => typeof t === "string" && t);
      if (thought) onThought?.(thought as string);
      if (typeof reasoning_content === "string") message.reasoning_content = (message.reasoning_content ?? "") + reasoning_content;
      if (Array.isArray(reasoning_details)) message.reasoning_details = [...(message.reasoning_details ?? []), ...reasoning_details];
      for (const part of (tool_calls ?? []) as Json[]) {
        // Without an index, a new id begins a new call.
        const at = typeof part.index === "number" ? part.index : part.id && calls.at(-1)?.id !== part.id ? calls.length : Math.max(0, calls.length - 1);
        const { index: _index, function: f, ...rest } = part;
        const call = (calls[at] ??= { type: "function", function: { name: "", arguments: "" } });
        for (const [k, v] of Object.entries(rest)) if (v) call[k] = v;
        if (f?.name) call.function.name = f.name;
        if (f?.arguments) call.function.arguments += f.arguments;
        onCalling?.(call.function.name, call.function.arguments);
      }
    },
    whole: (): Json | null => {
      if (error) return { error };
      if (!over) return null;
      const all = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id ?? `call_${i}` }));
      return { choices: [{ message: { ...message, ...(all.length ? { tool_calls: all } : {}) } }], usage };
    },
  };
}

/** The data of each server-sent event, as it comes in. */
function eventsOf(take: (event: Json) => void): (chunk: string) => void {
  let rest = "";
  return (chunk) => {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop()!;
    for (const line of lines) {
      const data = /^data: ?(.*)$/.exec(line)?.[1];
      if (!data || data === "[DONE]") continue;
      try {
        take(JSON.parse(data) as Json);
      } catch {
        // A comment or something of the server's own.
      }
    }
  };
}

/** One HTTP exchange. Not `fetch`, which gives up on a response that takes longer than five minutes to start. */
export function request(p: Provider, method: "GET" | "POST", route: string, body?: Json, signal?: AbortSignal, stream?: ReturnType<Wire["streams"]["gather"]>): Promise<{ status: number; retryAfter: number; json: Json | null; text: string }> {
  const url = new URL(p.baseUrl + route);
  const data = body && JSON.stringify(body);
  const key = providerKey(p);
  if (key === undefined) return Promise.reject(new Error(`${p.name} needs an API key: set ${p.keyEnv}`));
  return new Promise((resolve, reject) => {
    // Redirects are not followed, so the key never goes to another address.
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      { method, signal, ...connection(url), headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        // A server that does not stream answers whole, and one that refuses says why.
        const streamed = stream && res.statusCode === 200 && /event-stream/.test(res.headers["content-type"] ?? "");
        if (streamed) {
          const take = eventsOf(stream.take);
          const decoder = new TextDecoder();
          res.on("data", (c: Buffer) => take(decoder.decode(c, { stream: true })));
          res.on("end", () => take("\n"));
        } else res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Json | null = null;
          if (streamed) {
            json = stream.whole();
            return json ? resolve({ status: 200, retryAfter: 0, json, text: JSON.stringify(json.error ?? "") }) : reject(new Error("the connection closed before the reply was whole"));
          }
          try {
            json = JSON.parse(text) as Json;
          } catch {
            // The caller reports the text.
          }
          resolve({ status: res.statusCode ?? 0, retryAfter: Number(res.headers["retry-after"]) || 0, json, text });
        });
      },
    );
    req.setTimeout(30 * 60_000, () => req.destroy(new Error("no answer for 30 minutes")));
    req.on("error", reject);
    req.end(data);
  });
}

/** What a failed response says, short and without the key. */
export function errorText(p: Provider, res: { status: number; json: Json | null; text: string }): string {
  const e = res.json?.error ?? (Array.isArray(res.json) ? res.json[0]?.error : undefined);
  const said = String((typeof e === "string" ? e : e?.message) ?? res.text).trim();
  const key = providerKey(p);
  return `${res.status} ${(key ? said.replaceAll(key, "[key]") : said).slice(0, 400)}`;
}

const RETRY_WAITS_MS = [2_000, 10_000, 30_000, 60_000];
const MAX_RETRY_AFTER_MS = 120_000;
/** Replies without a tool call that are answered with a reminder before the session is given up. */
const MAX_REMINDERS = 3;
/** Reports that do not fit the schema before the session is given up: a model that cannot write one never will. */
const MAX_BAD_REPORTS = 5;
/** Bytes of one tool result; more would crowd out the rest of the conversation. */
const MAX_RESULT = 100_000;

const unpricedWarned = new Set<string>();

export interface ExternalQuery {
  prompt: string;
  options: Options;
  provider: Provider;
  /** The model's id at the provider. */
  model: string;
  /** Mandrill's in-process tools (recall, run_gates), under their MCP names. */
  tools: AgentTool[];
  /** A conversation rather than a single-use agent (runTalk, sdk.ts): plain text is its answer, and there is no report. */
  talk?: Hears & {
    onEffort?: (asked: Effort, got: Effort | null) => void;
    before: SaidBefore;
    compact?: boolean;
    /** What the user typed since it was last asked, as it is put to the model. */
    hear: () => Promise<string | null>;
    /** What it is told once it is done, or null. */
    next: () => Promise<string | null>;
    onMessages: (said: SaidBefore) => void;
  };
}

/** Characters of a conversation at which old tool results go, and what is kept of them then, or when even that was too much. */
const LONG = 400_000;
const KEEP_RESULTS = 150_000;
const KEEP_FEW = 20_000;
const TOO_LONG = /context.{0,20}(?:length|window|size|limit)|too (?:long|many tokens|large)|maximum.{0,30}tokens|exceed.{0,40}tokens/i;
const COMPACT = `Write a summary of this conversation that you will go on from instead of it: nothing else of it is kept. Say what the user asked for, in their words where it matters, and every rule or wish of theirs that still counts; what was done, with the files and names it touched; what was found out; what is open and comes next. Reply with the summary only.`;

export async function* externalQuery({ prompt, options, provider, model, tools: own, talk }: ExternalQuery): AsyncGenerator<SDKMessage> {
  const started = Date.now();
  const cwd = options.cwd ?? process.cwd();
  const signal = options.abortController?.signal;
  const offered = Array.isArray(options.tools) ? options.tools : [];
  const files = offered.length ? fileTools(cwd, signal) : [];
  const missing = offered.filter((name) => !files.some((t) => t.name === name));
  if (missing.length) throw new Error(`${provider.name} models cannot use ${missing.join(", ")}`);

  const reportSchema = (options.outputFormat?.schema ?? { type: "object" }) as Json;
  const report: AgentTool = {
    name: STRUCTURED_OUTPUT_TOOL,
    description: "Returns your final result. Call it exactly once, when the work is finished.",
    input: z.fromJSONSchema(reportSchema as Parameters<typeof z.fromJSONSchema>[0]) as AgentTool["input"],
    run: async () => "Received.",
  };
  const tools = [...files.filter((t) => offered.includes(t.name)), ...own, ...(talk ? [] : [report])].map((t) => ({ ...t, schema: t === report ? reportSchema : schemaOf(t) }));

  const system = [
    typeof options.systemPrompt === "string" ? options.systemPrompt : "",
    talk ? `You work in ${cwd}; paths may be relative to it. To do something, call the tool for it rather than saying that you will. A reply without a tool call ends your turn.` : `You work through tool calls. ${files.length ? `The repository is at ${cwd}; paths may be relative to it. ` : ""}When you are finished, call ${STRUCTURED_OUTPUT_TOOL} with your result: nothing you write as plain text is read.`,
  ].join("\n\n");
  const wire = (provider.api === "responses" ? responsesWire : chatWire)(model, system, (talk?.before ?? []) as Json[], talk?.compact ? COMPACT : prompt, tools);
  if (talk && !talk.compact) talk.onMessages(wire.said); // kept also when the user stops the first reply
  const efforts: (string | null)[] = [...(options.effort ? effortsFrom(options.effort as Effort) : []), null];

  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const price = provider.prices[model];
  let costUsd = 0;
  let turns = 0;
  let apiMs = 0;
  const result = (subtype: string, more: Json = {}) =>
    ({ type: "result", subtype, is_error: subtype !== "success", total_cost_usd: costUsd, num_turns: turns, duration_ms: Date.now() - started, duration_api_ms: apiMs, usage, result: "", ...more }) as unknown as SDKMessage;

  let toldEffort = false;
  /** The model was asked with less than the user set: said, not done quietly. */
  const tookEffort = (asked: Effort, got: string | null) => {
    if (toldEffort) return;
    toldEffort = true;
    if (talk) return talk.onEffort?.(asked, got as Effort | null);
    const line = `mandrill: ${effortNote(`${provider.name}/${model}`, asked, got)}`;
    if (!effortWarned.has(line)) process.emitWarning(line);
    effortWarned.add(line);
  };

  /** One response, asked for again when the provider was busy or the connection broke; the conversation is kept. */
  const respond = async (): Promise<Json> => {
    for (let tries = 0; ; ) {
      let failure: string;
      let retryAfter = 0;
      try {
        const stream = talk && !talk.compact ? wire.streams : undefined;
        if (stream) talk!.onText("", true);
        const res = await request(provider, "POST", wire.path, { ...wire.body(efforts[0]!, !!stream), ...stream?.body }, signal, stream?.gather(talk!));
        // Some report a failure inside a 200.
        const inner = res.json?.error ?? res.json?.choices?.[0]?.error;
        if (res.status === 200 && res.json && !inner) {
          if (options.effort && efforts[0] !== options.effort) tookEffort(options.effort as Effort, efforts[0]!);
          return res.json;
        }
        const status = res.status === 200 ? Number(inner?.code) || 500 : res.status;
        failure = errorText(provider, { status, json: inner ? { error: inner } : res.json, text: res.text });
        if (status === 400 || status === 422) {
          if (wire.relax(failure)) continue;
          if (talk && TOO_LONG.test(failure) && wire.prune(KEEP_FEW)) continue;
          // Few models take the highest levels, and not all say plainly that this is what they refuse.
          if (efforts.length > 1 && (/^(?:xhigh|max)$/.test(efforts[0]!) || /reasoning|effort|think/i.test(failure))) {
            efforts.shift();
            continue;
          }
        }
        const busy = status === 408 || status === 409 || status === 429 || status >= 500;
        if (!busy || /insufficient_quota|exceeded your current quota|billing/i.test(res.text)) {
          if (status !== 401) throw new Fatal(failure);
          refusedBy.add(provider.name);
          throw new Fatal(`${failure} (${provider.keyEnv ? "its key was not accepted" : "it wants a key"}: /providers in mandrill sets it${provider.keyEnv ? `, or ${provider.keyEnv}` : ""})`);
        }
        retryAfter = res.retryAfter * 1000;
      } catch (err) {
        if (err instanceof Fatal || signal?.aborted) throw err;
        failure = (err as Error).message || String((err as { code?: unknown }).code ?? err);
      }
      const ms = RETRY_WAITS_MS[tries++];
      if (ms === undefined) throw new Fatal(failure);
      await wait(Math.min(Math.max(ms, retryAfter), MAX_RETRY_AFTER_MS), undefined, { signal });
    }
  };

  /** Runs one call; returns what the model is told, and the report when this was a valid one. */
  const run = async (call: ToolCall): Promise<{ text: string; report?: Json }> => {
    const tool = tools.find((t) => t.name === call.name);
    if (!tool) return { text: `Error: there is no tool ${call.name}. You have: ${tools.map((t) => t.name).join(", ")}.` };
    let raw: unknown;
    try {
      raw = JSON.parse(call.args || "{}");
    } catch (err) {
      return { text: `Error: the arguments are not valid JSON (${(err as Error).message}).` };
    }
    // Models often send null for what they leave out; in a report null may be meant.
    if (tool.name !== report.name && raw && typeof raw === "object") raw = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
    const parsed = tool.input.safeParse(raw);
    if (!parsed.success) return { text: `Error: the arguments do not fit the tool's schema:\n${z.prettifyError(parsed.error)}` };
    if (tool.name === report.name) return { text: "Received.", report: parsed.data };
    const ruling = await judged(options, call.id, tool.name, parsed.data, cwd);
    if (typeof ruling === "string") return { text: `Error: ${ruling}` };
    try {
      const text = await tool.run(ruling.input);
      return { text: text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n(cut: ${text.length} characters in all)` : text };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { text: `Error: ${(err as Error).message}` };
    }
  };

  try {
    let badReports = 0;
    for (let reminders = 0; ; ) {
      signal?.throwIfAborted();
      if (options.maxTurns !== undefined && turns >= options.maxTurns) {
        yield result("error_max_turns");
        return;
      }
      if (talk && JSON.stringify(wire.said).length > LONG) wire.prune(KEEP_RESULTS);
      const sent = Date.now();
      const res = await respond().finally(() => (apiMs += Date.now() - sent));
      turns++;
      const t = wire.tokens(res);
      usage.input_tokens += t.input;
      usage.output_tokens += t.output;
      usage.cache_read_input_tokens += t.cacheRead;
      if (provider.reportsCost && typeof res.usage?.cost === "number") costUsd += res.usage.cost;
      else if (price) costUsd += (t.input * price.input + t.output * price.output + t.cacheRead * (price.cacheRead ?? price.input)) / 1e6;
      else if (provider.keyEnv && !unpricedWarned.has(`${provider.name}/${model}`)) {
        unpricedWarned.add(`${provider.name}/${model}`);
        process.emitWarning(`mandrill: no price is known for ${provider.name}/${model}, so its cost counts as $0; set providers.${provider.name}.prices in .mandrill/config.json`);
      }

      const reply = wire.read(res);
      let done: Json | undefined;
      if (talk) {
        if (talk.compact) {
          if (!reply.text.trim()) throw new Error(`${provider.name}/${model} wrote no summary`);
          talk.onMessages([{ role: "user", content: `<earlier_conversation>\n${reply.text.trim()}\n</earlier_conversation>` }, { role: "assistant", content: "I go on from there." }]);
          yield { type: "system", subtype: "compact_boundary" } as unknown as SDKMessage;
          yield result("success");
          return;
        }
        const took = { input_tokens: t.input, output_tokens: t.output, cache_read_input_tokens: t.cacheRead };
        if (reply.text.trim() || t.input) yield { type: "assistant", message: { content: reply.text.trim() ? [{ type: "text", text: reply.text }] : [], ...(t.input ? { usage: took } : {}) } } as unknown as SDKMessage;
        const left = [...reply.calls];
        try {
          for (const call of reply.calls) {
            signal?.throwIfAborted();
            yield { type: "assistant", message: { content: [{ type: "tool_use", id: call.id, name: call.name, input: argsOf(call) }] } } as unknown as SDKMessage;
            const { text } = await run(call);
            left.shift();
            wire.answer(call, text);
            yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: call.id, content: text, is_error: text.startsWith("Error: ") }] } } as unknown as SDKMessage;
          }
        } finally {
          // Each call needs an answer, or the provider takes nothing more of this conversation.
          for (const call of left) wire.answer(call, "Stopped by the user.");
          talk.onMessages(wire.said);
        }
        const more = (await talk.hear()) ?? (reply.calls.length ? null : await talk.next());
        if (more !== null) wire.say(more);
        else if (!reply.calls.length) {
          yield result("success", { result: reply.text });
          return;
        }
        continue;
      }
      for (const call of reply.calls) {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: call.id, name: call.name, input: argsOf(call) }] } } as unknown as SDKMessage;
        const r = await run(call);
        done ??= r.report;
        wire.answer(call, r.text);
        if (call.name === report.name && !r.report && ++badReports >= MAX_BAD_REPORTS) throw new Error(`${provider.name}/${model} returned ${badReports} results that do not fit the schema; the last: ${r.text}`);
      }
      if (!reply.calls.length) {
        done = reportIn(reply.text, report);
        if (!done && ++reminders > MAX_REMINDERS) throw new Error(`${provider.name}/${model} did not call ${STRUCTURED_OUTPUT_TOOL}`);
        if (!done) wire.say(`You called no tool. Go on with the work, or call ${STRUCTURED_OUTPUT_TOOL} with your result if it is finished.`);
      }
      if (done) {
        yield result("success", { structured_output: done });
        return;
      }
    }
  } catch (err) {
    // The result first, so what the session cost is recorded with its failure.
    yield result("error_during_execution");
    throw err instanceof Fatal ? new Error(`${provider.name}: ${err.message}`) : err;
  }
}

export const effortNote = (model: string, asked: string, got: string | null): string => `${model} does not take ${asked} effort, so it is asked ${got ? `with ${got}` : "without a level"}.`;
const effortWarned = new Set<string>();

/** Providers that turned this process's key down: every further call would fail the same way. */
const refusedBy = new Set<string>();
export const keyRefused = (model: string): boolean => refusedBy.has(externalModel(model)?.provider.name ?? "");

/** A failure that asking again would not change. */
class Fatal extends Error {}

/** What the agent's hooks say of a call: why it is refused, or what the tool gets. A hook that fails, or none at all, refuses. */
async function judged(options: Options, id: string, name: string, input: Json, cwd: string): Promise<string | { input: Json }> {
  const hooks = (options.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks);
  if (!hooks.length) return `${name} is not available to this agent`;
  for (const hook of hooks) {
    try {
      const out = (await hook(
        { hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id, session_id: "", transcript_path: "", cwd } as Parameters<typeof hook>[0],
        id,
        { signal: options.abortController?.signal ?? new AbortController().signal },
      )) as Json;
      const said = out.hookSpecificOutput;
      if (said?.permissionDecision && said.permissionDecision !== "allow") return said.permissionDecisionReason ?? "refused";
      if (said?.updatedInput) input = said.updatedInput;
    } catch (err) {
      return `the tool policy failed: ${(err as Error).message}`;
    }
  }
  return { input };
}

/** The arguments for the tool trace; {} when they are not an object. */
function argsOf(call: ToolCall): Json {
  try {
    const v = JSON.parse(call.args) as unknown;
    return v && typeof v === "object" ? (v as Json) : {};
  } catch {
    return {};
  }
}

/** A report written as text, plain or in a code fence, as smaller models do. */
function reportIn(text: string, report: AgentTool): Json | undefined {
  for (const candidate of [text, /```(?:json)?\s*\n([^]*?)\n\s*```/.exec(text)?.[1]]) {
    if (!candidate) continue;
    try {
      const parsed = report.input.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON.
    }
  }
  return undefined;
}

/** The ids of the models a provider offers. */
export async function externalModels(provider: Provider): Promise<string[]> {
  const res = await request(provider, "GET", "/models", undefined, AbortSignal.timeout(15_000)).catch((err: Error & { code?: string }) => {
    throw new Error(`${provider.name}: ${err.message || err.code}`);
  });
  if (res.status !== 200 || !Array.isArray(res.json?.data)) throw new Error(`${provider.name}: ${errorText(provider, res)}`);
  // Gemini lists "models/<id>" and takes either form.
  return (res.json.data as Json[]).map((m) => String(m.id).replace(/^models\//, "")).sort();
}
