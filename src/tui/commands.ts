import { planMark, planTime, type PlanRow } from "./data.js";
import type { Intent } from "../agents/bonobo.js";
import type { GraphState } from "../graph/schema.js";
import { summarize } from "../graph/troop.js";
import { TABS, type Tab } from "./panel.js";
import type { SessionEntry, SessionInfo } from "./session.js";

/**
 * What the TUI's input line means, Claude Code style. Plain text goes to Bonobo,
 * who decides what it asks for (mandrill ask); "/name args" picks a command and
 * "!cmd" runs a shell command. Commands that do work run the mandrill CLI itself, so the TUI never
 * has its own copy of the pipeline.
 */

/** A question Silverback asks before planning or a fast-do change, with the answers it expects. */
export interface AskedQuestion {
  question: string;
  options: string[];
}

/** The answers to pick for the question being asked, shown while nothing is typed yet. */
export function answerMenu(question: AskedQuestion | undefined, text: string): MenuItem[] {
  if (!question || text) return [];
  return question.options.map((o, i) => ({ key: `${i}`, label: o, detail: "", complete: o, submit: o }));
}

/** The task with the interview folded in, so every agent after it sees the answers. */
export function withAnswers(task: string, questions: AskedQuestion[], answers: string[]): string {
  const said = (a: string) => (a.trim() === "-" ? "No preference; decide what fits the code best." : a.trim());
  return `${task}\n\nClarifications from the user (asked before the work started):\n${questions.map((q, i) => `${i + 1}. ${q.question}\n   → ${said(answers[i] ?? "-")}`).join("\n")}`;
}

/** A model /model offers, as the Agent SDK lists it (supportedModels); /model <id> takes any other too. */
export interface ModelChoice {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
}

export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
}

export const COMMANDS: SlashCommand[] = [
  { name: "run", args: "[plan]", description: "run the plan shown, or the given one" },
  { name: "merge", args: "[plan]", description: "merge a finished plan into the branch checked out" },
  { name: "plan", args: "<goal>", description: "plan a goal as a graph of nodes" },
  { name: "do", args: "<task>", description: "do one task, checked by the gates" },
  { name: "review", args: "[goal]", description: "review uncommitted changes" },
  { name: "describe", args: "[about]", description: "write what the project is, for the agents; add what they should know" },
  { name: "index", description: "summarize the repository for the agents" },
  { name: "status", args: "[config|usage|plan]", description: "a panel: version, model, project; settings; what was used; the shown plan's nodes" },
  { name: "config", description: "the panel at its settings" },
  { name: "usage", description: "the panel at cost, tokens and gate results" },
  { name: "memory", args: "[words]", description: "what the project remembers: where it stands, or notes on some words" },
  { name: "plans", description: "list plans" },
  { name: "open", args: "<n|id>", description: "show another plan (n from /plans)" },
  { name: "follow", description: "show the newest plan again" },
  { name: "model", args: "[model]", description: "choose the model the agents use" },
  { name: "verbose", args: "[on|off]", description: "show every tool call and the commands run, or a line for each agent (ctrl+o)" },
  { name: "resume", args: "[session]", description: "go back to an earlier conversation" },
  { name: "clear", description: "start a new conversation; this one stays in /resume" },
  { name: "update", description: "install the latest version of Mandrill" },
  { name: "help", description: "commands and keys" },
  { name: "quit", description: "leave Mandrill" },
];

export type Action =
  | { kind: "cli"; args: string[] }
  | { kind: "ask"; text: string }
  | { kind: "shell"; command: string }
  | { kind: "open"; target: string }
  | { kind: "resume"; target: string }
  | { kind: "model"; target: string | null }
  | { kind: "panel"; tab: Tab }
  | { kind: "verbose"; on: boolean | null }
  | { kind: "follow" | "plans" | "clear" | "help" | "quit" }
  | { kind: "error"; message: string };

/** Commands for what is typed after "/": names that start with it, then names and descriptions that contain it. */
export function suggest(text: string): SlashCommand[] {
  if (!text.startsWith("/") || text.includes(" ")) return [];
  const q = text.slice(1).toLowerCase();
  // Descriptions only from three letters on; one letter is in nearly all of them.
  const rank = (c: SlashCommand) =>
    c.name.startsWith(q) ? 0 : c.name.includes(q) ? 1 : q.length >= 3 && c.description.toLowerCase().includes(q) ? 2 : 3;
  return COMMANDS.filter((c) => rank(c) < 3).sort((a, b) => rank(a) - rank(b));
}

/** What a picked command becomes in the input: "/plan " waits for its goal, "/usage" runs as it is. */
export const completion = (c: SlashCommand): string => `/${c.name}${c.args ? " " : ""}`;

