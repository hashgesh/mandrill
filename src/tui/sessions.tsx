import { Box, Text } from "ink";
import type { ReactNode } from "react";
import { at, edit, EMPTY, inputView, insert, type EditKey, type EditorState } from "./editor.js";
import { SPINNER } from "./graph.js";
import type { Group, SessionRow } from "./held.js";
import { ACCENT, MUTED, RUN_COLOR, STATUS_COLOR, WARN } from "./theme.js";

/** The list of conversations (← on an empty prompt): its keys, as a function from state to state, and how it looks. */

export interface SessionsState {
  picked: string | null;
  editor: EditorState;
  /** The picked one is shown whole, and what is typed goes to it. */
  peek: boolean;
  /** The input holds a new name for the picked one. */
  naming: boolean;
  /** ctrl+x was pressed on this one. */
  armed: string | null;
  /** All finished ones, not only the latest. */
  all: boolean;
  keys: boolean;
  problem: string;
}
export type SessionsWish =
  | { kind: "open" | "end" | "pin"; id: string }
  | { kind: "name" | "say"; id: string; text: string }
  | { kind: "begin"; text: string }
  | { kind: "back" };

export interface SessionsKey extends EditKey {
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
}

const DONE_SHOWN = 8;
const PAGE = 10;
const MORE = "+more";
const TITLE: Record<Group, string> = { pinned: "Pinned", needs: "Needs you", working: "Working", done: "Finished" };
const FILTER = /^([ns]):\s*(.*)$/i;
const STATES: Record<SessionRow["state"], string> = { asks: "needs you", working: "working", done: "finished", failed: "failed" };

export const openSessions = (picked: string | null): SessionsState => ({ picked, editor: EMPTY, peek: false, naming: false, armed: null, all: false, keys: false, problem: "" });

/** The rows to show, after the filter and without the finished ones too many. */
export function shownRows(s: SessionsState, rows: SessionRow[]): { rows: SessionRow[]; more: number } {
  const filter = s.peek || s.naming ? null : FILTER.exec(s.editor.text);
  if (filter) {
    const q = filter[2]!.trim().toLowerCase();
    return { rows: rows.filter((r) => (filter[1]!.toLowerCase() === "s" ? STATES[r.state].includes(q) : r.title.toLowerCase().includes(q))), more: 0 };
  }
  const done = rows.filter((r) => r.group === "done");
  if (s.all || done.length <= DONE_SHOWN + 1) return { rows, more: 0 };
  const cut = new Set(done.slice(DONE_SHOWN));
  return { rows: rows.filter((r) => !cut.has(r)), more: cut.size };
}

