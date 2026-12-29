import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import type { Socket } from "node:net";
import path from "node:path";
import { modelSources, type ModelSource } from "../agents/models.js";
import { ASK_ENV, type ApartMessage, type PermissionMessage, type PermissionReply, type WorkingMessage } from "../cli-ask.js";
import type { ChatEvent, ChatMessage, Meter, TodoItem, ToChat, TurnAsked } from "../chat/events.js";
import { callsFile, loadChat, undoTurn } from "../chat/store.js";
import { CHECKOUT, holderOf, sayHolder } from "../core/lock.js";
import { effortOf, loadConfig, MODEL_ENV, saveUserDefault, type MandrillConfig } from "../core/config.js";
import { providerViews, removeProvider, saveProvider, type ProviderEdit, type ProviderView } from "../core/provider-edit.js";
import { modelProblems } from "../core/providers.js";
import { loadMarkets } from "../skills/market.js";
import { addedSources, loadSkills, type Skill } from "../skills/store.js";
import { saveSetting, settingViews, type Scope, type SettingView, type Value } from "../core/settings.js";
import { offlineChosen, tryConnection } from "../core/network.js";
import { addTheme, findTheme } from "../core/theme-store.js";
import { findRepoRoot, repoMarker, workPaths, type MandrillPaths } from "../core/paths.js";
import { updateNotice } from "../core/update.js";
import { branchNow } from "../graph/git.js";
import { currentBranch } from "../graph/merge.js";
import { renderPlanMarkdown } from "../graph/render.js";
import type { Graph, GraphState } from "../graph/schema.js";
import { summarize } from "../graph/troop.js";
import { SESSION_ENV, spentIn } from "../obs/ledger.js";
import { TOPIC_WORDS } from "../core/topics.js";
import type { PermissionAnswer, PermissionQuestion } from "../work/shell.js";
import { plain } from "../work/plain.js";
import type { Working } from "./agents.js";
import { COMMANDS, parseInput, settingOf, type Action, talkOf, withAnswers, type Asked, type AskedQuestion, type ModelGroup, type PluginChoice } from "./commands.js";
import { afterwards } from "./condense.js";
import { duration, loadPlans, loadSnapshot, planMark, planTime, repoFiles, type PlanRow, type Snapshot } from "./data.js";
import type { DoStep } from "./graph.js";
import { panelRows, type PanelRow, type Tab } from "./panel.js";
import { NOT_ANSWERED } from "./question.js";
import { appendEntry, appendHistory, listSessions, loadHistory, loadSession, loadSettings, newSessionId, rewriteSession, saveSettings, sessionsDir, type SessionEntry, type SessionInfo, type Settings } from "./session.js";
import { CCSTATUSLINE, claudeStatusLine, ownStatus, runStatus, statusInput, statusParts, type OwnStatus, type StatusFacts } from "./status.js";

/**
 * A conversation with Mandrill, without a screen: what was said, what is at work, what waits for an answer. The TUI and
 * the desktop app both show one. It runs the CLI itself for all work, never a pipeline of its own.
 */

const TICK_MS = 1000;
/** Things that happen together make one new status line, as in Claude Code. */
const STATUS_WAIT_MS = 300;
/** How long the model list is good for, and how long a source may take before the list says so. */
const MODELS_KEPT_MS = 60_000;
const MODELS_WAIT_MS = 15_000;

export type Entry = SessionEntry;

export interface Busy {
  label: string;
  since: number;
}

/**
 * Where an interactive conversation is: Silverback's questions being answered (before a plan
 * or a fast-do change), a plan under review, or a fast-do change that follow-ups keep changing.
 */
export type Planning =
  | { stage: "answering"; for: "plan" | "do"; goal: string; questions: AskedQuestion[]; round: number }
  | { stage: "confirming"; goal: string }
  | { stage: "approving"; draftId: string }
  | { stage: "reviewing"; planId: string }
  /** `apart`: the change is on branch mandrill/<apart>, made beside other work. */
  | { stage: "following"; task: string; apart?: string }
  | { stage: "merging"; planId: string; into: string }
  | null;

/** The questions waiting for an answer: Silverback's, whether to plan or write a plan, or whether to merge a finished one. */
function asking(p: Planning): Asked | undefined {
  switch (p?.stage) {
    case "answering":
      return { questions: p.questions, aside: { label: "Skip the questions; Silverback decides", answer: NOT_ANSWERED } };
    case "confirming":
      return { questions: [{ question: "Plan this?", options: ["Yes, plan it", "No, stop"] }], own: "Say what Silverback got wrong" };
    case "approving":
      return { questions: [{ question: `Write plan ${p.draftId}?`, options: ["Yes, write it", "No, keep it as a draft"] }], own: "Say what to change in the plan" };
    case "merging":
      return { questions: [{ question: `Merge mandrill/${p.planId} into ${p.into}?`, options: [`Yes, merge it into ${p.into}`, "No, keep the branch for now"] }] };
  }
  return undefined;
}

/** What waits for an answer: Mandrill's own questions first. `id` tells one asking from the next. */
export function askingIn(s: Pick<ConversationState, "question" | "planning">): (Asked & { id: string }) | undefined {
  if (s.question) return { ...s.question.asked, id: `asked ${s.question.id}` };
  const asked = asking(s.planning);
  return asked && { ...asked, id: `${s.planning!.stage}${"round" in s.planning! ? s.planning.round : ""}` };
}

/** Interview rounds before planning: questions, then follow-ups the answers opened. */
const INTERVIEW_ROUNDS = 3;
const YES = /^\s*(y|yes|e|evet)\b/i;
const NO = /^\s*(n|no|h|hay[ıi]r)\b/i;

/** The step of a change (mandrill do) that a line of its output begins: "Capuchin is working…", "gate: npm test". */
export function parseStep(line: string): string | null {
  return /^((?:Capuchin|Macaque|Chimp) is .+?|gate: .+?)…?$/.exec(line.trim())?.[1] ?? null;
}

/** What a command does, in words, for its step in the conversation; null = it speaks for itself. */
export function stepLabel(args: string[]): string | null {
  const [command, ...rest] = args;
  if (args.includes("--questions")) return command === "plan" ? "Work for a plan: seeing what to ask first" : "One change: seeing what to ask first";
  if (command === "plan") return args.includes("--save") ? "Writing the plan" : args.includes("--revise") ? "Changing the plan" : "Planning";
  if (command === "do") return args.includes("--allow-dirty") || args.includes("--on") ? "Going on with the change" : "Making the change";
  if (command === "review") return "Reviewing the uncommitted changes";
  if (command === "describe") return "Describing the project";
  if (command === "permissions" || (command === "skill" && rest[0] === "list")) return null;
  if (command === "skill" && rest[0] === "marketplace") return rest.includes("add") ? `Reading the marketplace ${rest.at(-1)}` : rest.includes("update") ? "Reading the marketplaces again" : null;
  if (command === "skill") return { add: `Adding skills from ${rest.at(-1)}`, install: `Installing ${rest.at(-1)}`, update: "Updating the added skills", remove: `Removing the skills ${rest.at(-1)}`, run: `Carrying out the skill ${rest[1]}` }[rest[0]!] ?? null;
  if (command === "index") return "Summarizing the repository";
  if (command === "run") return `Running plan ${rest.at(-1)}`;
  if (command === "update") return "Updating Mandrill";
  if (command === "merge") return `Merging plan ${rest.at(-1)}`;
  return `mandrill ${args.join(" ")}`;
}

/** The plan on screen, for Mandrill: agents cannot read .mandrill/ themselves. */
export function planFacts({ graph, state }: Pick<Snapshot, "graph" | "state">): string {
  const first = (text: string) => text.split("\n")[0]!.slice(0, 200);
  const review = state?.finalReview;
  return [
    `The plan on screen is ${graph.id}${state ? "" : " (not run yet)"}: ${first(graph.goal)}`,
    ...graph.nodes.map((n) => {
      const s = state?.nodes[n.id];
      return `- ${n.id}: ${s ? `${s.status}${s.reason ? ` (${first(s.reason)})` : ""}, ` : ""}${first(n.goal)}${n.dependsOn.length ? ` (after ${n.dependsOn.join(", ")})` : ""}`;
    }),
    ...(review ? [`Final review: ${review.passed ? "passed" : "failed"}`] : []),
  ].join("\n");
}

/** /help: what can be typed, then the keys of the screen it is typed in. */
export const helpText = (keys: string[], without: string[] = []): string =>
  [
    "Type what you want and press enter. You talk with Mandrill: it answers, changes files, runs commands and remembers the conversation.",
    "Type while Mandrill works to steer it: it reads that after its next step. While /plan or /run is at work, it waits; for a plan in the making it goes into the plan. esc stops it. /undo takes back your last message and the files edited for it.",
    "After changes it runs the project's checks (work.gates in /settings) and repairs what fails.",
    "It has a crew, which you can also call yourself:",
    "  /plan      a bigger goal: Silverback plans it as a graph, you say yes, and its parts are built side by side",
    "  /do        one change by Capuchin, checked and reviewed",
    "  /review    Howler looks over the uncommitted changes",
    "In plan mode (shift+tab) it looks and proposes, and changes nothing.",
    "Commands:",
    ...COMMANDS.filter((c) => !without.includes(c.name)).map((c) => `  /${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(18)}${c.description}`),
    "  !<command>          run a shell command in the repository, e.g. !git status; Mandrill sees what it said",
    ...keys,
  ].join("\n");

