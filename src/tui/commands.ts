import { planMark, planTime, type PlanRow } from "./data.js";
import type { SessionInfo } from "./session.js";

/**
 * What the TUI's input line means, Claude Code style. Plain text goes to the
 * current mode's command, "/name args" picks a command and "!cmd" runs a shell
 * command. Commands that do work run the mandrill CLI itself, so the TUI never
 * has its own copy of the pipeline.
 */

/** The modes shift+tab cycles through. Executing a plan is not one: /run switches to it by itself. */
export const MODES = ["plan", "do", "review"] as const;
export type Mode = (typeof MODES)[number];

/** How a mode is named on screen: "do" is fast-do, one change without a plan. */
export const MODE_LABEL: Record<Mode, string> = { plan: "plan", do: "fast-do", review: "review" };

export const MODE_HELP: Record<Mode, string> = {
  plan: "describe a goal; Silverback asks, then plans it",
  do: "describe a one-off change; Silverback asks if needed, Capuchin makes it",
  review: "optionally say what the change is for; Howler reviews it",
};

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
  { name: "index", description: "summarize the repository for the agents" },
  { name: "status", description: "the shown plan's node states" },
  { name: "stats", description: "cost, tokens and gate results" },
  { name: "memory", args: "[words]", description: "what the project remembers: where it stands, or notes on some words" },
  { name: "plans", description: "list plans" },
  { name: "open", args: "<n|id>", description: "show another plan (n from /plans)" },
  { name: "follow", description: "show the newest plan again" },
  { name: "model", args: "[model]", description: "choose the model the agents use" },
  { name: "resume", args: "[session]", description: "go back to an earlier conversation" },
  { name: "clear", description: "start a new conversation; this one stays in /resume" },
  { name: "help", description: "commands and keys" },
  { name: "quit", description: "leave Mandrill" },
];

export type Action =
  | { kind: "cli"; args: string[] }
  | { kind: "shell"; command: string }
  | { kind: "open"; target: string }
  | { kind: "resume"; target: string }
  | { kind: "model"; target: string | null }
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

/** What a picked command becomes in the input: "/plan " waits for its goal, "/stats" runs as it is. */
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

export function parseInput(text: string, mode: Mode, shownPlan: string | null): Action | null {
  const line = text.trim();
  if (!line) return null;
  if (line.startsWith("!")) return line.slice(1).trim() ? { kind: "shell", command: line.slice(1).trim() } : null;
  if (!line.startsWith("/")) return modeAction(mode, line);

  const [name = "", ...rest] = line.slice(1).split(/\s+/);
  const arg = rest.join(" ");
  switch (name.toLowerCase()) {
    case "plan":
    case "do":
      return arg ? modeAction(name.toLowerCase() as Mode, arg) : { kind: "error", message: `/${name} needs ${name === "plan" ? "a goal" : "a task"}.` };
    case "review":
      return modeAction("review", arg);
    case "run": {
      const id = arg || shownPlan;
      return id ? { kind: "cli", args: ["run", "--yes", id] } : { kind: "error", message: 'No plan to run. Plan one first: /plan "<goal>".' };
    }
    case "merge": {
      const id = arg || shownPlan;
      return id ? { kind: "cli", args: ["merge", id] } : { kind: "error", message: "No plan to merge; see /plans." };
    }
    case "status":
      return { kind: "cli", args: shownPlan ? ["status", shownPlan] : ["status"] };
    case "memory":
      return { kind: "cli", args: arg ? ["memory", arg] : ["memory"] };
    case "stats":
    case "index":
      return { kind: "cli", args: [name.toLowerCase()] };
    case "open":
      return arg ? { kind: "open", target: arg } : { kind: "error", message: "/open needs a plan number or id; see /plans." };
    case "model":
      return { kind: "model", target: arg || null };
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

function modeAction(mode: Mode, text: string): Action {
  if (mode === "review") return { kind: "cli", args: text ? ["review", "--goal", text] : ["review"] };
  return { kind: "cli", args: [mode, text] };
}
