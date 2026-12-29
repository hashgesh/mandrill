import { parseInput } from "./commands.js";
import { askingIn, type Conversation } from "./conversation.js";
import { atWork, sayWorking } from "./agents.js";
import { endOf, markSession, type SessionInfo } from "./session.js";

/**
 * The conversations of one folder that are open at once, of which one is on screen. The others go on working behind it;
 * they end with the TUI. src/tui/sessions.tsx draws them as a list.
 */

export type Group = "pinned" | "needs" | "working" | "done";
export interface SessionRow {
  id: string;
  title: string;
  group: Group;
  state: "asks" | "working" | "done" | "failed";
  /** What it wants, does or said last, in one line; and whole. */
  says: string;
  full: string;
  /** Since when it is so. */
  at: number;
  pinned: boolean;
  /** Ended while another one was on screen, and not looked at since. */
  fresh: boolean;
  /** The one on screen before the list. */
  here: boolean;
}
export interface Others {
  waiting: number;
  working: number;
  done: number;
}

const GROUPS: Group[] = ["pinned", "needs", "working", "done"];
/** What a conversation can be started with, or told, without being looked at. */
const SENT = ["ask", "cli", "shell", "skill", "compact"];
const oneLine = (text: string) => text.replace(/^[#>\s*-]+/, "").replace(/\*\*|`/g, "").split("\n")[0]!.trim();

type State = SessionRow["state"];
/** What a conversation held here is at. */
export function stateOf(talk: Pick<Conversation, "state">): { state: State; full: string; at?: number } {
  const s = talk.state;
  if (s.permit) return { state: "asks", full: `wants to run: ${s.permit.question.command}`, at: s.permit.since };
  const asked = askingIn(s);
  if (asked && (s.question || !s.busy)) return { state: "asks", full: asked.questions.map((q) => [q.question, ...q.options.map((o, i) => `  ${i + 1}. ${o}`)].join("\n")).join("\n") };
  if (s.busy) {
    const step = s.todo.find((t) => t.status === "now")?.text;
    const at = s.working?.at(-1);
    const lead = atWork(null, s.crew).names[0]?.name;
    return { state: "working", full: step ?? (at ? sayWorking(at) : lead ? `${lead} ${s.busy.label}` : s.busy.label), at: s.busy.since };
  }
  const end = endOf(s.entries);
  return { state: end.failed ? "failed" : "done", full: end.last };
}

export class Held {
  /** The one on screen, or that was before the list. */
  talk: Conversation;
  listed = false;
  private talks: Conversation[];
  private listeners = new Set<() => void>();
  private was = new Map<Conversation, { state: State; at: number }>();
  private fresh = new Set<Conversation>();
  private drafts = new Map<Conversation, string>();
  private live = false;
  private warned = false;
  /** Goes up with every change, for a screen to know that there was one. */
  version = 0;
  others: Others = { waiting: 0, working: 0, done: 0 };

  /** `make`: a new conversation, or the one kept under `session`. */
  constructor(private readonly make: (session?: string) => Conversation) {
    this.talk = make();
    this.talks = [];
    this.take(this.talk);
  }

  start(): void {
    this.live = true;
    for (const t of this.talks) t.start();
  }
  stop(): void {
    this.live = false;
    for (const t of this.talks) t.stop();
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  private changed(): void {
    this.version++;
    const count = (state: State) => this.talks.filter((t) => t !== this.talk && this.was.get(t)?.state === state).length;
    const next = { waiting: count("asks"), working: count("working"), done: this.fresh.size };
    if (JSON.stringify(next) !== JSON.stringify(this.others)) this.others = next;
    for (const l of this.listeners) l();
  }
  private heard(talk: Conversation): void {
    const { state } = stateOf(talk);
    const before = this.was.get(talk);
    if (before?.state !== state) {
      this.was.set(talk, { state, at: Date.now() });
      const ended = state === "done" || state === "failed";
      if (!ended) this.fresh.delete(talk);
      else if (before && (this.listed || talk !== this.talk)) this.fresh.add(talk);
    }
    // One on screen draws itself; the list and the count of the others are what changes here.
    if (this.listed || talk !== this.talk) this.changed();
  }
  private take(talk: Conversation): Conversation {
    if (!this.talks.includes(talk)) this.talks.push(talk);
    this.was.set(talk, { state: stateOf(talk).state, at: Date.now() });
    talk.subscribe(() => this.heard(talk));
    if (this.live) talk.start();
    return talk;
  }
  /** Held already, or taken up from the disk. */
  private get(id: string): Conversation {
    return this.talks.find((t) => t.state.session === id) ?? this.take(this.make(id));
  }

  /** Puts one on screen: the one with this id, or a new one. */
  open(id: string | null): void {
    const before = this.talk;
    const talk = id === null ? this.take(this.make()) : this.get(id);
    if (talk.state.verbose !== before.state.verbose) talk.setVerbose(before.state.verbose);
    this.talk = talk;
    this.listed = false;
    this.fresh.delete(talk);
    if (id !== null) markSession(talk.dir, id, { hidden: undefined });
    for (const t of this.talks) t.show(t === talk);
    // One in which nothing was said is not worth keeping.
    if (before !== talk && !before.working && !before.state.entries.some((e) => e.kind === "user")) this.drop(before);
    this.changed();
  }
  look(): void {
    this.listed = true;
    this.talk.show(false);
    this.changed();
  }
  /** Back from the list. */
  back = (): void => this.open(this.talk.state.session);
  private drop(talk: Conversation): void {
    talk.stop();
    this.talks = this.talks.filter((t) => t !== talk);
    this.fresh.delete(talk);
    this.was.delete(talk);
    this.drafts.delete(talk);
  }

  /** A new one that sets to work behind the list. Its id, or what is wrong with what was typed. */
  begin(text: string): { id: string } | { problem: string } {
    const problem = unfit(text);
    if (problem) return { problem };
    const talk = this.take(this.make());
    talk.show(false);
    talk.submit(text);
    this.changed();
    return { id: talk.state.session };
  }
  /** Says something to one without opening it; what is wrong with that, or null. */
  say(id: string, text: string): string | null {
    const held = this.talks.find((t) => t.state.session === id);
    if (text.trim() === "/stop") return held?.working ? (held.interrupt(), null) : "It is not at work.";
    if (held?.state.permit) return "It waits for your word on a command: → opens it.";
    const asked = held && stateOf(held).state === "asks" ? askingIn(held.state) : undefined;
    if (asked && !/^[/!]/.test(text)) {
      const [only, ...more] = asked.questions;
      if (more.length) return "It asks several things at once: → opens it to answer.";
      const pick = /^[1-9]$/.test(text.trim()) ? only!.options[Number(text) - 1] : undefined;
      return held!.answer([pick ?? text]), null;
    }
    const problem = unfit(text);
    if (problem) return problem;
    const talk = this.get(id);
    if (talk !== this.talk || this.listed) talk.show(false);
    talk.submit(text);
    this.fresh.delete(talk);
    this.changed();
    return null;
  }
  /** Stops one at work; one that is not is taken off the list, though /resume still has it. */
  end(id: string): void {
    const talk = this.talks.find((t) => t.state.session === id);
    if (talk?.working) return talk.interrupt();
    if (talk && stateOf(talk).state === "asks") return talk.leave(); // only its question ends
    markSession(this.talk.dir, id, { hidden: true, pinned: undefined });
    if (talk) {
      this.drop(talk);
      if (talk === this.talk) this.take((this.talk = this.make()));
    }
    this.changed();
  }
  mark(id: string, change: { name?: string; pinned?: true }): void {
    markSession(this.talk.dir, id, change);
    this.changed();
  }
  /** Whether to quit now: with others at work, it takes asking twice. */
  mayQuit(): string | null {
    const n = this.others.working + this.others.waiting;
    if (!n || this.warned) return null;
    this.warned = true;
    return `${n} other conversation${n === 1 ? " is" : "s are"} still at work and will stop. /quit again quits.`;
  }

  /** What to have in the input when it comes on screen. */
  keepDraft = (talk: Conversation, text: string): void => void this.drafts.set(talk, text);
  draftOf(talk: Conversation): string {
    const text = this.drafts.get(talk) ?? "";
    this.drafts.delete(talk);
    return text;
  }

  /** The list, group by group. */
  rows(): SessionRow[] {
    const kept = this.talk.sessions();
    const rows = kept
      .filter((s) => !s.hidden)
      .map((s) => this.row(s, this.talks.find((t) => t.state.session === s.id)))
      .filter((r) => r.title !== "(empty)" || r.state === "working" || r.state === "asks");
    // Those that wait first the longest waiting, the rest the newest first.
    return rows.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || (a.group === "needs" ? a.at - b.at : b.at - a.at) || a.id.localeCompare(b.id));
  }
  private row(s: SessionInfo, talk: Conversation | undefined): SessionRow {
    const now: { state: State; full: string; at?: number } = talk ? stateOf(talk) : { state: s.failed ? "failed" : "done", full: s.last };
    const ended = now.state === "done" || now.state === "failed";
    return {
      id: s.id, title: s.title, state: now.state, full: now.full, says: oneLine(now.full),
      group: s.pinned ? "pinned" : now.state === "asks" ? "needs" : now.state === "working" ? "working" : "done",
      at: ended ? s.updatedAt : (now.at ?? this.was.get(talk!)?.at ?? s.updatedAt),
      pinned: !!s.pinned, fresh: !!talk && this.fresh.has(talk), here: talk === this.talk,
    };
  }
}

function unfit(text: string): string | null {
  const action = parseInput(text, null);
  if (!action) return "Type what it should do.";
  if (action.kind === "error") return action.message;
  return SENT.includes(action.kind) ? null : "That belongs in a conversation: open one and type it there.";
}