/** A question asked beside the conversation, with its answer as far as it is written. */
export interface Aside {
  question: string;
  answer: string;
  state: "asking" | "done" | "failed";
}
/** Side questions kept, and how many of them the next one is told of. */
const ASIDES_KEPT = 20;
const ASIDES_TOLD = 5;

/** What Mandrill is at until the model answers. */
const WAITS = "thinking it over";
/** Words for how long a turn took, when it was long enough to say. */
const DONE = ["Baked", "Brewed", "Cooked", "Simmered", "Roasted"];
const DONE_MS = 5000;
/** A user who was away this long after a turn is told where things stand, from the third message on. */
const RECAP_AFTER_MS = 3 * 60_000;
const RECAP_TURNS = 3;
const RECAP_CHARS = 400;
const RECAP = "I was away and come back to this conversation. Tell me in one or two short sentences, 300 characters at most and as plain text: what we are working on, where it stands, and the next step if one is open. Say only that, and in the language I write in.";

export interface ConversationState {
  model: string;
  /** Every tool call and command, rather than a line for each agent. */
  verbose: boolean;
  /** For the /model list, source by source as each answers; undefined until asked for. */
  models?: ModelGroup[];
  busy: Busy | null;
  /** As set with /effort, "auto" included. */
  effort: MandrillConfig["effort"];
  /** What is typed now reaches the one at work; otherwise it waits until the work is done. */
  steers: boolean;
  snap: Snapshot | null;
  /** Who is at work now, as the running command tells; null until it has. */
  working: Working[] | null;
  /** The agents shown at work until then. */
  crew: string[];
  /** The graph rather than the conversation is what to look at. */
  graphShown: boolean;
  /** A fast-do change at work: its task and the steps so far. */
  fastDo: { task: string; steps: DoStep[] } | null;
  /** The plan shown; null follows the newest. */
  pinned: string | null;
  plans: PlanRow[];
  session: string;
  entries: Entry[];
  planning: Planning;
  /** What Mandrill is writing right now. */
  writing: string;
  /** What it is thinking, as far as the model shows it; goes when it speaks or acts. */
  thought: string;
  /** Its list of steps for the work under way. */
  todo: TodoItem[];
  /** plan: it looks and proposes, but changes nothing. */
  mode: "build" | "plan";
  /** Typed while something was at work, and not taken up yet. */
  queued: string[];
  /** What waits can be sent at once: only Mandrill itself is at work, which stops for it. */
  hurries: boolean;
  /** A recap is being written. */
  recapping: boolean;
  /** The side questions of this conversation (/btw), which are no part of it, and which one is shown. */
  asides: Aside[];
  aside: number | null;
  /** Questions of Mandrill's, waiting for the answers. */
  question: { id: number; asked: Asked } | null;
  /** What a status bar shows. */
  bar: OwnStatus | null;
  /** The status line; `own` when Mandrill printed it itself. */
  status: { lines: string[]; own: boolean; padding: number };
  /** A command an agent wants to run, waiting for the user's word. */
  permit: { id: number; question: PermissionQuestion; since: number } | null;
  /** A newer version than this one, when there is one. */
  latest: string | null;
  isRepo: boolean;
}

export interface ConversationOptions {
  paths: MandrillPaths;
  packageName: string;
  version: string;
  model: string;
  /** How to start the CLI: the program and what comes before the CLI's own arguments. */
  cli: { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  initialPlan?: string;
  /** Continue the most recent session. */
  continueLast?: boolean;
  /** Or this one. */
  session?: string;
  /** The screen holds several conversations: puts another one on it, null a new one. Without it this one turns into the other. */
  onOpen?: (session: string | null) => void;
  /** Installed another way than from npm: no notice of a new version there, and no /update. */
  ownInstaller?: boolean;
  /** The screen has a status bar of its own; the status line, and with it the user's command, belongs to the terminal. */
  statusBar?: boolean;
  /** Where the /model list comes from; tests give their own. */
  sources?: (cwd: string) => ModelSource[];
  /** What /help says; the TUI's keys are not the desktop app's. */
  help: string;
  onPanel: (tab: Tab) => void;
  onProviders: () => void;
  onSettings: () => void;
  /** Shows the themes to pick from. */
  onThemes?: () => void;
  /** Another theme is set, or the one in use has changed. */
  onTheme?: () => void;
  onQuit: () => void;
  /** Text to have in the input, such as a message taken back. */
  onDraft: (text: string) => void;
}

/** How long the pieces of an answer gather before a screen is told. */
const WRITING_MS = 40;

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

const AT_WORK: Record<string, string> = { plan: "planning", review: "reviewing", index: "indexing", describe: "reading the project", do: "making the change", skill: "carrying out the skill", run: "run" };
/** The agent a command starts with, shown until its output names one. */
const LEAD: Record<string, string> = { plan: "Silverback", review: "Howler", index: "Tarsier", describe: "Chimp", do: "Capuchin" };

/** Asks a provider for its models, which costs nothing; says what came of it. */
export async function testProvider(name: string, sources: ModelSource[]): Promise<{ ok: boolean; said: string }> {
  const source = sources.find((s) => s.name === name);
  if (!source) return { ok: false, said: "there is no such provider" };
  if (source.missing) return { ok: false, said: source.missing };
  try {
    const n = (await source.list()).length;
    return { ok: true, said: `answers, ${n} model${n === 1 ? "" : "s"}` };
  } catch (err) {
    return { ok: false, said: (err as Error).message.split("\n")[0]! };
  }
}

const isCommand = (text: string): boolean => /^[/!]/.test(text);
/** Whether it has to wait until nothing is at work; what only shows or sets something does not. */
const waits = (a: Action | null): boolean => !!a && ["ask", "shell", "cli", "skill", "compact"].includes(a.kind);

/** How long a turn made ready waits for a user who types no further; it holds memory. */
const AHEAD_MS = 5 * 60_000;

const effortHere = (paths: MandrillPaths): MandrillConfig["effort"] => {
  try {
    return loadConfig(paths.config).effort;
  } catch {
    return "auto"; // told where the config is used
  }
};

export class Conversation {
  readonly dir: string;
  readonly startedAt = Date.now();
  /** Tells it from the others held at once; its session can change. */
  readonly key = newSessionId();
  readonly history: string[];
  state: ConversationState;
  private child: ChildProcess | null = null;
  /** The branch of its own the last command left its change on, if it did. */
  private apart: string | null = null;
  /** The command under way is Mandrill's own turn. */
  private talking = false;
  /** Its crew is carrying out a plan. */
  /** Mandrill has set its crew to work. */
  private crewing = false;
  private stopping = false;
  /** The plan Mandrill was last told of. */
  private toldPlan = "";
  private timer: NodeJS.Timeout | null = null;
  private listeners = new Set<() => void>();
  private told = false;
  private modelsAt = 0;
  private modelsWithClaude = false;
  /** Read when an "@" mention starts, and again after each command (it may have added files). */
  private files: string[] | null = null;
  private known: Skill[] | null = null;
  private offered: PluginChoice[] | null = null;

  constructor(readonly o: ConversationOptions) {
    this.dir = sessionsDir(o.paths.root);
    this.history = loadHistory(this.dir);
    const settings = loadSettings(this.dir);
    const last = o.session ? listSessions(this.dir).find((s) => s.id === o.session) : o.continueLast ? listSessions(this.dir)[0] : undefined;
    this.state = {
      model: process.env[MODEL_ENV] || settings.model || o.model,
      verbose: settings.verbose ?? false,
      busy: null,
      snap: null,
      effort: effortHere(o.paths),
      steers: false,
      working: null,
      crew: [],
      graphShown: false,
      fastDo: null,
      pinned: o.initialPlan ?? null,
      plans: [],
      session: last?.id ?? newSessionId(),
      entries: last ? [...loadSession(this.dir, last.id), ...(o.session ? [] : [{ kind: "info", text: `Continuing the conversation from ${new Date(last.updatedAt).toLocaleString()}.` } as const])] : [],
      planning: null,
      writing: "",
      thought: "",
      todo: [],
      mode: "build",
      queued: [],
      hurries: false,
      recapping: false,
      asides: [],
      aside: null,
      question: null,
      bar: null,
      status: { lines: [], own: true, padding: 0 },
      permit: null,
      latest: null,
      isRepo: true,
    };
  }

  /** Starts watching the folder; stop() ends it, and the work under way with it. */
  start(): void {
    this.live = true;
    this.tick();
    this.counted();
    this.timer = setInterval(() => (this.shown || this.child) && this.tick(), TICK_MS);
    if (!this.o.ownInstaller && !offlineChosen())
      setTimeout(() => this.live && void updateNotice(this.o.packageName, this.o.version).then((latest) => latest && this.set({ latest })), 3000).unref(); // starting comes first
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.live = false;
    clearTimeout(this.due);
    this.drawing?.abort();
    this.dropAhead();
    this.beside?.kill("SIGINT");
    this.recapper?.kill("SIGINT");
    clearTimeout(this.awayFor);
    this.interrupt();
  }