/** A row of the menu under the input. Enter sends `submit`, or puts `complete` in the input when it is null. */
export interface MenuItem {
  key: string;
  label: string;
  detail: string;
  complete: string;
  submit: string | null;
}

export interface MenuContext {
  plans: PlanRow[];
  sessions: SessionInfo[];
  shownPlan: string | null;
  /** The session in use, left out of the /resume list. */
  session: string | null;
  /** The model in use, marked in the /model list. */
  model?: string;
  /** The models to offer; undefined while they are being read. */
  models?: ModelChoice[];
  /** The repository's files, for "@" mentions. */
  files?: string[];
}

/** The "@path" being typed at the end of the input, without the "@"; null when there is none. */
export const atToken = (text: string): string | null => /(?:^|\s)@(\S*)$/.exec(text)?.[1] ?? null;

/** Files for an "@" mention: names that start with what is typed first, then paths that contain it. */
export function fileItems(text: string, files: string[]): MenuItem[] {
  const q = atToken(text)?.toLowerCase();
  if (q === undefined) return [];
  const base = (f: string) => f.slice(f.lastIndexOf("/") + 1).toLowerCase();
  const rank = (f: string) => (base(f).startsWith(q) ? 0 : f.toLowerCase().includes(q) ? 1 : 2);
  const head = text.slice(0, text.length - q.length - 1);
  return files
    .filter((f) => rank(f) < 2)
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length)
    .slice(0, 50)
    .map((f) => ({ key: f, label: `@${f}`, detail: "", complete: `${head}@${f} `, submit: null }));
}

/** The rest of the newest earlier prompt that starts with what is typed, shown greyed after it; "" when none. */
export function ghostFor(text: string, history: string[]): string {
  if (text.trim().length < 2) return "";
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i]!;
    if (h.length > text.length && h.startsWith(text)) return h.slice(text.length).split("\n")[0]!;
  }
  return "";
}

const ago = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

/**
 * The menu for what is typed: commands after "/"; after "/run " or "/open "
 * the plans, newest first, and after "/resume " the earlier sessions, most
 * recent first; both narrowed by what is typed.
 */
export function menuItems(text: string, ctx: MenuContext, now = Date.now()): MenuItem[] {
  if (atToken(text) !== null) return fileItems(text, ctx.files ?? []);
  const model = /^\/model (.*)$/i.exec(text);
  if (model) {
    if (!ctx.models) return [{ key: "loading", label: "  reading the models…", detail: "", complete: text, submit: null }];
    const q = model[1]!.trim().toLowerCase();
    // The one in use: named exactly, else the alias that resolves to it.
    const inUse = ctx.models.find((m) => m.value === ctx.model) ?? ctx.models.find((m) => m.resolvedModel === ctx.model);
    return ctx.models
      .filter((m) => !q || `${m.value} ${m.displayName} ${m.description}`.toLowerCase().includes(q))
      .map((m) => ({
        key: m.value,
        label: `${m === inUse ? "●" : " "} ${m.displayName}`,
        detail: m.description,
        complete: `/model ${m.value}`,
        submit: `/model ${m.value}`,
      }));
  }
  const resume = /^\/resume (.*)$/i.exec(text);
  if (resume) {
    const q = resume[1]!.trim().toLowerCase();
    return ctx.sessions
      .filter((s) => s.id !== ctx.session && (!q || s.id.startsWith(q) || s.title.toLowerCase().includes(q)))
      .map((s) => ({
        key: s.id,
        label: `${ago(now - s.updatedAt).padEnd(9)} ${String(s.entries).padStart(4)} msgs`,
        detail: s.title,
        complete: `/resume ${s.id}`,
        submit: `/resume ${s.id}`,
      }));
  }
  const { plans, shownPlan } = ctx;
  const pick = /^\/(run|open) (.*)$/i.exec(text);
  if (pick) {
    const command = pick[1]!.toLowerCase();
    const q = pick[2]!.trim().toLowerCase();
    return plans
      .filter((p) => !q || p.id.toLowerCase().startsWith(q) || p.goal.toLowerCase().includes(q))
      .map((p) => ({
        key: p.id,
        label: `${planMark(p)} ${planTime(p.createdAt)}  ${p.done === null ? "new" : `${p.passed}/${p.nodes}`}`,
        detail: `${p.id}  ${p.goal.split("\n")[0]}${p.id === shownPlan ? "  (shown)" : ""}`,
        complete: `/${command} ${p.id}`,
        submit: `/${command} ${p.id}`,
      }));
  }
  return suggest(text).map((c) => ({
    key: c.name,
    label: `/${c.name}${c.args ? ` ${c.args}` : ""}`,
    detail: c.description,
    complete: completion(c),
    // /run, /resume and /model open their pickers instead of acting unasked.
    submit: c.args?.startsWith("<") || ["run", "resume", "model"].includes(c.name) ? null : `/${c.name}`,
  }));
}

