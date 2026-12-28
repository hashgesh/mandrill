import type { Asked } from "./commands.js";

/**
 * Answering questions as in Claude Code: numbered answers to pick from, one to type, a tab for each question when there
 * are several, and a look over the answers before they are sent. Free of Node, as the desktop window uses it too.
 */

export interface Answering {
  /** The question looked at; one past the last is the look over the answers. */
  tab: number;
  row: number;
  /** For each question: the options picked, by number, and what was typed instead or besides. */
  picked: number[][];
  typed: string[];
}

export const NOT_ANSWERED = "-";

export const begin = (a: Asked): Answering => ({ tab: 0, row: 0, picked: a.questions.map(() => []), typed: a.questions.map(() => "") });

export type Row = { kind: "option"; at: number } | { kind: "type" } | { kind: "next" } | { kind: "aside" } | { kind: "send" } | { kind: "cancel" };

/** What can be picked on the tab looked at, from top to bottom. */
export function rowsOf(a: Asked, tab: number): Row[] {
  const q = a.questions[tab];
  if (!q) return [{ kind: "send" }, { kind: "cancel" }];
  return [...q.options.map((_, at): Row => ({ kind: "option", at })), { kind: "type" }, ...(q.multi ? [{ kind: "next" } as const] : []), ...(a.aside ? [{ kind: "aside" } as const] : [])];
}

export const answered = (s: Answering, i: number): boolean => s.picked[i]!.length > 0 || !!s.typed[i]!.trim();

/** The answers in words, one for each question. */
export const answersOf = (a: Asked, s: Answering): string[] =>
  a.questions.map((q, i) => [...[...s.picked[i]!].sort((x, y) => x - y).map((at) => q.options[at]!), ...(s.typed[i]!.trim() ? [s.typed[i]!.trim()] : [])].join(", ") || NOT_ANSWERED);

/** Several questions are looked over before they are sent; a single one goes at once. */
export const tabbed = (a: Asked): boolean => a.questions.length > 1;

type Step = { state: Answering } | { answers: string[] } | { cancel: true };

function onwards(a: Asked, s: Answering): Step {
  return tabbed(a) ? { state: { ...s, tab: s.tab + 1, row: 0 } } : { answers: answersOf(a, s) };
}
const put = <T>(all: T[], at: number, v: T): T[] => all.map((x, i) => (i === at ? v : x));

/** Picks a row: enter, its number, or a click. */
export function pick(a: Asked, s: Answering, row: number): Step {
  const chosen = rowsOf(a, s.tab)[row];
  const at = { ...s, row };
  switch (chosen?.kind) {
    case "option": {
      const had = s.picked[s.tab]!;
      if (a.questions[s.tab]!.multi) return { state: { ...at, picked: put(s.picked, s.tab, had.includes(chosen.at) ? had.filter((x) => x !== chosen.at) : [...had, chosen.at]) } };
      return onwards(a, { ...at, picked: put(s.picked, s.tab, [chosen.at]), typed: put(s.typed, s.tab, "") });
    }
    case "type":
      if (!s.typed[s.tab]!.trim()) return { state: at };
      return a.questions[s.tab]!.multi ? { state: { ...at, row: row + 1 } } : onwards(a, { ...at, picked: put(s.picked, s.tab, []) });
    case "next":
      return !tabbed(a) && !answered(s, 0) ? { state: at } : onwards(a, at);
    case "aside":
      return { answers: a.questions.map((_, i) => (answered(s, i) ? answersOf(a, s)[i]! : a.aside!.answer)) };
    case "send":
      return { answers: answersOf(a, s) };
    case "cancel":
      return { cancel: true };
    default:
      return { state: s };
  }
}

export function type(s: Answering, text: string): Answering {
  return { ...s, typed: put(s.typed, s.tab, text) };
}
/** What was pasted is part of an answer, never a key. */
export function paste(a: Asked, s: Answering, text: string): Answering {
  const own = rowsOf(a, s.tab).findIndex((r) => r.kind === "type");
  return own < 0 ? s : type({ ...s, row: own }, s.typed[s.tab]! + text.replace(/\s+/g, " "));
}
export const toTab = (a: Asked, s: Answering, by: 1 | -1): Answering => (tabbed(a) ? { ...s, tab: Math.min(a.questions.length, Math.max(0, s.tab + by)), row: 0 } : s);

export interface QuestionKey {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  tab?: boolean;
  shift?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

/** A key; escape is the screen's own. */
export function press(a: Asked, s: Answering, ch: string, key: QuestionKey): Step {
  const rows = rowsOf(a, s.tab);
  const typing = rows[s.row]?.kind === "type";
  if (key.upArrow || key.downArrow) return { state: { ...s, row: (s.row + (key.upArrow ? rows.length - 1 : 1)) % rows.length } };
  if (key.leftArrow || key.rightArrow || key.tab) return { state: toTab(a, s, key.leftArrow || key.shift ? -1 : 1) };
  if (key.return) return pick(a, s, s.row);
  const text = s.typed[s.tab] ?? "";
  if (key.backspace || key.delete) return { state: typing ? type(s, [...text].slice(0, -1).join("")) : s };
  if (key.ctrl || key.meta || !ch) return { state: s };
  if (!typing && ch === " ") return pick(a, s, s.row);
  if (!typing && /^[1-9]$/.test(ch)) return Number(ch) <= rows.length ? pick(a, s, Number(ch) - 1) : { state: s };
  // Any other letter begins an answer of one's own.
  const own = rows.findIndex((r) => r.kind === "type");
  if (own < 0) return { state: s };
  const [first = "", ...more] = ch.split(/\r\n?|\n/);
  const next = type({ ...s, row: own }, text + first);
  return more.length ? pick(a, next, own) : { state: next };
}