  /** Whether it is on screen; one that is not reads and draws only what its work needs. */
  private shown = true;
  show(on: boolean): void {
    if (this.shown === on) return;
    this.shown = on;
    if (!on || !this.live) return;
    this.tick();
    this.redraw();
  }

  // The status line: drawn again when something happened, and at most every STATUS_WAIT_MS.
  private live = false;
  private size = { columns: 120, rows: 40 };
  private due: NodeJS.Timeout | undefined;
  private drawing: AbortController | null = null;
  private meter: Meter | null = null;
  private costUsd = 0;
  /** How large the screen is, which the status line's command wants to know. */
  resize(columns: number, rows: number): void {
    if (columns === this.size.columns && rows === this.size.rows) return;
    this.size = { columns, rows };
    this.redraw();
  }
  /** Reads what the conversation has used: after a command, or when another conversation is taken up. */
  private counted(): void {
    const { root, ledger } = this.o.paths;
    const { session } = this.state;
    this.meter = loadChat(root, session)?.meter ?? null;
    try {
      this.costUsd = spentIn(ledger, session);
    } catch {
      // Counted when it can be read again.
    }
    this.redraw();
  }
  private redraw(wait = STATUS_WAIT_MS): void {
    if (!this.live || !this.shown) return;
    clearTimeout(this.due);
    this.due = setTimeout(() => void this.drawStatus(), wait);
    this.due.unref?.();
  }
  private async drawStatus(): Promise<void> {
    this.drawing?.abort();
    const drawing = (this.drawing = new AbortController());
    const { paths, version } = this.o;
    const { session, model, entries, isRepo } = this.state;
    let config: MandrillConfig;
    try {
      config = loadConfig(paths.config);
    } catch {
      return; // told where the config is used
    }
    if (this.state.effort !== config.effort) this.set({ effort: config.effort }); // another window may have changed it
    const branch = isRepo ? await branchNow(paths.root) : null;
    if (drawing.signal.aborted) return;
    const { enabled, command, padding, refreshInterval } = config.statusLine;
    const show = (lines: string[], own: boolean) => !drawing.signal.aborted && !same(this.state.status, { lines, own, padding }) && this.set({ status: { lines, own, padding } });
    const facts: StatusFacts = {
      root: paths.root, session, version,
      title: entries.find((e) => e.kind === "user")?.text.split("\n")[0]!.slice(0, 80) ?? null,
      transcript: callsFile(paths.root, session),
      model: config.chat.model ?? model,
      effort: effortOf(config),
      effortSet: config.effort !== "auto",
      startedAt: this.startedAt, now: Date.now(),
      branch,
      meter: this.meter, costUsd: this.costUsd,
    };
    if (this.o.statusBar) {
      const bar = statusParts(facts);
      return same(this.state.bar, bar) ? undefined : this.set({ bar });
    }
    if (!enabled) show([], true);
    else if (!command?.trim()) show([ownStatus(facts)], true);
    else {
      const r = await runStatus(command, statusInput(facts), { cwd: paths.root, columns: Math.max(10, this.size.columns - 2 * padding), rows: this.size.rows, signal: drawing.signal });
      if ("lines" in r) show(r.lines, false);
      else show([`${ownStatus(facts)} · the status line's command failed: ${r.problem}`], true);
    }
    if (enabled && refreshInterval && !drawing.signal.aborted) this.redraw(refreshInterval * 1000);
  }
  /** /statusline: what it is, or what it is from now on. */
  private setStatusLine(wish: string | null): void {
    const { command, enabled } = loadConfig(this.o.paths.config).statusLine;
    if (!wish) {
      const claudes = claudeStatusLine();
      return this.info(
        [
          !enabled ? "The status line is off." : command ? `The status line is printed by: ${command}` : "The status line is Mandrill's own.",
          `/statusline ccstatusline has ccstatusline print it (${CCSTATUSLINE}); what it shows you choose by running that in a terminal.`,
          claudes ? `/statusline claude takes the one you use in Claude Code: ${claudes}` : "/statusline claude takes the one set in Claude Code, when there is one.",
          "/statusline <command> takes any command made for Claude Code's status line. /statusline default is Mandrill's own, /statusline off shows none.",
        ].join("\n"),
      );
    }
    const word = wish.toLowerCase();
    const next = word === "ccstatusline" ? CCSTATUSLINE : word === "claude" ? claudeStatusLine() : ["default", "off", "on"].includes(word) ? "" : wish;
    if (next === null) return this.bad("Claude Code has no status line set in its settings. /statusline ccstatusline uses ccstatusline.");
    const save = (setting: string, value: Value | null) => this.saveSetting("user", `statusLine.${setting}`, value);
    const done = [save("enabled", word === "off" ? false : null), ...(word === "off" || word === "on" ? [] : [save("command", next || null)])];
    const wrong = done.find((d) => !d.ok);
    if (wrong) return this.bad(wrong.said);
    this.info(word === "off" ? "The status line is off; /statusline on brings it back." : next ? `The status line is printed by: ${next}` : "The status line is Mandrill's own.");
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Listeners hear once of changes made together. */
  private set(change: Partial<ConversationState>): void {
    this.state = { ...this.state, ...change };
    if (this.told) return;
    // An answer comes in many small pieces a second: they are shown some at a time.
    if (Object.keys(change).every((k) => k === "writing" || k === "thought")) return void (this.gathering ??= setTimeout(() => this.tell(), WRITING_MS));
    this.told = true;
    queueMicrotask(() => this.tell());
  }
  private gathering: NodeJS.Timeout | null = null;
  private tell(): void {
    if (this.gathering) clearTimeout(this.gathering);
    this.gathering = null;
    this.told = false;
    for (const l of this.listeners) l();
  }

  private add(...e: Entry[]): void {
    this.set({ entries: [...this.state.entries, ...e] });
    try {
      for (const entry of e) appendEntry(this.dir, this.state.session, entry);
    } catch {
      // The conversation goes on without being saved; nothing else depends on it.
    }
  }
  private info = (text: string) => this.add({ kind: "info", text });
  private bad = (text: string) => this.add({ kind: "bad", text });

  /** Reads what the run writes. Sets state only on change, so an idle screen is not redrawn. */
  private marker: string | null | undefined;
  private tick(): void {
    const { paths } = this.o;
    const change: Partial<ConversationState> = {};
    // !git init can change it. Git itself is asked only when the disk looks different, or it said no before.
    const marker = repoMarker(paths.root);
    const isRepo = marker !== this.marker || (marker && !this.state.isRepo) ? findRepoRoot(paths.root) !== null : this.state.isRepo;
    this.marker = marker;
    if (isRepo !== this.state.isRepo) {
      change.isRepo = isRepo;
      const now = workPaths(paths.root);
      if (now.root === paths.root) Object.assign(paths, { plain: undefined }, now);
    }
    try {
      const plans = loadPlans(paths);
      if (!same(this.state.plans, plans)) change.plans = plans;
      const id = this.state.pinned ?? plans[0]?.id ?? null;
      const snap = id ? loadSnapshot(paths, id) : null;
      if (!same(this.state.snap, snap)) change.snap = snap;
    } catch {
      // A plan being written or removed; the next tick reads it.
    }
    if (Object.keys(change).length) this.set(change);
  }

  /** The repository's files, for "@" mentions. */
  mentionFiles = (): string[] => (this.files ??= repoFiles(this.o.paths.root));
  /** The skills to use; read again after each command, which may have added some. */
  skills = (): Skill[] => {
    if (this.known) return this.known;
    try {
      this.known = loadSkills(this.o.paths, loadConfig(this.o.paths.config));
    } catch {
      return []; // the config's error is told where it is used
    }
    return this.known;
  };

  /** The plugins of the marketplaces added, for /skills install; read again like the skills. */
  plugins = (): PluginChoice[] => {
    if (this.offered) return this.offered;
    const have = new Set(addedSources().map((s) => s.name));
    return (this.offered = loadMarkets().flatMap((m) => m.plugins.filter((p) => p.source).map((p) => ({ id: `${p.name}@${m.name}`, description: p.description, installed: have.has(`${p.name}@${m.name}`) }))));
  };

  // The providers screen. Keys pass through here only; they are never part of the conversation or its history.
  providers(): ProviderView[] {
    try {
      loadConfig(this.o.paths.config);
    } catch {
      // The ones built in are there without it.
    }
    return providerViews();
  }
  /** What is wrong with it, or "" once it is saved. */
  private change(act: () => void): string {
    try {
      act();
    } catch (err) {
      return (err as Error).message;
    }
    this.modelsAt = 0;
    this.providers(); // as they are now
    this.redraw();
    if (this.state.models) void this.loadModels(this.modelsWithClaude);
    return "";
  }
  /** Something went wrong on a screen beside the conversation. */
  note = (text: string): void => this.bad(text);
  settings = (): SettingView[] => settingViews(this.o.paths);
  /** Sets one, or with null takes it back; says what is wrong with it, or what to know besides. */
  saveSetting(scope: Scope, path: string, value: Value | null): { ok: boolean; said: string } {
    let said = "";
    const wrong = this.change(() => {
      if ((path === "model" || path === "effort") && value !== null) this.keep({ [path]: undefined }); // else the pick made here would hide it
      said = saveSetting(this.o.paths, scope, path, value);
    });
    if (path === "theme" && !wrong) this.o.onTheme?.();
    if (path === "effort" && !wrong) this.set({ effort: effortHere(this.o.paths) });
    if (path === "model" && !wrong) this.set({ model: process.env[MODEL_ENV] || loadConfig(this.o.paths.config).model });
    return wrong ? { ok: false, said: wrong } : { ok: true, said };
  }
  /** The user's settings were changed from elsewhere. */
  refresh(): void {
    this.change(() => {});
    this.set({ effort: effortHere(this.o.paths) });
    try {
      this.set({ model: process.env[MODEL_ENV] || loadConfig(this.o.paths.config).model });
    } catch {
      // Told where the config is used.
    }
  }
  tryConnection(): Promise<{ ok: boolean; said: string }> {
    this.providers(); // the settings as they are now
    return tryConnection(this.state.model);
  }
  saveProvider = (edit: ProviderEdit): string => this.change(() => saveProvider(edit));
  removeProvider = (name: string): string => this.change(() => removeProvider(name));
  testProvider(name: string): Promise<{ ok: boolean; said: string }> {
    this.providers();
    return testProvider(name, (this.o.sources ?? modelSources)(this.o.paths.root));
  }
  sessions = (): SessionInfo[] => listSessions(this.dir);

  /**
   * Reads the model list, which costs nothing. Called as often as the list is looked at; read again after a while, as
   * a server may have started or a key been set. `claude` is false while Claude Code's program is not here yet.
   */
  async loadModels(claude = true): Promise<void> {
    const recent = Date.now() - this.modelsAt < MODELS_KEPT_MS;
    if (recent && this.modelsWithClaude === claude) return;
    this.modelsAt = Date.now();
    this.modelsWithClaude = claude;
    const { root, config } = this.o.paths;
    try {
      loadConfig(config); // the providers it names
    } catch {
      // Its error is told where the config is used; the built-in providers are there without it.
    }
    const before = this.state.models ?? [];
    const sources = (this.o.sources ?? modelSources)(root).map((s) => (s.name === "claude" && !claude ? { ...s, missing: "Claude Code is not here yet" } : s));
    const group = (s: ModelSource): ModelGroup => {
      const models = s.missing ? [] : (before.find((g) => g.name === s.name)?.models ?? []);
      return { name: s.name, loading: !s.missing && !models.length, models, problem: s.missing };
    };
    this.set({ models: sources.map(group) });
    const settle = (name: string, change: Partial<ModelGroup>) => this.set({ models: this.state.models!.map((g) => (g.name === name ? { ...g, loading: false, ...change } : g)) });
    await Promise.all(
      sources
        .filter((s) => !s.missing)
        .map(async (s) => {
          const late = setTimeout(() => settle(s.name, { problem: "does not answer; /model <id> still sets one" }), MODELS_WAIT_MS);
          try {
            settle(s.name, { models: await s.list(), problem: null });
          } catch (err) {
            settle(s.name, { models: [], problem: (err as Error).message.split("\n")[0]! });
          } finally {
            clearTimeout(late);
          }
        }),
    );
  }

  panel(tab: Tab): PanelRow[] {
    const { model, verbose, isRepo, session, entries, snap } = this.state;
    return panelRows(tab, {
      paths: this.o.paths,
      version: this.o.version,
      model,
      picked: loadSettings(this.dir).model === model,
      verbose,
      isRepo,
      session: { id: session, title: entries.find((e) => e.kind === "user")?.text ?? null, startedAt: this.startedAt },
      snap,
      now: Date.now(),
    });
  }

  get working(): boolean {
    return this.child !== null;
  }
  /** The user has stopped what is at work. */
  private stopped = false;
  /** The first time Mandrill's turn ends by itself, so that it remembers it; asked again it is ended. */
  interrupt(): void {
    this.stopped = this.child !== null;
    if (this.talking && !this.stopping && this.child?.connected) {
      this.stopping = true;
      return void this.child.send?.({ type: "interrupt" } satisfies ToChat, () => {});
    }
    this.child?.kill("SIGINT");
  }

  /** Sends what waits at once: Mandrill stops what it is at and takes it up. Not while its crew is at work. */
  sendNow(): void {
    if (!this.state.queued.length || !this.state.hurries || this.hurried) return;
    this.interrupt();
    this.hurried = true;
    this.stopped = false;
    this.set({ hurries: false });
  }
  private hurried = false;
  /** Puts what waits back into the input: the messages since the last command that waits, or that command. */
  takeBack(): void {
    const { queued } = this.state;
    if (!queued.length || this.hurried) return;
    // Mandrill was told of these already, and may have taken some up.
    if (this.talking && this.child?.connected && !queued.some(isCommand)) return void this.child.send?.({ type: "unsay" } satisfies ToChat, () => {});
    this.unqueue(isCommand(queued.at(-1)!) ? 1 : queued.length - 1 - queued.findLastIndex(isCommand));
  }
  private unqueue(count: number): void {
    const { queued } = this.state;
    if (!count || !queued.length) return;
    this.set({ queued: queued.slice(0, -count) });
    this.o.onDraft(queued.slice(-count).join("\n"));
  }

  /** Which side question is shown; closing one that is still being answered ends it. */
  showAside(at: number | null): void {
    const { asides } = this.state;
    if (at === null) this.beside?.kill("SIGINT");
    this.set({ aside: at === null || !asides.length ? null : Math.min(asides.length - 1, Math.max(0, at)) });
  }
  private beside: ChildProcess | null = null;
  /** Asks beside the conversation, whatever is at work in it: a process of its own, which reads the past and leaves it alone. */
  private askAside(question: string): void {
    const { asides } = this.state;
    if (!question) return asides.length ? this.showAside(asides.length - 1) : this.info("/btw and a question asks something beside the work.");
    this.beside?.kill("SIGINT");
    const mine: Aside = { question, answer: "", state: "asking" };
    let now = mine;
    const put = (change: Partial<Aside>) => {
      const { asides } = this.state;
      const at = asides.indexOf(now);
      if (at < 0) return; // another conversation by now
      now = { ...now, ...change };
      this.set({ asides: asides.with(at, now) });
    };
    const kept = [...asides.slice(1 - ASIDES_KEPT), mine];
    this.set({ asides: kept, aside: kept.length - 1 });
    this.beside = this.askBeside(question, asides.filter((a) => a.answer).slice(-ASIDES_TOLD).map(({ question, answer }) => ({ question, answer })), (answer) => put({ answer }), (wrong) => {
      if (now.state === "asking") put(wrong ? { state: "failed", answer: [now.answer, wrong].filter(Boolean).join("\n\n") } : { state: "done" });
    });
  }
  /** Asks the model beside the conversation. `over` gets what went wrong, or "". */
  private askBeside(text: string, aside: NonNullable<TurnAsked["aside"]>, written: (answer: string) => void, over: (wrong: string) => void): ChildProcess {
    const { busy, thought, todo, entries } = this.state;
    const steps = todo.map((t) => `[${t.status}] ${t.text}`).join("\n");
    const turn: TurnAsked = {
      text,
      talk: talkOf(entries, { chars: 30_000, each: 6000 }),
      since: "",
      ...(busy ? { situation: [`You are at work: ${busy.label}.`, thought && `Your thinking so far: ${thought}`, steps && `Your steps:\n${steps}`].filter(Boolean).join("\n") } : {}),
      aside,
    };
    const proc = this.spawn({ command: this.o.cli.command, args: this.turnArgs(), own: true });
    let whole = "";
    let answer = "";
    let failed = "";
    let ended = false;
    proc.stdout!.resume();
    proc.stderr!.setEncoding("utf8").on("data", (c: string) => (failed = (failed + c).slice(-2000)));
    proc.on("message", (m: ChatMessage) => {
      if (m?.type !== "chat") return;
      const e = m.event;
      if (e.kind === "ready") proc.send({ type: "start", turn } satisfies ToChat, () => {});
      else if (e.kind === "text") written((answer = (e.start ? whole : answer) + e.text));
      else if (e.kind === "said") written((answer = whole += `${whole && "\n\n"}${e.text}`));
    });
    const end = (wrong: string) => {
      if (ended) return;
      ended = true;
      if (this.beside === proc) this.beside = null;
      if (this.recapper === proc) this.recapper = null;
      over(wrong);
      this.counted();
    };
    proc.on("error", (err) => end(err.message));
    proc.on("close", (code, signal) => end(signal || code === 130 ? "(stopped)" : code || !answer.trim() ? failed.trim().split("\n").at(-1) || "It gave no answer." : ""));
    return proc;
  }

  private recapper: ChildProcess | null = null;
  private awayFor: NodeJS.Timeout | undefined;
  private isAway = false;
  /** When Mandrill's last turn ended; null: none has here, or something was asked since. */
  private restsSince: number | null = null;
  /** The user looks elsewhere, or is back. Where the screen knows neither, there is only /recap. */
  away(on: boolean): void {
    this.isAway = on;
    this.waitAway();
  }
  private waitAway(): void {
    clearTimeout(this.awayFor);
    if (!this.isAway || this.restsSince === null) return;
    this.awayFor = setTimeout(() => {
      const { entries, question, busy } = this.state;
      const at = entries.findLastIndex((e) => e.kind === "recap");
      if (busy || question || at > entries.findLastIndex((e) => e.kind === "user") || entries.filter((e) => e.kind === "user" && !e.shell).length < RECAP_TURNS) return;
      try {
        if (!loadConfig(this.o.paths.config).chat.recap) return;
      } catch {
        return;
      }
      this.recap(true);
    }, Math.max(0, this.restsSince + RECAP_AFTER_MS - Date.now()));
    this.awayFor.unref?.();
  }
  /** Says where the conversation stands. `quiet`: nobody asked for it, so a failure is not told. */
  private recap(quiet = false): void {
    if (this.recapper) return;
    if (!this.state.entries.some((e) => e.kind === "answer")) return quiet ? undefined : this.info("Nothing to sum up yet.");
    let said = "";
    this.set({ recapping: true });
    const proc = (this.recapper = this.askBeside(RECAP, [], (answer) => (said = answer), (wrong) => {
      this.set({ recapping: false });
      if (wrong) return quiet || wrong === "(stopped)" ? undefined : this.bad(`No recap: ${wrong}`);
      const text = said.replace(/\s+/g, " ").trim();
      this.add({ kind: "recap", text: text.length > RECAP_CHARS ? `${text.slice(0, RECAP_CHARS - 1)}…` : text });
    }));
    proc.unref();
  }

  setMode(mode: "build" | "plan"): void {
    this.set({ mode });
    this.redraw();
  }

  showGraph(on: boolean): void {
    this.set({ graphShown: on });
  }

  /** Everything is kept either way, so switching also changes what is already on screen. */
  setVerbose(verbose: boolean): void {
    this.set({ verbose });
    this.keep({ verbose });
  }
  private keep(change: Settings): void {
    try {
      saveSettings(this.dir, { ...loadSettings(this.dir), ...change });
    } catch {
      // Used for this session even if it cannot be kept.
    }
  }

  /** The user's word on the command an agent wants to run. */
  settlePermit(answer: PermissionAnswer): void {
    const p = this.state.permit;
    if (!p) return;
    this.set({ permit: null });
    this.child?.send?.({ type: "permission", id: p.id, answer } satisfies PermissionReply, () => {}); // it may be gone already
    const command = p.question.command.split("\n")[0]!;
    this.info(answer.allow ? `Allowed${answer.remember === "topic" && p.question.topic ? `, and everything about "${TOPIC_WORDS[p.question.topic].label}" from now on (/permissions topic ${p.question.topic} usual takes it back)` : answer.remember ? ` from now on (${p.question.rules!.join(", ")})` : ""}: ${command}` : `Not allowed: ${command}${answer.note ? `\nInstead: ${answer.note}` : ""}`);
  }

  /** Leaves what is being asked or followed up, when nothing runs. */
  leave(): void {
    const { planning } = this.state;
    if (!planning) return;
    this.set({ planning: null });
    this.info(
      planning.stage === "following" && planning.apart
        ? `Kept mandrill/${planning.apart}. /merge ${planning.apart} brings it into your branch.`
        : planning.stage === "following"
        ? 'Done with this change. Commit it when it is right: !git commit -am "…"'
        : planning.stage === "merging"
          ? `Kept mandrill/${planning.planId}. /merge merges it later.`
          : planning.stage === "approving"
            ? `Not written; the draft stays. mandrill plan --save ${planning.draftId} writes it later.`
            : "Stopped. Anything made so far stays; describe a new goal or task.",
    );
  }

  /** Runs a command and streams its output into the conversation; one at a time. `then` gets the exit code and stdout. */
  private runProcess(p: {
    /** null: no step of its own in the conversation. */
    label: string | null;
    busy: string;
    command: string;
    args: string[];
    /** Mandrill's own command: it asks over the channel when an agent wants to run something. */
    own?: boolean;
    then?: (code: number | null, stdout: string) => void;
    echoStdout?: boolean;
    lead?: string[];
    /** The command as verbose shows it. */
    shown?: string;
    /** `command` is a line for the system's own shell. */
    shell?: boolean;
    /** A turn of Mandrill's, told over the channel. */
    turn?: TurnAsked;
    /** Its process, started before; `ready` when it has said that it can begin. */
    ahead?: { proc: ChildProcess; ready: boolean } | null;
  }): void {
    if (this.child) return this.info("Busy with the last command; esc interrupts it.");
    const echo = p.echoStdout ?? true;
    const run = p.busy === "run";
    const started = Date.now();
    this.restsSince = null;
    clearTimeout(this.awayFor);
    this.recapper?.kill("SIGINT"); // the user is back already
    this.pondering = WAITS;
    if (p.label) this.add({ kind: "step", text: p.label, ...(p.shown ? { command: p.shown } : {}) });
    this.set({ busy: { label: p.busy, since: started }, crew: p.lead ?? [], working: null, steers: !!p.turn, hurries: !!p.turn && !p.turn.compact, ...(run ? { graphShown: true } : {}) }); // a plan at work shows its graph
    const proc = (p.ahead?.proc ?? this.spawn(p)) as ChildProcessWithoutNullStreams;
    this.apart = null;
    this.talking = !!p.turn;
    this.crewing = false;
    this.stopping = false;
    this.hurried = false;
    this.stopped = false;
    proc.on("message", (m: PermissionMessage | ApartMessage | ChatMessage | WorkingMessage) => {
      if (m?.type === "working") return this.heardOf(m.working);
      if (m?.type === "chat") return this.hear(m.event, p.turn);
      if (m?.type === "apart") this.apart = m.id;
      if (m?.type === "permission") this.set({ permit: { id: m.id, question: m.question, since: Date.now() } });
    });
    this.child = proc;
    if (p.ahead?.ready) this.hear({ kind: "ready" }, p.turn);
    let stdout = "";
    for (const stream of [proc.stdout, proc.stderr]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (stream === proc.stdout) stdout += chunk;
        if (stream === proc.stdout && !echo) return;
        const parts = (rest + chunk).split(/\r?\n/);
        rest = parts.pop() ?? "";
        for (const line of parts) this.step(line);
        const text = parts.filter((l, i) => l.trim() || (i > 0 && parts[i - 1]!.trim())).join("\n");
        if (text.trim()) this.add({ kind: "out", text });
      });
      stream.on("end", () => rest.trim() && (stream !== proc.stdout || echo) && this.add({ kind: "out", text: rest }));
    }
    proc.on("close", (code, signal) => {
      this.child = null;
      this.files = null;
      this.known = null;
      this.offered = null;
      this.talking = false;
      if (this.state.writing.trim()) this.add({ kind: "answer", text: this.state.writing, own: true }); // cut short
      const done = this.state.todo.every((t) => t.status === "done");
      // Back to the conversation, where the result is.
      this.set({ permit: null, question: null, busy: null, hurries: false, crew: [], working: null, writing: "", thought: "", ...(done ? { todo: [] } : {}), ...(run || p.turn ? { graphShown: false } : {}), ...(p.turn ? { fastDo: null } : {}) });
      const took = duration(Date.now() - started);
      const next = this.hurried && this.state.queued.length > 0; // it says why this one ended
      if (p.turn && !next && (signal || code === 130)) this.add({ kind: "info", text: "Stopped. What was done so far stays; say how to go on.", own: true });
      else if (code !== 0 && !next) signal || code === 130 || this.stopped ? this.info(`Stopped after ${took}.`) : this.bad(`exited with ${code} after ${took}`);
      else if (code === 0 && p.label) this.add({ kind: "ok", text: `done in ${took}` });
      else if (code === 0 && p.turn && !p.turn.compact && Date.now() - started >= DONE_MS) this.add({ kind: "took", text: `${DONE[this.state.entries.length % DONE.length]} for ${took}`, own: true });
      this.counted();
      p.then?.(code, stdout);
      this.nextQueued();
      if (!this.child && p.turn) {
        this.restsSince = Date.now();
        this.waitAway();
      }
    });
    proc.on("error", (err) => this.bad(err.message));
  }