/** The argument hint shown after "/plan " until something is typed. */
export function argHint(text: string): string | null {
  const m = /^\/(\w+) $/.exec(text);
  return (m && COMMANDS.find((c) => c.name === m[1]?.toLowerCase())?.args) ?? null;
}

export function parseInput(text: string, shownPlan: string | null): Action | null {
  const line = text.trim();
  if (!line) return null;
  if (line.startsWith("!")) return line.slice(1).trim() ? { kind: "shell", command: line.slice(1).trim() } : null;
  if (!line.startsWith("/")) return { kind: "ask", text: line };

  const [name = "", ...rest] = line.slice(1).split(/\s+/);
  const arg = rest.join(" ");
  switch (name.toLowerCase()) {
    case "plan":
    case "do":
      return arg ? { kind: "cli", args: [name.toLowerCase(), arg] } : { kind: "error", message: `/${name} needs ${name === "plan" ? "a goal" : "a task"}.` };
    case "review":
      return { kind: "cli", args: arg ? ["review", "--goal", arg] : ["review"] };
    case "describe":
      return { kind: "cli", args: arg ? ["describe", "--", arg] : ["describe"] };
    case "run": {
      const id = arg || shownPlan;
      return id ? { kind: "cli", args: ["run", "--yes", id] } : { kind: "error", message: 'No plan to run. Plan one first: /plan "<goal>".' };
    }
    case "merge": {
      const id = arg || shownPlan;
      return id ? { kind: "cli", args: ["merge", id] } : { kind: "error", message: "No plan to merge; see /plans." };
    }
    case "status": {
      const tab = TABS.find((t) => t.toLowerCase() === (arg || "status").toLowerCase());
      return tab ? { kind: "panel", tab } : { kind: "error", message: `/status takes ${TABS.slice(1).map((t) => t.toLowerCase()).join(", ")}, or nothing.` };
    }
    case "config":
      return { kind: "panel", tab: "Config" };
    case "usage":
    case "stats":
      return { kind: "panel", tab: "Usage" };
    case "memory":
      return { kind: "cli", args: arg ? ["memory", arg] : ["memory"] };
    case "index":
    case "update":
      return { kind: "cli", args: [name.toLowerCase()] };
    case "open":
      return arg ? { kind: "open", target: arg } : { kind: "error", message: "/open needs a plan number or id; see /plans." };
    case "model":
      return { kind: "model", target: arg || null };
    case "verbose": {
      const to = arg.toLowerCase();
      if (to && to !== "on" && to !== "off") return { kind: "error", message: "/verbose takes on or off; alone it switches." };
      return { kind: "verbose", on: to ? to === "on" : null };
    }
    case "resume":
      return arg ? { kind: "resume", target: arg } : { kind: "error", message: "Type /resume and a space, then pick a conversation from the list." };
    case "follow":
    case "plans":
    case "clear":
    case "help":
    case "quit":
      return { kind: name.toLowerCase() as "follow" | "plans" | "clear" | "help" | "quit" };
    case "exit":
      return { kind: "quit" };
    default:
      return { kind: "error", message: `Unknown command /${name}. Type / to see the commands.` };
  }
}

/** What plain text may ask for, given what is on screen: a plan is run, merged or revised only when there is one to. */
export function intentsFor(on: { stage?: "reviewing" | "following" | string; state?: GraphState | null; hasPlan: boolean }): Intent[] {
  const done = !!on.state && summarize(on.state).done;
  return [
    "answer",
    "do",
    "plan",
    "review",
    ...(on.hasPlan && !done ? (["run"] as const) : []),
    ...(done && on.state?.finalReview?.passed !== false ? (["merge"] as const) : []),
    ...(on.stage === "reviewing" ? (["revise"] as const) : []),
    ...(on.stage === "following" ? (["continue"] as const) : []),
  ];
}

const TALK_CHARS = 6000;
const ENTRY_CHARS = 1200;

/** The end of the conversation, for Bonobo: who said what, without the agents' tool calls and what was only run. */
export function talkOf(entries: SessionEntry[]): string {
  const lines: string[] = [];
  let room = TALK_CHARS;
  for (const e of [...entries].reverse()) {
    if (e.kind === "ok" || e.kind === "step") continue; // what was run shows in what it said
    const text = e.text.split("\n").filter((l) => !/ › /.test(l)).join("\n").trim();
    if (!text) continue;
    const line = `${e.kind === "user" ? "User" : "Mandrill"}: ${text.length > ENTRY_CHARS ? `${text.slice(0, ENTRY_CHARS)}…` : text}`;
    if ((room -= line.length) < 0) break;
    lines.unshift(line);
  }
  return lines.join("\n");
}