export function sessionsKey(was: SessionsState, all: SessionRow[], ch: string, key: SessionsKey): { state: SessionsState; wish?: SessionsWish } {
  const { rows, more } = shownRows(was, all);
  const ids = [...rows.map((r) => r.id), ...(more ? [MORE] : [])];
  const at_ = Math.max(0, ids.indexOf(was.picked ?? ""));
  const picked = ids[at_] ?? null;
  const row = rows[at_];
  const s = { ...was, picked, armed: null, problem: "" };
  const { text } = s.editor;
  const go = (to: number) => ({ state: { ...s, picked: ids[Math.min(ids.length - 1, Math.max(0, to))] ?? null } });
  const open = (): ReturnType<typeof sessionsKey> => (picked === MORE ? { state: { ...s, all: true, picked: all.filter((r) => r.group === "done")[DONE_SHOWN]?.id ?? null } } : row ? { state: s, wish: { kind: "open", id: row.id } } : { state: s });

  if (key.escape || (key.ctrl && ch === "c")) {
    if (s.keys) return { state: { ...s, keys: false } };
    if (s.naming) return { state: { ...s, naming: false, editor: EMPTY } };
    if (text) return { state: { ...s, editor: EMPTY } };
    if (s.peek) return { state: { ...s, peek: false } };
    return { state: s, wish: { kind: "back" } };
  }
  if (key.return) {
    // As in the prompt: alt+enter, or a line ending in "\", begins a new line.
    if (key.meta && !s.naming) return { state: { ...s, editor: insert(s.editor, "\n") } };
    if (s.naming) return row ? { state: { ...s, naming: false, editor: EMPTY }, wish: { kind: "name", id: row.id, text: text.trim() } } : { state: s };
    if (!text.trim() || (!s.peek && FILTER.test(text))) return open();
    return { state: s, wish: s.peek && row ? { kind: "say", id: row.id, text } : { kind: "begin", text } };
  }
  if (!s.naming) {
    if (key.upArrow) return go(at_ - 1);
    if (key.downArrow) return go(at_ + 1);
    if (key.pageUp) return go(at_ - PAGE);
    if (key.pageDown) return go(at_ + PAGE);
    if (!text) {
      if (key.home) return go(0);
      if (key.end) return go(ids.length - 1);
      if (key.rightArrow) return open();
      if (key.leftArrow) return { state: s };
      if (ch === " " && !key.ctrl) return { state: { ...s, peek: !!row && !s.peek } };
      if (ch === "?") return { state: { ...s, keys: !s.keys } };
    }
    if (key.ctrl && ch === "f") return { state: { ...s, peek: false, editor: at("n:") } };
    if (row && key.ctrl && ch === "t") return { state: s, wish: { kind: "pin", id: row.id } };
    if (row && key.ctrl && ch === "r") return { state: { ...s, peek: false, naming: true, editor: at(row.title) } };
    if (row && key.ctrl && ch === "x") {
      // One at work is stopped at once; to take one off the list needs a second press.
      if (row.state === "working" || row.state === "asks" || was.armed === row.id) return { state: s, wish: { kind: "end", id: row.id } };
      return { state: { ...s, armed: row.id } };
    }
  }
  const edited = edit(s.editor, ch, key);
  if (edited) return { state: { ...s, editor: edited } };
  if (key.ctrl || key.meta || key.tab || !ch) return { state: s };
  const [first = "", ...lines] = ch.split(/\r\n?|\n/);
  const typed = { ...s, editor: insert(s.editor, first) };
  // Keys can come in one chunk; a line break in it is enter.
  return lines.length ? sessionsKey(typed, all, "", { return: true }) : { state: typed };
}
export const sessionsPaste = (s: SessionsState, text: string): SessionsState => ({ ...s, editor: insert(s.editor, s.naming ? text.replace(/\s+/g, " ") : text.replace(/\r\n?/g, "\n")) });

const age = (ms: number): string => {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  return m < 1 ? `${Math.floor(Math.max(0, ms) / 1000)}s` : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};

const KEYS: [string, string][] = [
  ["enter or →", "open the picked conversation; ← on an empty prompt brings you back here"],
  ["type, then enter", "start a new conversation; it works while you stay here"],
  ["space", "look at the picked one, and answer it from here"],
  ["ctrl+x", "stop it; on a finished one, twice takes it off the list (/resume still has it)"],
  ["ctrl+t · ctrl+r", "pin it to the top · give it another name"],
  ["ctrl+f", "find by name; s: finds by state, e.g. s:failed"],
  ["esc", "back to the conversation you came from"],
];

function Mark({ row, frame }: { row: SessionRow; frame: number }) {
  if (row.state === "working") return <Text color={RUN_COLOR}>{SPINNER[frame % SPINNER.length]}</Text>;
  if (row.state === "asks") return <Text color={WARN}>✻</Text>;
  return <Text color={row.state === "failed" ? STATUS_COLOR.failed : row.fresh ? STATUS_COLOR.passed : MUTED}>{row.fresh ? "✻" : "∙"}</Text>;
}

/** Rows its input may take. */
export const SESSION_INPUT_ROWS = 6;