  private spawn(p: { command: string; args: string[]; own?: boolean; shell?: boolean }): ChildProcess {
    return spawn(p.command, p.args, {
      cwd: this.o.paths.root,
      shell: p.shell ?? false,
      windowsHide: true, // else each command flashes a console over the desktop app
      env: { ...process.env, NO_COLOR: "1", [MODEL_ENV]: this.state.model, ...(p.own ? { ...this.o.cli.env, [ASK_ENV]: "1", [SESSION_ENV]: this.state.session } : {}) },
      stdio: ["pipe", "pipe", "pipe", ...(p.own ? (["ipc"] as const) : [])],
    });
  }

  /** The process of the next turn, which starts while the user types: starting it takes longer than the way to the model. */
  private ahead: { proc: ChildProcess; of: string; ready: boolean; gone: boolean; idle: NodeJS.Timeout } | null = null;
  private turnArgs = () => [...this.o.cli.args, "chat", "--session", this.state.session];
  /** What it is started with that may change before it is needed. */
  private turnOf = () => JSON.stringify([this.state.session, this.state.model, this.state.effort, this.state.mode]);
  /** The user is typing this. A message to Mandrill is on its way, unless it is a command. */
  typing(text: string): void {
    if (this.child || !this.live || !text.trim() || /^\s*[/!]/.test(text)) return;
    const of = this.turnOf();
    if (this.ahead?.of === of) return void this.ahead.idle.refresh(); // also one that ended: it would again
    this.dropAhead();
    const proc = this.spawn({ command: this.o.cli.command, args: [...this.turnArgs(), "--ahead", ...(this.state.mode === "plan" ? ["--plan-mode"] : [])], own: true });
    const ahead = { proc, of, ready: false, gone: false, idle: setTimeout(() => this.dropAhead(), AHEAD_MS).unref() };
    this.ahead = ahead;
    proc.on("message", (m: ChatMessage) => {
      if (m?.type === "chat" && m.event.kind === "ready") ahead.ready = true;
    });
    const gone = () => void (ahead.gone = true);
    proc.on("exit", gone).on("error", gone).on("disconnect", gone);
  }
  /** Ends it: with its screen gone it stops by itself. */
  private dropAhead(): void {
    const { ahead } = this;
    this.ahead = null;
    if (!ahead) return;
    clearTimeout(ahead.idle);
    // It ends by itself; this program need not wait for that.
    const { stdin, stdout, stderr } = ahead.proc;
    for (const s of [stdout, stderr]) s?.resume();
    for (const s of [stdin, stdout, stderr]) (s as Socket | null)?.unref();
    ahead.proc.unref();
    if (!ahead.gone) ahead.proc.disconnect();
  }
  private takeAhead(): { proc: ChildProcess; ready: boolean } | null {
    const { ahead } = this;
    if (!ahead || ahead.gone || ahead.of !== this.turnOf()) return this.dropAhead(), null;
    this.ahead = null;
    clearTimeout(ahead.idle);
    for (const event of ["message", "exit", "error", "disconnect"]) ahead.proc.removeAllListeners(event);
    return ahead;
  }

