import { planMark, planTime, type PlanRow } from "./data.js";
import type { Theme } from "../core/theme.js";
import { LEVELS, TOPICS, TOPIC_WORDS, type Decision, type Level } from "../core/topics.js";
import { TABS, type Tab } from "./panel.js";
import type { SessionEntry, SessionInfo } from "./session.js";
import { EFFORTS, type MandrillConfig } from "../core/config.js";
import type { Skill } from "../skills/store.js";

/**
 * What the TUI's input line means, Claude Code style. Plain text goes to Mandrill,
 * whom the user talks with (mandrill chat); "/name args" picks a command and
 * "!cmd" runs a shell command. Commands that do work run the mandrill CLI itself, so the TUI never
 * has its own copy of the pipeline.
 */

/** A question to the user, with the answers expected; one of their own can always be typed. */
export interface AskedQuestion {
  question: string;
  options: string[];
  /** What each option means, in the same order. */
  details?: string[];
  /** Its name in a few letters, for its tab. */
  header?: string;
  /** Several options may be picked. */
  multi?: boolean;
}
/** Questions put to the user at once; src/tui/question.ts is how they are answered. */
export interface Asked {
  questions: AskedQuestion[];
  /** What the row for an answer of one's own says while it is empty. */
  own?: string;
  /** A last row that answers whatever is still open so, such as to talk about it first. */
  aside?: { label: string; answer: string };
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

/** Where the /model list comes from: Claude, then each provider. */
export interface ModelGroup {
  name: string;
  /** Still being read. */
  loading: boolean;
  models: ModelChoice[];
  /** Why there are none, when that is known. */
  problem: string | null;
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
  { name: "setup", args: "<task>", description: "work apart from the project: install or configure something on this computer" },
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
  { name: "effort", args: "[auto|low|medium|high|xhigh|max]", description: "how much the agents think" },
  { name: "settings", description: "every setting: the connection, checks, agents, models; for you or for this project" },
  { name: "providers", description: "add model providers and their API keys, and see whether they answer" },
  { name: "skill", args: "[skill] [request]", description: "have Mandrill carry out a skill, such as a commit or a release" },
  { name: "skills", args: "[add|install|marketplace|…]", description: "the skills there are; add those of a repository, a folder or a marketplace's plugin" },
  { name: "permissions", args: "[level|topic|guide|recent|…]", description: "which commands agents may run without asking you" },
  { name: "statusline", args: "[ccstatusline|claude|<command>|…]", description: "the line under the input: Mandrill's own, or what a command prints, as in Claude Code" },
  { name: "theme", args: "[theme|add <file>]", description: "the colours: pick a theme, or make your own" },
  { name: "btw", args: "[question]", description: "ask something beside the work: it goes on, and the conversation does not grow; alone, shows the last answer" },
  { name: "recap", description: "where this conversation stands, in a line or two" },
  { name: "undo", description: "take back your last message: the files Mandrill edited for it, and the conversation since" },
  { name: "compact", description: "sum up the conversation so far, to make room" },
  { name: "mode", args: "[plan|build]", description: "plan: look and propose, change nothing; build: do the work (shift+tab)" },
  { name: "verbose", args: "[on|off]", description: "show every tool call and the commands run, or a row for each agent that changes in place (ctrl+o)" },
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
  | { kind: "effort"; level: MandrillConfig["effort"] | null }
  | { kind: "panel"; tab: Tab }
  | { kind: "settings" }
  /** null: the screen to look through them. */
  | { kind: "theme"; use: string | null }
  | { kind: "addTheme"; file: string }
  | { kind: "verbose"; on: boolean | null }
  | { kind: "skill"; name: string; request: string }
  | { kind: "providers" }
  /** null: say what it is. */
  | { kind: "statusline"; command: string | null }
  | { kind: "recap" }
  | { kind: "btw"; question: string }
  | { kind: "mode"; to: "build" | "plan" | null }
  | { kind: "follow" | "plans" | "clear" | "help" | "quit" | "undo" | "compact" }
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
  /** For /theme. */
  themes?: Theme[];
  shownPlan: string | null;
  /** The session in use, left out of the /resume list. */
  session: string | null;
  /** The model in use, marked in the /model list. */
  model?: string;
  /** The effort set, marked in the /effort list. */
  effort?: string;
  /** The models to offer; undefined before they are read. */
  models?: ModelGroup[];
  /** The repository's files, for "@" mentions. */
  files?: string[];
  /** For the /skill list. */
  skills?: Skill[];
  /** For /skills install: the plugins of the marketplaces added. */
  plugins?: PluginChoice[];
}

export interface PluginChoice {
  /** "<plugin>@<marketplace>" */
  id: string;
  description: string;
  installed: boolean;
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

/** What can follow a command that has parts of its own; `more` = it needs something typed after it. */
const PARTS: Record<string, { word: string; detail: string; more: boolean }[]> = {
  skills: [
    { word: "add", detail: "owner/repo on GitHub, a git address or a folder, e.g. hashgesh/skill-hive", more: true },
    { word: "install", detail: "a plugin of a marketplace you added", more: true },
    { word: "marketplace", detail: "the marketplaces you added, and their plugins", more: false },
    { word: "marketplace add", detail: "owner/repo, a git address or a folder that holds one, e.g. anthropics/skills", more: true },
    { word: "marketplace update", detail: "read their lists again", more: false },
    { word: "marketplace remove", detail: "the name of the marketplace", more: true },
    { word: "update", detail: "get the added ones again from where they came", more: false },
    { word: "remove", detail: "the name they were added as", more: true },
  ],
  permissions: [
    { word: "mode ask", detail: "you are asked about commands no rule covers", more: false },
    { word: "mode auto", detail: "Vervet sorts them by topic; the level says which run, are asked about or refused", more: false },
    { word: "mode allow", detail: "everything that is not denied runs", more: false },
    { word: "mode off", detail: "agents run no commands", more: false },
    { word: "level", detail: "how much runs unasked in auto mode: strict, balanced or relaxed", more: true },
    { word: "topic", detail: "one thing by itself: packages, internet, deploying, …", more: true },
    { word: "guide", detail: "in your own words, e.g. services: docker compose up is fine", more: true },
    { word: "recent", detail: "what Vervet let run, asked about or refused, and why", more: false },
    { word: "model", detail: "which model looks at them in auto mode", more: true },
    { word: "allow", detail: 'run it without asking, e.g. npm run lint *', more: true },
    { word: "ask", detail: "always ask, whatever else allows it", more: true },
    { word: "deny", detail: "never run it", more: true },
    { word: "remove", detail: "take back one of your rules", more: true },
  ],
  statusline: [
    { word: "ccstatusline", detail: "drawn by ccstatusline (fetched with npx)", more: false },
    { word: "claude", detail: "the same as in Claude Code, from its settings", more: false },
    { word: "default", detail: "Mandrill's own line", more: false },
    { word: "off", detail: "none", more: false },
  ],
};

const LEVEL_WORDS: Record<Level, string> = {
  strict: "you are asked about most; the internet and publishing are refused",
  balanced: "tests, builds and declared packages run; new packages, deleting and the internet are asked about",
  relaxed: "Vervet decides on most; publishing and what is outside the project are asked about",
};
const TOPIC_PICKS: [Decision | "usual", string][] = [
  ["allow", "run without asking"],
  ["ask", "always ask you"],
  ["deny", "refuse"],
  ["vervet", "Vervet decides, by what the command does"],
  ["usual", "as the level says"],
];

const EFFORT_WORDS: Record<MandrillConfig["effort"], string> = {
  auto: "as the work needs: high, or what Mandrill chooses for an agent it writes",
  low: "quick and cheap, for simple work",
  medium: "less thinking than usual",
  high: "thorough",
  xhigh: "more, for hard work; slower and costs more",
  max: "the most there is; slowest and costs the most",
};

/** Whether a plugin is being picked, for which the marketplaces are read. */
export const PICKS_PLUGIN = /^\/(?:skills|plugin) install /i;

/** Where a model is picked from the list: for the agents, or for looking at commands in auto mode. */
const MODEL_MENU = /^\/(model|permissions model) (.*)$/i;
export const picksModel = (text: string): boolean => MODEL_MENU.test(text);

/**
 * The menu for what is typed: commands after "/"; after "/run " or "/open "
 * the plans, newest first, and after "/resume " the earlier sessions, most
 * recent first; both narrowed by what is typed.
 */
export function menuItems(text: string, ctx: MenuContext, now = Date.now()): MenuItem[] {
  if (atToken(text) !== null) return fileItems(text, ctx.files ?? []);
  const model = MODEL_MENU.exec(text);
  if (model) {
    const command = model[1]!.toLowerCase();
    const q = model[2]!.trim().toLowerCase();
    const groups = ctx.models ?? [{ name: "the models", loading: true, models: [], problem: null }];
    const all = groups.flatMap((g) => g.models);
    // The one in use: named exactly, else the alias that resolves to it.
    const inUse = command !== "model" ? undefined : all.find((m) => m.value === ctx.model) ?? (ctx.model === undefined ? undefined : all.find((m) => m.resolvedModel === ctx.model));
    const found = all.filter((m) => !q || `${m.value} ${m.displayName} ${m.description}`.toLowerCase().includes(q));
    // An id typed in full comes before the longer ones that hold it.
    const exact = found.filter((m) => m.value.toLowerCase() === q);
    const rows = [...exact, ...found.filter((m) => !exact.includes(m))].map((m) => ({
      key: m.value,
      label: `${m === inUse ? "●" : " "} ${m.displayName}`,
      detail: m.description,
      complete: `/${command} ${m.value}`,
      submit: `/${command} ${m.value}` as string | null,
    }));
    // What is still to come, or missing and why. Enter there uses what was typed, so no list has to be waited for.
    const notes = groups.filter((g) => (g.loading || g.problem) && (!q || !rows.length || g.name.startsWith(q.split("/")[0]!)));
    return [
      ...rows,
      ...notes.map((g) => ({ key: `about ${g.name}`, label: `  ${g.loading ? `reading ${g.name}…` : g.name}`, detail: g.problem ?? "", complete: text, submit: q ? text.trim() : null })),
    ];
  }
  const effort = /^\/effort (.*)$/i.exec(text);
  if (effort)
    return EFFORTS.filter((e) => e.startsWith(effort[1]!.trim().toLowerCase())).map((e) => ({ key: e, label: `${e === ctx.effort ? "●" : " "} ${e}`, detail: EFFORT_WORDS[e], complete: `/effort ${e}`, submit: `/effort ${e}` }));
  const install = /^\/(skills|plugin) install (--project )?(\S*)$/i.exec(text);
  if (install) {
    const command = `/${install[1]!.toLowerCase()} install ${install[2] ?? ""}`;
    if (!ctx.plugins?.length) return [{ key: "none", label: "no marketplace yet", detail: "add one: /skills marketplace add <owner/repo or folder>", complete: "/skills marketplace add ", submit: null }];
    const q = install[3]!.toLowerCase();
    return ctx.plugins
      .filter((p) => `${p.id} ${p.description}`.toLowerCase().includes(q))
      .sort((a, b) => Number(!a.id.toLowerCase().startsWith(q)) - Number(!b.id.toLowerCase().startsWith(q)))
      .map((p) => ({ key: p.id, label: `${p.installed ? "✓" : " "} ${p.id}`, detail: p.description, complete: `${command}${p.id}`, submit: `${command}${p.id}` }));
  }
  const level = /^\/permissions level (.*)$/i.exec(text);
  if (level) return LEVELS.filter((l) => l.startsWith(level[1]!.trim().toLowerCase())).map((l) => ({ key: l, label: l, detail: LEVEL_WORDS[l], complete: `/permissions level ${l}`, submit: `/permissions level ${l}` }));
  const topic = /^\/permissions topic (\S*)( ?)(.*)$/i.exec(text);
  if (topic) {
    const name = TOPICS.find((t) => t === topic[1]!.toLowerCase());
    if (!name || !topic[2]) return TOPICS.filter((t) => t.startsWith(topic[1]!.toLowerCase())).map((t) => ({ key: t, label: t, detail: `${TOPIC_WORDS[t].label}: ${TOPIC_WORDS[t].help}`, complete: `/permissions topic ${t} `, submit: null }));
    return TOPIC_PICKS.filter(([d]) => d.startsWith(topic[3]!.trim().toLowerCase())).map(([d, detail]) => ({ key: d, label: d, detail, complete: `/permissions topic ${name} ${d}`, submit: `/permissions topic ${name} ${d}` }));
  }
  const theme = /^\/theme (?!add\b)(.*)$/i.exec(text);
  if (theme) {
    const q = theme[1]!.trim().toLowerCase();
    return (ctx.themes ?? []).filter((t) => t.id.includes(q) || t.name.toLowerCase().includes(q)).map((t) => ({ key: t.id, label: t.name, detail: t.own ? "yours" : "", complete: `/theme ${t.id}`, submit: `/theme ${t.id}` }));
  }
  const guide = /^\/permissions guide (\S*)$/i.exec(text);
  if (guide && !guide[1]!.includes(":")) return TOPICS.filter((t) => t.startsWith(guide[1]!.toLowerCase())).map((t) => ({ key: t, label: `${t}:`, detail: TOPIC_WORDS[t].help, complete: `/permissions guide ${t}: `, submit: null }));
  const parts = /^\/(skills|plugin|permissions|statusline) (.*)$/i.exec(text);
  if (parts) {
    const command = parts[1]!.toLowerCase();
    const q = parts[2]!.toLowerCase();
    return PARTS[command === "plugin" ? "skills" : command]!
      .filter((p) => p.word.startsWith(q))
      .map((p) => ({ key: p.word, label: p.word, detail: p.detail, complete: `/${command} ${p.word}${p.more ? " " : ""}`, submit: p.more ? null : `/${command} ${p.word}` }));
  }
  const skill = /^\/skill (\S*)$/i.exec(text);
  if (skill) {
    const q = skill[1]!.toLowerCase();
    const rank = (s: Skill) => (s.id.toLowerCase().includes(q) ? 0 : q.length >= 3 && s.description.toLowerCase().includes(q) ? 1 : 2);
    const found = (ctx.skills ?? []).filter((s) => rank(s) < 2).sort((a, b) => rank(a) - rank(b));
    if (!ctx.skills?.length) return [{ key: "none", label: "no skills yet", detail: "add some: /skills add <owner/repo or folder>", complete: "/skills add ", submit: null }];
    // Picked, it waits for what is wanted of it; enter once more runs it as it is.
    return found.map((s) => ({ key: s.id, label: s.id, detail: s.description, complete: `/skill ${s.id} `, submit: null }));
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
    // /run, /resume, /model and /effort open their pickers instead of acting unasked.
    submit: c.args?.startsWith("<") || ["run", "resume", "model", "effort", "skill", "btw"].includes(c.name) ? null : `/${c.name}`,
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
    case "setup":
      return arg ? { kind: "cli", args: ["setup", arg] } : { kind: "error", message: "/setup needs a task." };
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
    case "effort": {
      const level = EFFORTS.find((e) => e === arg.toLowerCase());
      return arg && !level ? { kind: "error", message: `/effort takes ${EFFORTS.join(", ")}.` } : { kind: "effort", level: level ?? null };
    }
    case "theme": {
      const add = /^add\s+(.+)$/i.exec(arg);
      if (/^add$/i.test(arg)) return { kind: "error", message: "/theme add needs the file of a theme." };
      return add ? { kind: "addTheme", file: add[1]!.trim() } : { kind: "theme", use: arg.trim() || null };
    }
    case "btw":
      return { kind: "btw", question: line.slice(name.length + 1).trim() };
    case "recap":
      return { kind: "recap" };
    case "settings":
      return { kind: "settings" };
    case "providers":
      return { kind: "providers" };
    case "statusline":
      return { kind: "statusline", command: line.slice(name.length + 1).trim() || null };
    case "skill":
      return arg ? { kind: "skill", name: rest[0]!, request: rest.slice(1).join(" ") } : { kind: "error", message: "Type /skill and a space, then pick one from the list." };
    case "plugin": // as Claude Code calls it
    case "plugins":
    case "skills": {
      const [what = "list", ...of] = rest;
      if (what === "marketplace" || what === "market") {
        const [act = "list", ...which] = of;
        if (!["list", "add", "update", "remove"].includes(act)) return { kind: "error", message: "/skills marketplace takes add, update or remove, or nothing." };
        if ((act === "add" || act === "remove") && !which.length) return { kind: "error", message: act === "add" ? "Say where it is: /skills marketplace add owner/repo, a git address or a folder." : "Say which: /skills marketplace remove <name>." };
        return { kind: "cli", args: ["skill", "marketplace", ...(which.length ? ["--", act, which.join(" ")] : [act])] };
      }
      if (!["list", "add", "install", "update", "remove"].includes(what)) return { kind: "error", message: "/skills takes add, install, marketplace, update or remove, or nothing." };
      if (what === "install" && !of.length) return { kind: "error", message: "Say which: /skills install <plugin>@<marketplace>. /skills marketplace shows them." };
      if ((what === "add" || what === "remove") && !of.length) return { kind: "error", message: what === "add" ? "Say where from: /skills add owner/repo, a git address or a folder." : "Say which: /skills remove <name>." };
      const project = of[0] === "--project" ? of.splice(0, 1) : [];
      if (project.length && !of.length && (what === "add" || what === "install" || what === "remove")) return { kind: "error", message: `Say which: /skills ${what} --project <…>.` };
      return { kind: "cli", args: ["skill", what, ...(what === "list" ? [] : project), ...(of.length ? ["--", of.join(" ")] : [])] };
    }
    case "permissions": {
      const [what = "list", ...of] = rest;
      if (!["list", "recent", "allow", "ask", "deny", "remove", "mode", "model", "level", "topic", "guide"].includes(what)) return { kind: "error", message: "/permissions takes level, topic, guide, recent, allow, ask, deny, remove, mode or model, or nothing." };
      if (!["list", "recent"].includes(what) && !of.length) return { kind: "error", message: what === "level" ? "/permissions level takes strict, balanced, relaxed or config." : what === "topic" ? "/permissions topic needs a topic and what to do, e.g. internet allow; type a space after it to pick." : what === "guide" ? "/permissions guide needs a topic and your words, e.g. services: docker compose up is fine" : what === "mode" ? "/permissions mode takes ask, auto, allow, off or config." : what === "model" ? "/permissions model needs a model, or config; type a space after it to pick one." : `/permissions ${what} needs a command, e.g. npm run lint *` };
      return { kind: "cli", args: ["permissions", what, ...(of.length ? ["--", of.join(" ")] : [])] };
    }
    case "mode": {
      const to = arg.toLowerCase();
      if (to && to !== "build" && to !== "plan") return { kind: "error", message: "/mode takes build or plan; alone it switches." };
      return { kind: "mode", to: to ? (to as "build" | "plan") : null };
    }
    case "undo":
    case "rewind":
      return { kind: "undo" };
    case "compact":
      return { kind: "compact" };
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

/** A command Mandrill named for a change to Mandrill itself, or null when it is not one of those. Nothing else it writes is carried out. */
export function settingOf(command: string | null | undefined): { command: string; /** It changes nothing, so it needs no yes. */ looks: boolean; action: Action } | null {
  const line = (command ?? "").trim();
  // Nothing may hide a part of it from the user, who is asked about it
  if (/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(line) || !/^\/(?:skills|plugin|model|effort|providers|permissions|settings|config|update|statusline)(?: |$)/.test(line)) return null;
  const action = parseInput(line, null);
  return action && action.kind !== "error" ? { command: line, looks: /^\/(?:skills(?: marketplace)?|model|effort|providers|permissions|settings|config|statusline)$/.test(line), action } : null;
}

const TALK_CHARS = 6000;
const ENTRY_CHARS = 1200;

/** The end of the conversation, for an agent that was not part of it: who said what, without the agents' tool calls. */
export function talkOf(entries: SessionEntry[], { chars = TALK_CHARS, each = ENTRY_CHARS } = {}): string {
  const lines: string[] = [];
  let room = chars;
  for (const e of [...entries].reverse()) {
    if (e.kind === "ok" || e.kind === "took" || e.kind === "recap" || e.kind === "step" || e.kind === "tool") continue; // what was run shows in what it said
    const text = e.text.split("\n").filter((l) => !/ › /.test(l)).join("\n").trim();
    if (!text) continue;
    const line = `${e.kind === "user" ? (e.shell ? "User ran" : "User") : e.kind === "out" ? "Output" : "Mandrill"}: ${text.length > each ? `${text.slice(0, each)}…` : text}`;
    if ((room -= line.length) < 0) break;
    lines.unshift(line);
  }
  return lines.join("\n");
}