/** `input` draws the prompt. */
export function Sessions({ state: s, rows: all, input, quitting, now, frame, width, height }: { state: SessionsState; rows: SessionRow[]; input: (editor: EditorState, hint: string) => ReactNode; quitting?: string | null; now: number; frame: number; width: number; height: number }) {
  const { rows, more } = shownRows(s, all);
  const count = (...states: SessionRow["state"][]) => all.filter((r) => states.includes(r.state)).length;
  const picked = rows.find((r) => r.id === s.picked) ?? (s.picked === MORE && more ? undefined : rows[0]);
  const name = Math.min(Math.max(16, ...rows.map((r) => r.title.length)), Math.max(16, Math.floor(width * 0.36)));
  const lines: ReactNode[] = [];
  let at = 0;
  const pointer = (on: boolean) => <Text color={ACCENT}>{on ? "❯ " : "  "}</Text>;
  rows.forEach((r, i) => {
    if (r.group !== rows[i - 1]?.group) lines.push(...(i ? [<Text key={`gap-${r.group}`}> </Text>] : []), <Text key={r.group} bold color={r.group === "needs" ? WARN : undefined}>{TITLE[r.group]}</Text>);
    if (r === picked) at = lines.length;
    const said = r.state === "asks" && r.group === "pinned" ? `needs you · ${r.says}` : r.says;
    const when = age(now - r.at);
    const room = Math.max(4, width - 4 - 4 - name - 2 - 6);
    lines.push(
      <Box key={r.id} height={1} width={width - 4} justifyContent="space-between">
        <Text wrap="truncate-end">
          {pointer(r === picked)}
          <Mark row={r} frame={frame} />{" "}
          <Text bold={r === picked || r.fresh} color={r === picked ? ACCENT : undefined}>{(r.title.length > name ? `${r.title.slice(0, name - 1)}…` : r.title).padEnd(name)}</Text>
          {"  "}
          <Text color={r.state === "asks" ? WARN : MUTED}>{said.length > room ? `${said.slice(0, room - 1)}…` : said}</Text>
        </Text>
        <Box flexShrink={0} paddingLeft={1}><Text color={MUTED}>{when}</Text></Box>
      </Box>,
    );
  });
  if (more) {
    if (!picked) at = lines.length;
    lines.push(<Text key={MORE} color={picked ? MUTED : ACCENT}>{picked ? "  " : "❯ "}… {more} more</Text>);
  }
  if (!lines.length) lines.push(<Text key="none" color={MUTED}>{all.length ? "None like that." : "No conversations yet. Type what you want, and it starts here."}</Text>);

  const whole = s.peek && picked ? picked.full.split("\n").flatMap((l) => l.match(new RegExp(`.{1,${Math.max(10, width - 8)}}`, "gu")) ?? [""]) : [];
  const typed = inputView(s.editor, width, SESSION_INPUT_ROWS).rows.length + 2;
  const below = s.keys ? KEYS.length + 1 : whole.length ? Math.min(whole.length, Math.max(3, Math.floor(height / 3))) + 3 : 0;
  const room = Math.max(1, height - 3 - typed - 1 - below);
  // The heading over the first row stays in sight with it.
  const start = Math.min(Math.max(0, at - Math.floor(room / 2)), Math.max(0, lines.length - room));
  const waiting = count("asks");
  const hint = s.naming ? "a new name" : s.peek && picked ? `say something to "${picked.title}"` : "describe something new, and it starts beside the others";
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box paddingX={2} height={1} flexShrink={0} marginBottom={1}>
        <Text wrap="truncate-end">
          <Text bold>Conversations</Text>
          {"  "}
          <Text color={waiting ? WARN : MUTED}>{waiting} need{waiting === 1 ? "s" : ""} you</Text>
          <Text color={MUTED}> · {count("working")} working · {count("done", "failed")} finished</Text>
        </Text>
      </Box>
      <Box flexDirection="column" paddingX={2} height={room} flexShrink={0} overflow="hidden">
        {lines.slice(start, start + room)}
      </Box>
      <Box flexGrow={1} />
      {s.keys ? (
        <Box flexDirection="column" paddingX={2} height={below} flexShrink={0}>
          {KEYS.map(([k, what]) => <Text key={k} wrap="truncate-end"><Text bold>{k.padEnd(18)}</Text><Text color={MUTED}>{what}</Text></Text>)}
        </Box>
      ) : whole.length > 0 && (
        <Box flexDirection="column" borderStyle="round" borderColor={MUTED} marginX={2} paddingX={1} height={below} flexShrink={0} overflow="hidden">
          <Text bold wrap="truncate-end">{picked!.title}</Text>
          {whole.slice(0, below - 3).map((l, i, shown) => <Text key={i} wrap="truncate-end">{i === shown.length - 1 && whole.length > shown.length ? "… → opens it" : l || " "}</Text>)}
        </Box>
      )}
      <Box flexShrink={0} height={typed}>{input(s.editor, hint)}</Box>
      <Box paddingX={2} height={1} flexShrink={0}>
        {quitting ? <Text color={WARN} wrap="truncate-end">{quitting}</Text>
          : s.problem ? <Text color={STATUS_COLOR.failed} wrap="truncate-end">{s.problem}</Text>
          : s.armed ? <Text color={WARN} wrap="truncate-end">ctrl+x again takes it off this list; /resume still has it</Text>
          : <Text color={MUTED} wrap="truncate-end">{s.naming ? "enter saves the name · esc keeps the old one" : s.peek ? "enter sends · ↑↓ others · → opens · space or esc closes" : s.editor.text ? (FILTER.test(s.editor.text) ? "enter opens · ↑↓ pick · esc clears" : "enter starts it · esc clears") : "enter opens · space looks · type to start a new one · ctrl+x stops · esc back · ? keys"}</Text>}
      </Box>
    </Box>
  );
}