  private heardOf(working: Working[]): void {
    // With nobody of the crew at work, a turn is Mandrill's own again.
    this.set({ working: working.length || !this.talking || this.crewing ? working : null });
  }
  /** The steps of a change, from its output. */
  private step(line: string): void {
    const { fastDo } = this.state;
    const text = fastDo && parseStep(line);
    if (text && fastDo.steps.at(-1)?.text !== text) this.set({ fastDo: { ...fastDo, steps: [...fastDo.steps, { text, at: Date.now() }] } });
  }

  private runCli(args: string[], then?: (code: number | null, stdout: string) => void, echoStdout = true): void {
    const [name] = args as [string];
    if (AT_WORK[name] && this.state.todo.length && !this.child) this.set({ todo: [] }); // the steps of a turn that is over
    this.runProcess({
      label: stepLabel(args),
      busy: args.includes("--questions") ? "seeing what to ask" : args.includes("--save") ? "writing the plan" : (AT_WORK[name] ?? name),
      command: this.o.cli.command,
      args: [...this.o.cli.args, ...args],
      own: true,
      then,
      echoStdout,
      lead: args.includes("--questions") ? ["Silverback"] : args.includes("--save") ? [] : name === "skill" && args[1] === "run" ? ["Capuchin"] : LEAD[name] ? [LEAD[name]] : [],
      shown: ["mandrill", ...args].map((a) => (/^[\w./=-]+$/.test(a) ? a : JSON.stringify(a))).join(" "),
    });
  }

  // Interactive planning: questions in rounds, a brief to approve, a reviewed draft to write, then revisions until /run.
  private reviewPlan = (id: string) => (code: number | null) => {
    if (code !== 0) return;
    this.set({ pinned: null, planning: { stage: "reviewing", planId: id }, graphShown: true });
    this.info("Review the plan (ctrl+g switches between its graph and this conversation). Say what to change and Silverback revises it, or run it.");
  };
  /** A draft from mandrill plan --json: shown in full, with the reviewers' verdict, then offered for writing. */
  private offerDraft = (code: number | null, stdout: string) => {
    let graph: Graph | undefined;
    try {
      graph = code === 0 ? (JSON.parse(stdout) as Graph) : undefined;
    } catch {
      // Not a plan; the error is already in the conversation.
    }
    if (!graph) return this.set({ planning: null });
    this.add({ kind: "answer", text: renderPlanMarkdown(graph) });
    const verdict = !graph.review
      ? "The plan was not reviewed."
      : graph.review.approved
        ? `Orangutan and Baboon approved the plan (${graph.review.rounds} round(s)).`
        : `Orangutan and Baboon did not approve it after ${graph.review.rounds} round(s); their last findings are under Plan review.`;
    this.set({ planning: { stage: "approving", draftId: graph.id } });
    this.add({ kind: "ask", text: verdict });
  };
  /** fast-do: one change; afterwards follow-ups keep changing it: uncommitted in the checkout, so --allow-dirty, or on its own branch. */
  private doTask(task: string): void {
    if (!this.child) this.set({ fastDo: { task, steps: [] }, graphShown: true }); // its steps show as a graph while it works
    this.runCli(["do", "--", task], (code) => {
      this.set({ fastDo: null, graphShown: false });
      if (code !== 0 && code !== 1) return this.set({ planning: null }); // 1: a gate failed, the change is still there to follow up
      const { apart } = this;
      this.set({ planning: { stage: "following", task, ...(apart ? { apart } : {}) } });
      if (apart) return this.info(`The change is committed on branch mandrill/${apart}. Say what to change next${code === 0 ? `, or /merge ${apart} to bring it into your branch` : ""}.`);
      this.info("The change is in your working tree, uncommitted (!git diff shows it). Say what to change next, or start something else.");
    });
  }
  /** After a run: a finished plan whose final review did not fail is offered for merging into the branch checked out. */
  private offerMerge(planId: string): void {
    const { paths } = this.o;
    let state: GraphState | null;
    try {
      state = loadSnapshot(paths, planId).state;
    } catch {
      return;
    }
    if (!state || !summarize(state).done || state.finalReview?.passed === false) return;
    const into = currentBranch(paths.root);
    if (!into || into === `mandrill/${planId}`) return this.info(`The plan is done. Check out the branch to merge it into, then /merge ${planId}.`);
    this.set({ planning: { stage: "merging", planId, into } });
    this.add({ kind: "ask", text: "The plan is done and checked." });
  }
  /** First Silverback's questions; then the plan or the change. */
  private startInterview(work: "plan" | "do", goal: string, round = 1): void {
    this.runCli(
      [work, "--questions", "--json", "--", goal],
      (code, stdout) => {
        if (code !== 0) return this.set({ planning: null });
        let interview: { questions?: AskedQuestion[]; brief?: string } = {};
        try {
          interview = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as typeof interview;
        } catch {
          // No questions to show; go straight on.
        }
        const questions = (interview.questions ?? []).map((q) => ({
          ...q, question: plain(q.question), options: q.options.map(plain),
          ...(q.header ? { header: plain(q.header).slice(0, 16) } : {}), ...(q.details ? { details: q.details.map(plain) } : {}),
        }));
        if (!questions.length) return work === "plan" ? this.confirmPlan(goal, interview.brief ?? "") : this.doTask(goal);
        this.set({ planning: { stage: "answering", for: work, goal, questions, round } });
      },
      false,
    );
  }
  /** Silverback's brief (what it understood and will plan); the plan is made only once the user agrees. */
  private confirmPlan(goal: string, brief: string): void {
    this.set({ planning: { stage: "confirming", goal } });
    this.add({ kind: "ask", text: brief ? `Silverback's brief:\n${brief}` : "Silverback has no more questions." });
  }
  private answered(p: Extract<Planning, { stage: "answering" }>, answers: string[]): void {
    this.sayAnswers("Silverback asked", p.questions, answers, false);
    this.set({ planning: null });
    const task = withAnswers(p.goal, p.questions, answers);
    if (p.for === "do") return this.doTask(task);
    // The answers may open follow-ups; after the last round Silverback plans with what it has.
    if (p.round < INTERVIEW_ROUNDS) this.startInterview("plan", task, p.round + 1);
    else this.confirmPlan(task, "");
  }
  private revisePlan(id: string, change: string): void {
    this.runCli(["plan", "--revise", id, "--json", "--", change], this.offerDraft, false);
  }
  private runPlanNow(args: string[]): void {
    this.set({ planning: null }); // planning is over; the screen shows the run
    this.runCli(args, () => this.offerMerge(args.at(-1)!));
  }

  /** Something said to Mandrill, who has the conversation in mind; a new turn of it. */
  private talkTo(text: string, compact = false): void {
    const { planning, snap, entries, mode } = this.state;
    const before = compact ? entries : entries.slice(0, entries.findLastIndex((e) => e.kind === "user"));
    const facts = snap ? planFacts(snap) : "";
    const told = `${this.state.session} ${facts}`;
    const situation = [
      told !== this.toldPlan && facts,
      planning?.stage === "reviewing" && `The user is reviewing plan ${planning.planId}, which has not run. If they want it changed, use plan with revise.`,
      planning?.stage === "following" && (planning.apart ? `A change was just made on a branch of its own, ${planning.apart}: ${planning.task.split("\n")[0]}. Go on with it through delegate with on, or merge it.` : `Capuchin just made a change, which is uncommitted in the checkout: ${planning.task.split("\n")[0]}`),
    ].filter(Boolean).join("\n");
    this.toldPlan = told;
    const room = { chars: 30_000, each: 6000 };
    const typed = compact ? undefined : entries.at(before.length)?.text;
    const turn: TurnAsked = {
      text,
      ...(typed && typed !== text ? { typed } : {}),
      talk: talkOf(before, room),
      since: talkOf(before.slice(before.findLastIndex((e) => e.own) + 1), room),
      ...(situation ? { situation } : {}),
      ...(mode === "plan" ? { planMode: true } : {}),
      ...(compact ? { compact } : {}),
    };
    this.set({ planning: null, todo: [] });
    this.runProcess({ label: null, busy: compact ? "summing up the conversation" : WAITS, command: this.o.cli.command, args: this.turnArgs(), own: true, echoStdout: false, lead: ["Mandrill"], turn, ahead: this.takeAhead() });
  }
  /** What Mandrill says and does in its turn. */
  /** What the model is likely at until it says or does something: what it did last tells. */
  private pondering = WAITS;
  private did = "";
  private hear(e: ChatEvent, turn: TurnAsked | undefined): void {
    const { busy } = this.state;
    const own = true;
    const label = (text: string) => busy && this.set({ busy: { ...busy, label: text } });
    switch (e.kind) {
      case "ready":
        return void (turn && this.child?.send?.({ type: "start", turn } satisfies ToChat, () => {}));
      case "text":
        // Until the model answers there is nothing to tell but that.
        if (e.start) label(this.pondering);
        else if (busy?.label !== "answering") label("answering");
        return this.set({ writing: (e.start ? "" : this.state.writing) + e.text, thought: "" });
      case "thought":
        if (busy && busy.label !== "thinking") label("thinking");
        return void (e.text && this.set({ thought: this.state.thought + e.text }));
      case "said":
        this.set({ writing: "", thought: "" });
        label(this.pondering);
        return this.add({ kind: "answer", text: e.text, own });
      case "doing":
        this.did = e.text;
        this.pondering = afterwards(e.text) ?? this.pondering;
        return void label(e.text);
      case "line":
        this.step(e.text);
        return this.add({ kind: "out", text: e.text, own });
      case "tool": {
        const { title, ...tool } = e.tool;
        this.pondering = afterwards(this.did, tool.bad) ?? this.pondering;
        label(this.pondering);
        return this.add({ kind: "tool", text: title, tool, own });
      }
      case "todo":
        return this.set({ todo: e.items });
      case "crew": {
        const [name = ""] = e.args;
        const step = stepLabel(e.args);
        this.crewing = true;
        this.set({ hurries: false }); // it would stop the crew
        if (step) this.add({ kind: "step", text: step, own });
        return this.set({
          busy: { label: AT_WORK[name] ?? "working", since: Date.now() },
          crew: LEAD[name] ? [LEAD[name]] : [],
          working: null,
          ...(name === "plan" || name === "run" ? { todo: [] } : {}), // the plan takes the place of the steps it had for itself
          ...(name === "run" ? { graphShown: true } : {}),
          ...(name === "do" ? { fastDo: { task: e.args.at(-1)!, steps: [] }, graphShown: true } : {}),
        });
      }
      case "crewDone":
        this.crewing = false;
        return this.set({ hurries: !this.hurried, busy: { label: (this.pondering = "going over what the crew did"), since: Date.now() }, crew: ["Mandrill"], fastDo: null, graphShown: false, working: null });
      case "working":
        return this.heardOf(e.working);
      case "plan":
        return this.pin(e.id);
      case "ask":
        return this.set({ question: { id: e.id, asked: e.asked }, graphShown: false });
      case "meter":
        this.meter = e.meter;
        return this.redraw();
      case "perform": {
        const setting = settingOf(e.command);
        return setting && setting.action.kind !== "cli" ? this.perform(setting.action) : undefined;
      }
      case "unsaid":
        return this.unqueue(e.count);
      case "heard": {
        const said = this.state.queued.slice(0, e.count);
        this.set({ queued: this.state.queued.slice(e.count) });
        return this.add(...said.map((text): Entry => ({ kind: "user", text, own })));
      }
      case "info":
      case "bad":
        return this.add({ kind: e.kind, text: e.text, own });
    }
  }
  /** What was typed while something was at work: messages go together, a command by itself. */
  private nextQueued(): void {
    const { queued, planning } = this.state;
    if (this.child || !queued.length) return;
    const plain = queued.findIndex((t) => /^[/!]/.test(t));
    const n = plain === 0 ? 1 : plain < 0 ? queued.length : plain;
    // What was said while the plan was in the making belongs in it, not after it.
    if (plain !== 0 && (planning?.stage === "confirming" || planning?.stage === "approving")) {
      const text = queued.slice(0, n).join("\n\n");
      this.set({ queued: queued.slice(n), planning: null });
      this.add({ kind: "user", text }, { kind: "info", text: "You said this meanwhile, so it goes into the plan." });
      return planning.stage === "confirming" ? this.addToGoal(planning.goal, text) : this.revisePlan(planning.draftId, text);
    }
    if (askingIn(this.state)) return;
    this.set({ queued: queued.slice(n) });
    this.act(queued.slice(0, n).join("\n\n"));
    this.nextQueued(); // a command that started nothing makes way for the next
  }
  /** Takes back the last thing said to Mandrill: the files it edited since, and the conversation. */
  private undo(): void {
    const { paths } = this.o;
    const other = paths.plain ? null : holderOf(paths, CHECKOUT);
    if (other) return this.bad(`Another Mandrill is changing files here: ${sayHolder(other)}. Try again when it is done.`);
    const { session, entries } = this.state;
    const back = undoTurn(paths.root, session);
    if (!back) return this.info("There is nothing to take back.");
    const at = entries.findLastIndex((e) => e.kind === "user" && e.text === back.prompt);
    if (at >= 0) {
      this.set({ entries: entries.slice(0, at), planning: null, todo: [] });
      try {
        rewriteSession(this.dir, session, this.state.entries);
      } catch {
        // It is shown as it is; only /resume would bring the rest back.
      }
    }
    this.add({
      kind: "info",
      own: true,
      text: [
        back.restored.length ? `Taken back; as they were before: ${back.restored.join(", ")}.` : "Taken back; no file had been edited.",
        back.kept.length && `Changed again since, so left alone: ${back.kept.join(", ")}.`,
        "What commands or the crew changed stays.",
      ].filter(Boolean).join(" "),
    });
    this.o.onDraft(back.prompt);
  }
  /** In a folder that is no repository, or with `home` apart from any project: Capuchin does it at once, and says what it did or what is still open. */
  private doInFolder(task: string, home = false): void {
    const talk = talkOf(this.state.entries);
    this.runCli(["do", ...(home ? ["--home"] : []), ...(talk ? [`--conversation=${talk}`] : []), "--", task], (code, stdout) => code === 0 && this.add({ kind: "answer", text: stdout.trim() }), false);
  }

  /** The questions and what the user said to them, once they are answered. */
  private sayAnswers(who: string, questions: AskedQuestion[], answers: string[], own: boolean): void {
    this.add({ kind: "ask", text: `${who}:\n${questions.map((q, i) => `${q.question}\n  → ${!answers[i] || answers[i] === NOT_ANSWERED ? "(left open)" : answers[i]}`).join("\n")}`, ...(own ? { own } : {}) });
  }
  /** Answers what is asked, one answer for each question; "-" leaves one open. */
  answer(answers: string[]): void {
    const { question, planning } = this.state;
    if (question) {
      this.set({ question: null });
      this.sayAnswers("Mandrill asked", question.asked.questions, answers, true);
      return void this.child?.send?.({ type: "answer", id: question.id, answers } satisfies ToChat, () => {});
    }
    if (this.child || !asking(planning)) return;
    if (planning!.stage === "answering") return this.answered(planning as Extract<Planning, { stage: "answering" }>, answers);
    const text = answers[0]?.trim();
    if (text) this.act(text); // these are asked by code, so a /command or !line typed here is the user's own
  }

  /** What was typed: an answer to what is asked, a /command, a !shell line, or something for Mandrill. */
  submit(text: string): void {
    if (!text.trim()) return;
    if (this.history.at(-1) !== text) {
      this.history.push(text);
      try {
        appendHistory(this.dir, text);
      } catch {
        // History is a convenience; a write error must not stop the command.
      }
    }
    const typed = !/^[/!]/.test(text);
    const { question, queued } = this.state;
    if (typed && (question || (this.state.planning?.stage === "answering" && !this.child))) return this.answer([text]);
    // Mandrill hears it as it works; anything else, and all of it while something else is at work, waits its turn.
    if (this.child && waits(parseInput(text, null))) {
      if (typed && this.talking && queued.every((q) => !/^[/!]/.test(q))) this.child.send?.({ type: "say", text } satisfies ToChat, () => {});
      return this.set({ queued: [...queued, text] });
    }
    this.act(text);
  }
  private act(text: string): void {
    const action = parseInput(text, this.state.snap?.graph.id ?? null);
    if (action) this.perform(action, text);
  }

  /** `text`: as it was typed; without it the command comes from Mandrill, and the user's words are in the conversation already. */
  private perform(action: Action, text?: string): void {
    if (action.kind === "recap") return this.recap();
    if (action.kind === "btw") return this.askAside(action.question); // no part of the conversation
    if (action.kind === "panel") return this.o.onPanel(action.tab); // looked at and closed; nothing for the conversation
    if (action.kind === "providers") return this.o.onProviders();
    if (action.kind === "settings") return this.o.onSettings();
    if (action.kind === "theme" && !action.use) return this.o.onThemes?.();
    if (action.kind === "theme" || action.kind === "addTheme") {
      try {
        const id = action.kind === "theme" ? action.use! : addTheme(path.resolve(this.o.paths.root, action.file.replace(/^~(?=[\\/])/, homedir()))).id;
        const { ok, said } = this.saveSetting("user", "theme", id);
        return ok ? this.info(`The theme is ${findTheme(id).name}.`) : this.bad(said);
      } catch (err) {
        return this.bad((err as Error).message);
      }
    }
    if (this.o.onOpen && action.kind === "resume") {
      const found = this.sessions().find((s) => s.id.startsWith(action.target));
      return found ? this.o.onOpen(found.id) : this.bad(`No conversation ${action.target}; type /resume and a space to see them.`);
    }
    if (this.o.onOpen && this.child && action.kind === "clear") return this.o.onOpen(null); // this one goes on with its work
    if (this.child && (action.kind === "clear" || action.kind === "resume" || action.kind === "undo")) return this.info("Something is still at work; esc stops it.");
    if (action.kind === "statusline") {
      if (text !== undefined) this.add({ kind: "user", text });
      if (this.o.statusBar) return this.info("The status line is the terminal's: type this in mandrill there. This window has a status bar of its own.");
      return this.setStatusLine(action.command);
    }
    if (action.kind === "undo") return this.undo();
    if (action.kind === "mode") return this.setMode(action.to ?? (this.state.mode === "plan" ? "build" : "plan"));
    if (action.kind === "clear" || action.kind === "resume") this.recapper?.kill("SIGINT");
    if (action.kind === "clear") return this.set({ session: newSessionId(), asides: [], aside: null, entries: [], planning: null, todo: [] }), this.counted(); // the old one stays on disk for /resume
    if (action.kind === "resume") {
      // Typed in the conversation being left, so it is not part of either.
      const found = this.sessions().find((s) => s.id.startsWith(action.target));
      if (!found) return this.bad(`No conversation ${action.target}; type /resume and a space to see them.`);
      this.set({ session: found.id, asides: [], aside: null, planning: null, todo: [], entries: [...loadSession(this.dir, found.id), { kind: "info", text: `Resumed "${found.title}".` }] });
      return this.counted();
    }
    const shell = action.kind === "shell";
    if (text !== undefined) this.add({ kind: "user", text: shell ? text.trim().slice(1).trim() : text, ...(shell ? { shell } : {}) });
    this.set({ graphShown: false }); // what follows is said in the conversation; work that has a graph shows it again
    const { planning } = this.state;
    // Plain text answers what is being asked; anything else goes to Mandrill.
    if (planning && text !== undefined && !text.startsWith("/") && !shell && this.reply(planning, text)) return;
    switch (action.kind) {
      case "ask":
        return this.talkTo(action.text);
      case "compact":
        return this.talkTo("", true);
      case "shell":
        return process.platform === "win32"
          ? this.runProcess({ label: action.command, busy: "shell", command: action.command, args: [], shell: true })
          : this.runProcess({ label: action.command, busy: "shell", command: process.env.SHELL || "/bin/sh", args: ["-c", action.command] });
      case "cli": {
        const [name, arg] = action.args as [string, string];
        if (name === "setup") return this.doInFolder(arg, true);
        if (name === "do" && this.o.paths.plain) return this.doInFolder(arg);
        if (name === "plan" || name === "do") {
          this.set({ planning: null, ...(name === "plan" ? { pinned: null } : {}) });
          return this.startInterview(name, arg);
        }
        if (name === "run") return this.runPlanNow(action.args);
        if (name === "merge" && planning?.stage === "merging") this.set({ planning: null }); // that was the answer
        if (name === "describe") return this.runCli(action.args, (code, stdout) => code === 0 && this.add({ kind: "answer", text: stdout.trim() }), false);
        if (name === "update" && this.o.ownInstaller) return this.info("This copy came with its own installer; install the newer version over it.");
        return this.runCli(action.args);
      }
      case "skill":
        return this.talkTo(`Carry out the skill ${action.name}${action.request ? `: ${action.request}` : "."}`);
      case "quit":
        return this.o.onQuit();
      case "model": {
        if (!action.target) return this.info(`Model: ${this.state.model}. Type /model and a space to pick another.`);
        this.set({ model: action.target });
        this.redraw();
        this.keep({ model: action.target });
        this.info(`Model: ${action.target}, for every agent from the next command on (a model set per agent in .mandrill/config.json still wins).`);
        // Said now rather than when the first agent fails; and one that cannot be used is no default for other projects.
        const problems = modelProblems([action.target]);
        if (problems.length) return this.bad(problems.join("\n"));
        try {
          saveUserDefault({ model: action.target });
        } catch (err) {
          this.bad(`Kept for this project only: ${(err as Error).message}`);
        }
        return;
      }
      case "effort": {
        const { level } = action;
        if (!level) return this.info(`Effort: ${this.state.effort}. Type /effort and a space to pick another.`);
        // Kept for this project only where that is needed: the project's file asks for another one.
        const wrong = this.change(() => {
          this.keep({ effort: undefined });
          saveUserDefault({ effort: level });
          if (loadConfig(this.o.paths.config).effort !== level) this.keep({ effort: level });
        });
        if (wrong) return this.bad(wrong);
        this.set({ effort: level });
        return this.info(`Effort: ${level}, for every agent from the next command on.`);
      }
      case "verbose": {
        const on = action.on ?? !this.state.verbose;
        this.setVerbose(on);
        return this.info(on ? "Verbose on: every tool call and the commands behind the steps are shown." : "Verbose off: a row for each agent, changing in place as it works.");
      }
      case "help":
        return this.info(this.o.help);
      case "follow":
        this.pin(null);
        return this.info("Showing the newest plan.");
      case "plans": {
        const all = loadPlans(this.o.paths);
        return this.info(all.length ? all.map((p, i) => `${String(i + 1).padStart(3)}  ${planMark(p)} ${planTime(p.createdAt)}  ${`${p.passed}/${p.nodes}`.padEnd(5)} ${p.id}  ${p.goal.split("\n")[0]}`).join("\n") : "No plans yet.");
      }
      case "open": {
        const all = loadPlans(this.o.paths);
        const n = Number(action.target);
        const found = Number.isInteger(n) && n >= 1 ? all[n - 1] : all.find((p) => p.id.startsWith(action.target));
        if (!found) return this.bad(`No plan ${action.target}; see /plans.`);
        this.pin(found.id);
        this.showGraph(true);
        return this.info(`Showing plan ${found.id}: ${found.goal.split("\n")[0]}. /follow shows the newest again.`);
      }
      case "error":
        return this.bad(action.message);
    }
  }

  /** Shows a plan, or the newest one with null. */
  pin(id: string | null): void {
    this.set({ pinned: id });
    this.tick();
  }

  private addToGoal(goal: string, text: string): void {
    this.startInterview("plan", `${goal}\n\nThe user added, after reading Silverback's brief: ${text}`, INTERVIEW_ROUNDS);
  }

  /** Whether the text answered what is being asked. */
  private reply(planning: NonNullable<Planning>, text: string): boolean {
    switch (planning.stage) {
      case "confirming":
        this.set({ planning: null });
        if (YES.test(text)) this.runCli(["plan", "--json", "--", planning.goal], this.offerDraft, false);
        else if (NO.test(text)) this.info("Stopped; nothing was planned.");
        // A correction to the brief: Silverback takes it in, may ask once more, and briefs again.
        else this.addToGoal(planning.goal, text.trim());
        return true;
      case "approving":
        this.set({ planning: null });
        if (YES.test(text)) this.runCli(["plan", "--save", planning.draftId], this.reviewPlan(planning.draftId));
        else if (NO.test(text)) this.info(`Not written; the draft stays. mandrill plan --save ${planning.draftId} writes it later.`);
        else this.revisePlan(planning.draftId, text.trim());
        return true;
      case "merging":
        this.set({ planning: null });
        if (YES.test(text)) this.runCli(["merge", planning.planId]);
        else this.info(`Kept mandrill/${planning.planId}. /merge merges it later.`);
        return true;
      default:
        return false;
    }
  }
}
