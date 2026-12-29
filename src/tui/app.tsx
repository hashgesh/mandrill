import { Box, render, renderToString, Text, useAnimation, useApp, useInput, usePaste, useStdin, useWindowSize } from "ink";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { TodoItem } from "../chat/events.js";
import type { MandrillPaths } from "../core/paths.js";
import type { OpenPoint } from "../graph/open.js";
import type { GraphState } from "../graph/schema.js";
import { summarize } from "../graph/troop.js";
import { copy } from "./clipboard.js";
import { mouseEvents, mouseWorks, FOCUS_OFF, FOCUS_ON, MOUSE_OFF, MOUSE_ON, paint, selectedParts, textOf, type Cell, type Part } from "./select.js";
import { atWork, stopsOf, workingOn, type Working } from "./agents.js";
import { argHint, type Asked, atToken, ghostFor, menuItems, PICKS_PLUGIN, picksModel, type MenuItem, type ModelGroup, type PluginChoice } from "./commands.js";
import { askingIn, Conversation, helpText, type Aside, type Busy, type ConversationState, type Entry, type Planning } from "./conversation.js";
import { duration, usd, type PlanRow, type Snapshot, wrapRow } from "./data.js";
import { at, edit, EMPTY, inputView, inputWidth, insert, verticalMove, type EditorState } from "./editor.js";
import { Gradient, Header, headerRows, tilde, Welcome } from "./banner.js";
import { doSnapshot, FAST_DO_ID, graphLines, SPINNER, type DoStep, type Segment } from "./graph.js";
import { Held, type Others } from "./held.js";
import { openThemes, Themes, themesKey, themesPaste, shownTheme, type ThemesState } from "./themes.js";
import { allThemes, currentTheme, removeTheme, saveTheme, themesDir } from "../core/theme-store.js";
import type { SessionInfo } from "./session.js";
import { openSessions, SESSION_INPUT_ROWS, Sessions, sessionsKey, sessionsPaste, type SessionsState } from "./sessions.js";
import { condense, quietLabel, quietWorking, runningTool } from "./condense.js";
import { layRows, panelSize, TABS, type Tab } from "./panel.js";
import { Panel, type PanelState } from "./panelview.js";
import { openSettings, Settings, settingsKey, settingsPaste, type SettingsState, type SettingsWish } from "./settings.js";
import { openProviders, Providers, providersKey, providersPaste, type ProvidersState, type ProvidersWish } from "./providers.js";
import type { Skill } from "../skills/store.js";
import { begin, paste, press, type Answering } from "./question.js";
import { questionRows } from "./questionview.js";
import { answerOf, choices, Permit, permitHeight, type PermitState } from "./permit.js";
import { ACCENT, applyTheme, CODE, gradient, INK, MUTED, RUN_COLOR, SHELL_COLOR, STATUS_COLOR, SURFACE, themeVersion, WARN } from "./theme.js";

const TICK_MS = 1000;
const MAX_SUGGESTIONS = 8;
const CTRL_C_WINDOW_MS = 2000;
const WHEEL_LINES = 3;
const PERMIT_GUARD_MS = 600;
const COPIED_MS = 2500;
/** Rows of a change, and of a command's output, unless every detail is wanted. */
const DIFF_ROWS = 16;
const OUTPUT_ROWS = 5;
const TODO_ROWS = 5;

/** ctrl+r: a search back through the prompt history. */
export interface Search {
  query: string;
  /** How many matches back from the newest. */
  back: number;
}

export interface ViewProps {
  version: string;
  /** The folder the TUI works in, shown in the header. */
  root: string;
  model: string;
  /** Every tool call and command, rather than a line for each agent. */
  verbose: boolean;
  snap: Snapshot | null;
  /** Who is at work now, as the running command tells; null until it has. */
  working: Working[] | null;
  /** The agents shown at work until then. */
  crew: string[];
  /** What is typed now reaches the one at work. */
  steers: boolean;
  effort?: string;
  plans: PlanRow[];
  sessions: SessionInfo[];
  session: string | null;
  /** For the /model list; undefined until read. */
  models?: ModelGroup[];
  following: boolean;
  /** The graph in place of the conversation (ctrl+g switches). */
  graphShown: boolean;
  /** A fast-do change at work: its task and the steps so far. */
  fastDo: { task: string; steps: DoStep[] } | null;
  entries: Entry[];
  editor: EditorState;
  planning: Planning;
  /** What Mandrill is writing, its list of steps, what waits to be taken up, and its question. */
  writing?: string;
  thought?: string;
  todo?: TodoItem[];
  queued?: string[];
  /** Whether what waits can be sent at once. */
  hurries?: boolean;
  recapping?: boolean;
  /** A side question (/btw), in place of the input. */
  aside?: AsideState | null;
  asked?: { asked: Asked; state: Answering } | null;
  status?: ConversationState["status"];
  mode?: "build" | "plan";
  search: Search | null;
  history: string[];
  /** The repository's files, for "@" mentions; empty unless one is being typed. */
  files: string[];
  /** /status, in place of the input; null when closed. */
  panel: PanelState | null;
  /** /providers, in place of the input. */
  providers?: ProvidersState | null;
  /** /settings, likewise. */
  settings?: SettingsState | null;
  /** /theme, likewise. */
  themes?: ThemesState | null;
  /** For the /skill list; empty unless one is being typed. */
  skills?: Skill[];
  plugins?: PluginChoice[];
  /** A command an agent wants to run, in place of the input and any panel. */
  permit?: PermitState | null;
  /** A newer version than this one, when there is one. */
  latest?: string | null;
  /** Transcript lines scrolled up from the bottom. */
  scroll: number;
  /** The highlighted row of the menu under the input. */
  menuIdx: number;
  isRepo: boolean;
  /** How it stands with the other conversations. */
  others?: Others;
  busy: Busy | null;
  /** Shown after one ctrl+c: a second one quits. */
  quitArmed: boolean;
  /** Said for a moment in the status line, e.g. that something was copied. */
  notice?: string | null;
  now: number;
  frame: number;
  width: number;
  height: number;
}

/** History entries matching a ctrl+r query, newest first, each once. */
export function searchHistory(history: string[], query: string): string[] {
  return [...new Set([...history].reverse())].filter((h) => h.toLowerCase().includes(query.toLowerCase()));
}

function Segments({ segs }: { segs: Segment[] }) {
  return (
    <Text wrap="truncate-end">
      {segs.map((s, i) => (
        <Text key={i} color={s.color} backgroundColor={s.bg} bold={s.bold}>
          {s.text}
        </Text>
      ))}
    </Text>
  );
}

/** Open points as at most `room` rows; whole points only, the last row counting those left out. */
export function openLines(open: OpenPoint[], width: number, room: number): string[] {
  if (!open.length || room <= 0) return []; // a graph taller than the panel leaves less than no room
  const points = open.map((o) => wrapRow(`- [${o.from}] ${o.text.split(/\s+/).join(" ").trim()}`, width));
  if (points.flat().length <= room) return points.flat();
  const rows: string[] = [];
  let shown = 0;
  while (rows.length + points[shown]!.length < room) rows.push(...points[shown++]!);
  return [...rows, `${shown ? "…" : ""}${open.length - shown} ${shown ? "more" : "point(s)"}: /status plan`];
}

/** The run at a glance: a bar with a stretch for each state, as wide as its share of the nodes. */
function ProgressBar({ state, total, width }: { state: GraphState | null; total: number; width: number }) {
  const statuses = Object.values(state?.nodes ?? {}).map((n) => n.status);
  let from = 0;
  let count = 0;
  return (
    <Text>
      {(["passed", "running", "failed", "blocked", "cancelled"] as const).map((st) => {
        count += statuses.filter((x) => x === st).length;
        const to = Math.round((count / Math.max(1, total)) * width);
        const part = "━".repeat(Math.max(0, to - from));
        from = to;
        return part ? (
          <Text key={st} color={STATUS_COLOR[st]}>
            {part}
          </Text>
        ) : null;
      })}
      <Text color={MUTED} dimColor>
        {"━".repeat(Math.max(0, width - from))}
      </Text>
    </Text>
  );
}

/** The live graph (of a plan, or of a fast-do change's steps) in place of the conversation; the running node is kept in view. */
function PlanPanel(p: { snap: Snapshot; working: Working[] | null; following: boolean; now: number; frame: number; width: number; height: number }) {
  const { graph, state } = p.snap;
  const steps = graph.id === FAST_DO_ID;
  const inner = p.width - 2;
  const sum = state ? summarize(state) : null;
  const running = state ? Object.values(state.nodes).filter((n) => n.status === "running").length : 0;
  const review = state?.finalReview;
  const facts: [string, string | undefined][] = steps
    ? [[`step ${graph.nodes.length}`, undefined]]
    : sum
      ? [
          [`${sum.passed}/${graph.nodes.length} passed`, sum.done ? STATUS_COLOR.passed : undefined],
          ...(running ? ([[`${running} running`, STATUS_COLOR.running]] as [string, string][]) : []),
          ...(sum.failed ? ([[`${sum.failed} failed`, STATUS_COLOR.failed]] as [string, string][]) : []),
          ...(sum.blocked ? ([[`${sum.blocked} blocked`, STATUS_COLOR.blocked]] as [string, string][]) : []),
          ...(review ? ([[`final review ${review.passed ? "passed" : "failed"}`, review.passed ? STATUS_COLOR.passed : STATUS_COLOR.failed]] as [string, string][]) : []),
        ]
      : [[`${graph.nodes.length} nodes · not run yet`, undefined]];
  const cost = (sum?.costUsd ?? 0) + graph.costUsd;
  const name = steps ? "one change" : `${graph.id}${p.following ? "" : " (pinned)"}`;
  // Who works on the plan as a whole stands in the line under this panel.
  const overall = steps ? undefined : workingOn(p.working);
  const room = Math.max(1, p.height - 3); // goal, progress, gap
  const view = graphLines(graph, state, p.now, p.frame, p.working, inner, room);
  // Below the graph, in the rows it leaves free (less a gap and the title): what the run left to look at.
  const openRows = openLines(overall ? [] : (p.snap.open ?? []), inner, room - view.lines.length - 2);
  const cut = view.lines.length > room;
  const shown = cut ? Math.max(1, room - 1) : room; // a row says what is out of view
  const start = cut ? Math.min(Math.max(0, view.focusRow - Math.floor(room / 3)), view.lines.length - shown) : 0;
  const below = Math.max(0, view.lines.length - start - shown);
  const out = [start && `↑ ${start} rows`, cut && below && `↓ ${below} rows`, view.hidden && `↔ ${view.hidden} nodes`].filter(Boolean).join(" · ");
  return (
    <Box flexDirection="column" width={p.width} height={p.height} paddingX={1} overflow="hidden">
      <Box justifyContent="space-between" height={1} flexShrink={0}>
        <Box flexShrink={1} overflow="hidden">
          <Text bold wrap="truncate-end">
            <Text color={ACCENT}>◆ </Text>
            {graph.goal.split("\n")[0]}
          </Text>
        </Box>
        <Box flexShrink={0} paddingLeft={2}>
          <Text color={MUTED}>{name}</Text>
        </Box>
      </Box>
      <Box height={1} flexShrink={0}>
        <Text wrap="truncate-end">
          {!steps && (
            <>
              <ProgressBar state={state} total={graph.nodes.length} width={Math.min(32, Math.floor(inner / 3))} />
              {"  "}
            </>
          )}
          {facts.map(([text, color], i) => (
            <Text key={i}>
              {i > 0 && <Text color={MUTED}> · </Text>}
              <Text color={color ?? MUTED}>{text}</Text>
            </Text>
          ))}
          {cost > 0 && <Text color={MUTED}> · {usd(cost)}</Text>}
          {out && !cut && <Text color={WARN}> · {out} out of view</Text>}
        </Text>
      </Box>
      <Text> </Text>
      <Box flexDirection="column" flexShrink={0}>
        {view.lines.slice(start, start + shown).map((segs, i) => (
          <Segments key={i} segs={segs.length ? segs : [{ text: " " }]} />
        ))}
        {cut && <Text color={WARN}>{out} out of view</Text>}
      </Box>
      {openRows.length > 0 && (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Text color={WARN}>Not blocking, worth a look:</Text>
          {openRows.map((row, i) => (
            <Text key={i} color={MUTED} wrap="truncate-end">
              {row}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

/** A line of Markdown as screen rows: headings, `code` and **bold**; the rest as it is written. */
function markdownRows(line: string, width: number, fenced: boolean): ReactNode[] {
  const heading = !fenced && /^#{1,6} /.test(line);
  const text = heading ? line.replace(/^#+ /, "") : line;
  let bold = false;
  let code = false;
  return wrapRow(text, width).map((row, i) => {
    if (fenced) return <Text key={i} color={CODE}>{row}</Text>;
    if (heading) return <Text key={i} bold color={ACCENT}>{row}</Text>;
    // Marks can open on one row and close on the next.
    const parts = row.split(/(`|\*\*)/).flatMap((t, j) => {
      if (t === "`") return (code = !code), [];
      if (t === "**" && !code) return (bold = !bold), [];
      return t ? [<Text key={j} bold={bold} color={code ? CODE : undefined}>{t}</Text>] : [];
    });
    return <Text key={i}>{parts}</Text>;
  });
}

/** The lines of each entry as last laid out: what was said does not change, and the screen is drawn many times a second. */
const laid = new WeakMap<Entry, { as: string; lines: ReactNode[] }>();

/** The conversation as screen lines. `from`: the number its first entry goes by, for the lines' keys. */
function transcriptLines(all: Entry[], width: number, verbose: boolean, atWork: string[] = [], from = 0): ReactNode[] {
  const entries = verbose ? all : condense(all, atWork);
  const lines: ReactNode[] = [];
  entries.forEach((e, i) => {
    const place = { i: from + i, width, verbose, first: lines.length === 0, afterUser: entries[i - 1]?.kind === "user" };
    const as = `${Object.values(place).join()} ${themeVersion}`;
    let known = laid.get(e);
    if (known?.as !== as) laid.set(e, (known = { as, lines: entryLines(e, place) }));
    for (const line of known.lines) lines.push(line);
  });
  return lines;
}

/** One entry: what was typed on a filled row, ● a step, its output indented under it. */
function entryLines(e: Entry, { i, width, verbose, first: atTop, afterUser }: { i: number; width: number; verbose: boolean; first: boolean; afterUser: boolean }): ReactNode[] {
  const lines: ReactNode[] = [];
  const gap = (key: string) => (!atTop || lines.length > 0) && lines.push(<Text key={`${key}-gap`}> </Text>);
  if (e.kind === "answer") {
    gap(`${i}`);
    let fenced = false;
    e.text.split("\n").forEach((line, j) => {
      if (/^\s*```/.test(line)) return void (fenced = !fenced);
      for (const [k, row] of markdownRows(line, width - 4, fenced).entries()) {
        lines.push(<Text key={`${i}-${j}-${k}`} wrap="truncate-end">{"  "}{line ? row : " "}</Text>);
      }
    });
    return lines;
  }
  if (e.kind === "took" || e.kind === "recap") {
    gap(`${i}`);
    wrapRow(`${e.kind === "took" ? "✻" : "※ recap:"} ${e.text}`, Math.max(20, width - 4)).forEach((row, j) => lines.push(<Text key={`${i}-${j}`} color={MUTED} wrap="truncate-end">{`${j ? "    " : "  "}${row}`}</Text>));
    return lines;
  }
  if (e.kind === "tool") {
    gap(`${i}`);
    lines.push(
      <Text key={`${i}-title`} wrap="truncate-end">
        <Text color={e.tool?.now ? MUTED : e.tool?.bad ? STATUS_COLOR.failed : STATUS_COLOR.passed}>● </Text>
        <Text bold>{e.text}</Text>
      </Text>,
    );
    const detail = (e.tool?.detail ?? "").split("\n").filter((l, j, all) => l || all.length > 1 || j > 0);
    const most = verbose ? Infinity : e.tool?.diff ? DIFF_ROWS : OUTPUT_ROWS;
    // A change is read from its start, output from its end.
    const shown = detail.length <= most ? detail : e.tool?.diff ? detail.slice(0, most) : detail.slice(-most);
    const rest = detail.length - shown.length;
    const more = <Text key={`${i}-more`} color={MUTED} wrap="truncate-end">{`     … ${rest} more line(s), ctrl+o shows them`}</Text>;
    if (rest && !e.tool?.diff) lines.push(more);
    shown.forEach((l, j) => {
      const mark = e.tool?.diff ? l[0] : "";
      lines.push(
        <Text key={`${i}-${j}`} color={mark === "+" ? STATUS_COLOR.passed : mark === "-" ? STATUS_COLOR.failed : MUTED} wrap="truncate-end">
          {j === 0 && !(rest && !e.tool?.diff) ? "  ⎿  " : "     "}
          {l.replaceAll("\t", "  ") || " "}
        </Text>,
      );
    });
    if (rest && e.tool?.diff) lines.push(more);
    return lines;
  }
  // Long rows wrap beside their mark; an agent's tool call stays one row, so results stand out.
  const rows = e.text.split("\n").flatMap((row) => (/ › /.test(row) ? [row] : wrapRow(row, Math.max(20, width - 5))));
  if (e.kind === "user" || e.kind === "ask" || e.kind === "step" || afterUser || (!verbose && e.own && e.kind === "out")) gap(`${i}`);
  rows.forEach((row, j) => {
    const key = `${i}-${j}`;
    const first = j === 0;
    if (e.kind === "user") {
      const text = `${first ? (e.shell ? "! " : "❯ ") : "  "}${row}`;
      lines.push(
        <Text key={key} backgroundColor={SURFACE} color={INK} wrap="truncate-end">
          <Text color={e.shell ? SHELL_COLOR : ACCENT} bold>{` ${text.slice(0, 2)}`}</Text>
          {text.slice(2).padEnd(width - 3)}
        </Text>,
      );
    } else if (e.kind === "ask") {
      lines.push(
        <Text key={key} wrap="truncate-end">
          <Text color={gradient(0.6, stopsOf("Silverback"))}>▌ </Text>
          <Text bold={first}>{row}</Text>
        </Text>,
      );
    } else if (e.kind === "step") {
      lines.push(
        <Text key={key} wrap="truncate-end">
          <Text color={ACCENT}>{first ? "● " : "  "}</Text>
          <Text bold>{row}</Text>
        </Text>,
      );
      if (verbose && e.command && j === rows.length - 1) {
        lines.push(
          <Text key={`${key}-command`} color={MUTED} wrap="truncate-end">
            {"    $ "}
            {e.command}
          </Text>,
        );
      }
    } else if (e.kind === "ok" || e.kind === "bad") {
      lines.push(
        <Text key={key} color={e.kind === "ok" ? STATUS_COLOR.passed : STATUS_COLOR.failed} wrap="truncate-end">
          {first ? (e.kind === "ok" ? "  ✔ " : "  ✘ ") : "    "}
          {row}
        </Text>,
      );
    } else {
      const call = /^\s*(\S+) › (.*)$/.exec(row);
      lines.push(
        call && e.own && !verbose ? (
          <Text key={key} color={MUTED} wrap="truncate-end">{`● ${call[2]} (ctrl+o to expand)`}</Text>
        ) : /^ {2}⎿ /.test(row) ? (
          <Text key={key} color={MUTED} wrap="truncate-end">{`${e.own ? "" : "    "}${row}`}</Text>
        ) : call ? (
          <Text key={key} color={MUTED} wrap="truncate-end">
            {"    "}
            <Text color={gradient(0.5, stopsOf(call[1]!))}>{call[1]}</Text> {call[2]}
          </Text>
        ) : (
          <Text key={key} color={e.kind === "info" ? MUTED : undefined} wrap="truncate-end">
            {e.kind === "info" ? "  " : "    "}
            {row}
          </Text>
        ),
      );
    }
  });
  return lines;
}

function placeholder(planning: Planning): string {
  switch (planning?.stage) {
    case "reviewing":
      return "say what to change in the plan, ask about it, or say run it";
    case "following":
      return "say what to change next, or start something else";
    default:
      return "ask a question, or say what to change or build";
  }
}

/** The prompt, Claude Code style: a rounded box that grows with its text, a block cursor, rows after the first indented. */
function InputBox({ editor, ghost, color, hintText, search, history, width, most = Infinity }: { editor: EditorState; ghost: string; color: string; hintText: string; search: Search | null; history: string[]; width: number; /** Rows it may take. */ most?: number }) {
  if (search) {
    const found = searchHistory(history, search.query)[search.back];
    return (
      <Box borderStyle="round" borderColor={WARN} paddingX={1} width={width}>
        <Text wrap="truncate-end">
          <Text color={WARN}>(reverse-i-search) </Text>
          <Text bold>{search.query}</Text>
          <Text inverse> </Text>
          <Text color={MUTED}>{found === undefined ? "  no match" : `  ${found.split("\n")[0]}`}</Text>
        </Text>
      </Box>
    );
  }
  const { text } = editor;
  const shell = text.startsWith("!");
  const hint = argHint(text);
  const { rows, from, here: at, col, last } = inputView(editor, width, most);
  return (
    <Box borderStyle="round" borderColor={shell ? SHELL_COLOR : color} paddingX={1} width={width} flexDirection="column">
      {rows.map(({ text: row }, i) => {
        const here = i === at;
        return (
          <Text key={i} wrap="truncate-end">
            <Text color={shell ? SHELL_COLOR : color} bold>
              {from + i === 0 ? (shell ? "! " : "❯ ") : "  "}
            </Text>
            {here ? (
              <Text>
                {row.slice(0, col)}
                {/* An earlier prompt's rest, greyed after the cursor: → or tab takes it. */}
                {ghost ? (
                  <Text>
                    <Text inverse color={MUTED}>
                      {ghost[0]}
                    </Text>
                    <Text color={MUTED}>{ghost.slice(1)}</Text>
                  </Text>
                ) : (
                  <Text inverse>{row[col] ?? " "}</Text>
                )}
                {row.slice(col + 1)}
                {last && i === rows.length - 1 && hint && <Text color={MUTED}>{hint}</Text>}
                {!text && <Text color={MUTED}>{hintText}</Text>}
              </Text>
            ) : (
              row || " "
            )}
          </Text>
        );
      })}
    </Box>
  );
}

/** The menu under the input, Claude Code style: ↑↓ move, enter runs, tab completes. */
function Suggestions({ items, selected }: { items: MenuItem[]; selected: number }) {
  const start = Math.min(Math.max(0, selected - MAX_SUGGESTIONS + 1), Math.max(0, items.length - MAX_SUGGESTIONS));
  const width = Math.max(20, ...items.map((it) => it.label.length + 2));
  return (
    <Box flexDirection="column" paddingLeft={1}>
      {items.slice(start, start + MAX_SUGGESTIONS).map((it, i) => {
        const on = start + i === selected;
        return (
          <Text key={it.key} wrap="truncate-end">
            <Text color={on ? ACCENT : undefined} bold={on}>
              {on ? "❯ " : "  "}
              {it.label.padEnd(width)}
            </Text>
            <Text color={on ? undefined : MUTED}>{it.detail}</Text>
          </Text>
        );
      })}
      {items.length > MAX_SUGGESTIONS && <Text color={MUTED}>{`    ${selected + 1} of ${items.length} · ↑↓ for more, type to narrow`}</Text>}
    </Box>
  );
}

const modelIds = (groups: ModelGroup[] | undefined): string[] => (groups ?? []).flatMap((g) => g.models.map((m) => m.value));

const STAGE_HINT = {
  reviewing: "the plan is ready: say what to change, /run executes it · esc leaves it",
  following: "type changes to go on with this change · esc when done",
};

/** The line under the input: where things stand and the keys that matter now. */
/** What the list of conversations has to say, on the right of the hints. */
function othersHint(o: Others): { text: string; color: string } {
  if (o.waiting) return { text: `← ${o.waiting} need${o.waiting === 1 ? "s" : ""} you`, color: WARN };
  if (o.done) return { text: `← ${o.done} done`, color: STATUS_COLOR.passed };
  return { text: o.working ? `← ${o.working} working` : "← conversations", color: MUTED };
}

function Hints(p: { others?: Others; planning: Planning; mode: "build" | "plan"; shell: boolean; quitArmed: boolean; notice?: string | null; graph: "shown" | "hidden" | null; verbose: boolean; width: number }) {
  return (
    <Box justifyContent="space-between" width={p.width} paddingX={2} height={1}>
      <Box flexShrink={1} overflow="hidden">
        <Text color={MUTED} wrap="truncate-end">
          {p.quitArmed ? (
            <Text color={WARN}>Press ctrl+c again to exit{p.others && p.others.working + p.others.waiting > 0 ? "; the other conversations at work will stop" : ""}</Text>
          ) : p.notice ? (
            <Text color={STATUS_COLOR.passed}>{p.notice}</Text>
          ) : p.shell ? (
            <Text>
              <Text color={SHELL_COLOR}>shell command</Text>, runs in the repository
            </Text>
          ) : p.planning?.stage === "reviewing" || p.planning?.stage === "following" ? (
            <Text color={ACCENT}>{STAGE_HINT[p.planning.stage]}</Text>
          ) : (
            (p.mode === "plan" ? "⏸ plan mode, changes nothing (shift+tab) · " : "") + `/ commands · @ files · ! shell · ctrl+o ${p.verbose ? "less" : "more"} detail`
          )}
        </Text>
      </Box>
      {p.graph && (
        <Box flexShrink={0} paddingLeft={2}>
          <Text color={MUTED}>ctrl+g {p.graph === "shown" ? "conversation" : "graph"}</Text>
        </Box>
      )}
      {p.others && (
        <Box flexShrink={0} paddingLeft={2}>
          <Text color={othersHint(p.others).color}>{othersHint(p.others).text}</Text>
        </Box>
      )}
    </Box>
  );
}

/** Mandrill's steps, at most a few: from the last one done on. Beside a plan, which has steps of its own, only the one it is at. */
function todoRows(todo: TodoItem[], beside: boolean): ReactNode[] {
  const now = todo.findIndex((t) => t.status !== "done");
  if (beside) {
    const at = todo.find((t) => t.status === "now") ?? todo[now];
    return at ? [<Text key="now" color={MUTED} wrap="truncate-end">{`  ☐ ${at.text}  (step ${todo.indexOf(at) + 1} of ${todo.length})`}</Text>] : [];
  }
  const from = Math.max(0, Math.min((now < 0 ? todo.length : now) - 1, todo.length - TODO_ROWS));
  const rest = todo.length - from - TODO_ROWS;
  return todo.slice(from, from + TODO_ROWS).map((t, i) => (
    <Text key={i} color={t.status === "now" ? ACCENT : MUTED} bold={t.status === "now"} wrap="truncate-end">
      {"  "}
      {t.status === "done" ? "☒" : "☐"} {t.text}
      {rest > 0 && i === TODO_ROWS - 1 ? `  (+${rest} more)` : ""}
    </Text>
  ));
}

/** Above the input: who is at work, on what and for how long. The row stays when idle, so the input does not jump. */
function Activity({ busy, at, now, frame, width }: { busy: Busy | null; at: ReturnType<typeof atWork>; now: number; frame: number; width: number }) {
  const { names, doing } = at;
  return (
    <Box width={width} paddingX={2} height={1} overflow="hidden">
      {busy && (
        <Text wrap="truncate-end">
          {(names.length ? names : [{ name: "", count: 1 }]).map(({ name: a, count }, i) => (
            <Text key={a} bold>
              {i > 0 ? "  " : ""}
              <Text color={a ? gradient(0.5, stopsOf(a)) : ACCENT}>{SPINNER[frame % SPINNER.length]} </Text>
              <Gradient text={count > 1 ? `${a} ×${count}` : a} stops={stopsOf(a)} />
            </Text>
          ))}
          <Text color={MUTED}>
            {names.length ? "  " : ""}
            {(doing ?? (busy.label === "run" ? "executing the plan" : busy.label)).split("\n")[0]} · {duration(now - busy.since)} · esc to interrupt
          </Text>
        </Text>
      )}
    </Box>
  );
}

/** Under what waits. Terminals that tell ctrl+enter from enter say it as a new line; which do is known only of Windows. */
const NOW_KEY = process.platform === "win32" || process.env.WT_SESSION ? "ctrl+enter" : "ctrl+x ctrl+s";
const queuedHint = (hurries: boolean | undefined) => (hurries ? `Queued · ${NOW_KEY} to send now · ↑ to edit` : "Queued until this is done · ↑ to edit");

export interface AsideState extends Aside {
  /** Which of how many. */
  at: number;
  of: number;
  /** Rows scrolled down from its start. */
  scroll: number;
}
/** What the answer to a side question takes, and what it is given. */
function asideRows(a: AsideState, width: number, most: number): { lines: ReactNode[]; room: number; start: number } {
  const lines: ReactNode[] = a.answer ? transcriptLines([{ kind: "answer", text: a.answer }], width, true) : [<Text key="wait" color={MUTED}>  …</Text>];
  const room = Math.max(1, Math.min(lines.length, most - 5));
  return { lines, room, start: Math.min(a.scroll, Math.max(0, lines.length - room)) };
}
function AsideView({ aside: a, width, height }: { aside: AsideState; width: number; height: number }) {
  const { lines, room, start } = asideRows(a, width, height);
  const below = lines.length - start - room;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Text wrap="truncate-end">
        <Text color={ACCENT} bold>{"  /btw "}</Text>
        {a.question.split("\n")[0]}
      </Text>
      <Text> </Text>
      {lines.slice(start, start + room)}
      <Text> </Text>
      <Text color={MUTED} wrap="truncate-end">
        {`  ${a.state === "asking" ? "answering beside the work · " : a.state === "failed" ? "it failed · " : ""}esc closes`}
        {start + below > 0 && ` · ↑↓ scroll${below ? ` (${below} below)` : ""}`}
        {a.of > 1 && ` · [ ] earlier ones (${a.at + 1} of ${a.of})`}
        {a.state === "done" && " · c copies"}
      </Text>
    </Box>
  );
}

/** What is seen of the thinking with verbose off. */
const THOUGHT_ROWS = 4;
const thoughtRows = (text: string, width: number): string[] =>
  text.replaceAll("**", "").trim().split("\n").filter((l) => l.trim()).flatMap((l) => wrapRow(l, Math.max(20, width)));

export function View(p: ViewProps) {
  // Questions wait behind a panel the user has opened, and behind a command to allow.
  const aside = p.aside && !p.permit && !p.panel && !p.providers && !p.settings && !p.themes ? p.aside : null;
  const asked = p.asked && !aside && !p.permit && !p.panel && !p.providers && !p.settings && !p.themes ? p.asked : null;
  const menu = p.search || p.panel || p.providers || p.settings || p.themes || p.permit || aside || asked
    ? []
    : menuItems(p.editor.text, { plans: p.plans, sessions: p.sessions, shownPlan: p.snap?.graph.id ?? null, session: p.session, model: p.model, effort: p.effort, models: p.models, files: p.files, skills: p.skills, plugins: p.plugins });
  const ghost = menu.length || p.search || p.editor.cursor !== p.editor.text.length ? "" : ghostFor(p.editor.text, p.history);
  const sugg = Math.min(MAX_SUGGESTIONS, menu.length) + (menu.length > MAX_SUGGESTIONS ? 1 : 0); // and how many there are
  const top = headerRows(p.isRepo);
  const body = p.height - top;
  const most = Math.max(3, Math.floor(body / 2) - 3);
  const inputRows = (p.search ? 1 : inputView(p.editor, p.width, most).rows.length) + 2;
  const size = panelSize(body - 1);
  const permitRows = p.permit ? permitHeight(p.permit, p.width, body - 1) : 0;
  const asideHeight = aside ? asideRows(aside, p.width, size.height).room + 5 : 0;
  const questions = asked ? questionRows(asked.asked, asked.state, p.width, Math.max(5, body - 2)) : [];
  const status = p.status?.lines ?? [];
  // While a fast-do change is at work the graph is its steps; otherwise the plan shown.
  const graphSnap = p.fastDo?.steps.length && p.busy ? doSnapshot(p.fastDo.task, p.fastDo.steps) : p.snap;
  const graphOn = p.graphShown && graphSnap !== null && !(p.fastDo && p.busy && !p.fastDo.steps.length);
  const steps = p.permit || asked ? [] : todoRows(p.todo ?? [], graphOn);
  const fixed = 1 + steps.length + (p.permit ? permitRows : p.panel || p.providers || p.settings || p.themes ? size.height : aside ? asideHeight : asked ? questions.length : inputRows + status.length + 1 + sugg); // activity, then the panel, or input box, status line and menu
  const room = Math.max(0, body - fixed);
  // Who is at work stands apart from what comes out above it, as in Claude Code; not where every row counts.
  const gap = (p.busy || steps.length) && room >= 6 ? 1 : 0;
  const rows = room - gap;
  // What is being written reads as what was said; what waits stands under it, greyed.
  const running = p.busy && p.steers && !p.writing?.trim() ? runningTool(p.busy.label, !!p.permit) : null;
  const live = p.writing?.trim() ? { kind: "answer" as const, text: p.writing } : running;
  // What goes on is laid out by itself, so that the rest need not be again.
  const names = p.busy && !live ? atWork(p.working, p.crew).names.map((n) => n.name).join("\n") : "";
  const said = useMemo(() => transcriptLines(p.entries, p.width, p.verbose, names.split("\n")), [p.entries, p.width, p.verbose, names, themeVersion]);
  const all = [...said];
  if (live) all.push(...(said.length ? [<Text key="live-gap"> </Text>] : []), ...transcriptLines([live], p.width, p.verbose, [], p.entries.length));
  // Its thinking, the latest of it: gone once it says or does something.
  if (!live && p.busy && p.thought?.trim()) all.push(...(said.length ? [<Text key="thought-gap"> </Text>] : []), ...thoughtRows(p.thought, p.width - 4).slice(p.verbose ? 0 : -THOUGHT_ROWS).map((l, i) => <Text key={`thought-${i}`} color={MUTED} italic wrap="truncate-end">{`${i ? "  " : "✻ "}${l}`}</Text>));
  (p.queued ?? []).forEach((q, i) => all.push(<Text key={`queued-${i}`} color={MUTED} wrap="truncate-end">{` ❯ ${q.split("\n")[0]}`}</Text>));
  if (p.recapping) all.push(<Text key="recap-gap"> </Text>, <Text key="recap" color={MUTED}>{"  ※ recap…"}</Text>);
  if (p.queued?.length && p.busy) all.push(<Text key="queued-hint" color={MUTED} wrap="truncate-end">{`   ${queuedHint(p.hurries)}`}</Text>);
  const scroll = Math.min(p.scroll, Math.max(0, all.length - rows));
  // When scrolled up, the last row says how much is below.
  const shown = scroll > 0 ? all.slice(all.length - scroll - rows + 1, all.length - scroll) : rows ? all.slice(-rows) : [];
  const executing = p.busy?.label === "run";
  const last = p.snap && `Last plan: ${p.snap.graph.id} (${p.snap.state ? `${summarize(p.snap.state).passed}/${p.snap.graph.nodes.length} passed` : "not run yet"}). ctrl+g shows its graph.`;
  return (
    <Box flexDirection="column" width={p.width} height={p.height}>
      <Header version={p.version} latest={p.latest} root={p.root} model={p.model} isRepo={p.isRepo} width={p.width} />
      <Box flexDirection="column" width={p.width} height={body}>
        {rows === 0 ? null : graphOn ? (
          <PlanPanel
            snap={graphSnap!}
            working={executing ? p.working : null}
            following={p.following}
            now={p.now}
            frame={p.frame}
            width={p.width}
            height={rows}
          />
        ) : shown.length ? (
          <Box flexDirection="column" height={rows} overflow="hidden">
            {shown}
            {scroll > 0 && <Text color={WARN}>  ↓ {scroll} more line(s) below · PgDn or the wheel to go down</Text>}
          </Box>
        ) : (
          <Welcome width={p.width} height={rows} plan={last ?? undefined} />
        )}
        {gap > 0 && <Text> </Text>}
        {steps}
        <Activity busy={p.busy && !graphOn && !p.verbose ? { ...p.busy, label: quietLabel(p.busy.label) } : p.busy} at={atWork(graphOn || p.verbose ? p.working : quietWorking(p.working), p.crew)} now={p.now} frame={p.frame} width={p.width} />
        {p.permit ? (
          <Permit permit={p.permit} width={p.width} height={permitRows} />
        ) : p.themes ? (
          <Themes state={p.themes} width={p.width} height={size.height} dir={tilde(themesDir())} />
        ) : p.settings ? (
          <Settings state={p.settings} width={p.width} height={size.height} models={modelIds(p.models)} />
        ) : p.providers ? (
          <Providers state={p.providers} width={p.width} height={size.height} />
        ) : p.panel ? (
          <Panel panel={p.panel} width={p.width} height={size.height} room={size.room} />
        ) : aside ? (
          <AsideView aside={aside} width={p.width} height={asideHeight} />
        ) : asked ? (
          <Box flexDirection="column" width={p.width} height={questions.length} overflow="hidden">
            {questions}
          </Box>
        ) : (
          <>
            <InputBox editor={p.editor} ghost={ghost} color={executing ? RUN_COLOR : ACCENT} hintText={p.busy ? (p.steers ? "type to steer it; esc stops it" : "type what comes next, it waits; esc stops this") : placeholder(p.planning)} search={p.search} history={p.history} width={p.width} most={most} />
            {sugg > 0 && <Suggestions items={menu} selected={p.menuIdx} />}
            {status.length > 0 && (
              <Box flexDirection="column" paddingX={2 + p.status!.padding} width={p.width} height={status.length} overflow="hidden">
                {status.map((l, i) => <Text key={i} color={p.status!.own ? MUTED : undefined} wrap="truncate-end">{l || " "}</Text>)}
              </Box>
            )}
            <Hints others={p.others} planning={p.planning} mode={p.mode ?? "build"} shell={p.editor.text.startsWith("!")} quitArmed={p.quitArmed} notice={p.notice} graph={graphSnap ? (graphOn ? "shown" : "hidden") : null} verbose={p.verbose} width={p.width} />
          </>
        )}
      </Box>
    </Box>
  );
}

export interface LiveProps {
  paths: MandrillPaths;
  packageName: string;
  version: string;
  model: string;
  initialPlan?: string;
  /** Continue the most recent session (mandrill -c). */
  continueLast?: boolean;
}

const HELP = helpText([
  "/status opens a panel over the input: ←→ its tabs, esc closes it.",
  "/settings holds every setting, such as a certificate, a proxy or a model for work offline.",
  "/theme shows the colours to choose from, and makes your own; /theme add <file> takes in another's.",
  "/providers adds model providers and their keys; /skills add <owner/repo> adds skills; /permissions says which commands run unasked.",
  "/run, /open, /resume, /model, /effort and /skill list what to pick from; type to narrow the list.",
  "What you type while Mandrill works waits under the conversation: ctrl+enter or ctrl+x ctrl+s sends it at once, ↑ takes it back. /btw asks something beside the work.",
  "Editing: ←→ move · alt+b/f by word · ctrl+a/e line start/end · ctrl+w/u/k delete · \\ then enter or alt+enter for a new line",
  "Keys: ↑↓ history · ctrl+g graph or conversation · ctrl+o more or less detail · ctrl+r search history · PgUp/PgDn or the wheel scroll · select with the mouse to copy · shift+tab or tab plan mode · esc interrupt · ctrl+c clear, twice to quit",
  "← on an empty prompt lists your conversations: open one, or start another beside it. Those at work go on, until you quit.",
  "Start with mandrill -c to continue the last conversation.",
]);

/** What a conversation can ask of the screen while it is the one on it. */
interface OnScreen {
  talk: Conversation | null;
  panel: (tab: Tab) => void;
  providers: () => void;
  settings: () => void;
  themes: () => void;
  draft: (text: string) => void;
}

/** The window was looked at or left, which Ink hands on like a key. */
const isFocus = (ch: string) => /^(?:\x1b?\[[IO])+$/.test(ch);

/** The conversation on screen, or the list of them all. */
function Live({ paths, packageName, version, model, initialPlan, continueLast }: LiveProps) {
  const { exit } = useApp();
  const none = () => {};
  const onScreen = useRef<OnScreen>({ talk: null, panel: none, providers: none, settings: none, themes: none, draft: none });
  const [, redraw] = useState(0);
  const [held] = useState(() => {
    let first = true;
    const all: Held = new Held((session) => {
      const here = () => onScreen.current.talk === talk;
      const talk: Conversation = new Conversation({
        paths,
        packageName,
        version,
        model,
        // The CLI itself, as this process was started (node + its flags + cli.js).
        cli: { command: process.execPath, args: [...process.execArgv, process.argv[1]!] },
        ...(first ? { initialPlan, continueLast } : {}),
        session,
        help: HELP,
        onOpen: (id) => all.open(id),
        onPanel: (tab) => here() && onScreen.current.panel(tab),
        onProviders: () => here() && onScreen.current.providers(),
        onSettings: () => here() && onScreen.current.settings(),
        onThemes: () => here() && onScreen.current.themes(),
        onTheme: () => {
          applyTheme(currentTheme(paths.config));
          redraw(themeVersion);
        },
        onQuit: () => {
          const wait = all.mayQuit();
          if (wait) talk.note(wait);
          else exit();
        },
        onDraft: (text) => (here() ? onScreen.current.draft(text) : all.keepDraft(talk, text)),
      });
      first = false;
      return talk;
    });
    return all;
  });
  const talk = useSyncExternalStore(held.subscribe, () => (held.listed ? null : held.talk));
  useEffect(() => {
    held.start();
    return () => held.stop();
  }, [held]);
  return talk ? <Talk key={talk.key} talk={talk} held={held} onScreen={onScreen.current} paths={paths} version={version} /> : <List held={held} paths={paths} version={version} />;
}

/** ← on an empty prompt: every conversation here. */
function List({ held, paths, version }: { held: Held; paths: MandrillPaths; version: string }) {
  const { exit } = useApp();
  const { columns, rows: height } = useWindowSize();
  const change = useSyncExternalStore(held.subscribe, () => held.version);
  const [s, setS] = useState<SessionsState>(() => openSessions(held.talk.state.session));
  const [now, setNow] = useState(Date.now());
  const [quitArmed, setQuitArmed] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  // Read again when one of them changed, or each second: another window may have.
  const rows = useMemo(() => held.rows(), [held, change, now]);
  const { frame } = useAnimation({ interval: 100, isActive: rows.some((r) => r.state === "working") });
  usePaste((text) => setS((s) => sessionsPaste(s, text)));
  useInput((ch, key) => {
    if (isFocus(ch)) return;
    if (key.ctrl && ch === "c" && !s.editor.text && !s.peek && !s.keys && !s.naming) {
      if (quitArmed) return exit();
      setQuitArmed(true);
      return void setTimeout(() => setQuitArmed(false), CTRL_C_WINDOW_MS).unref();
    }
    const { state, wish } = sessionsKey(s, rows, ch, key);
    setS(state);
    switch (wish?.kind) {
      case "open":
        return held.open(wish.id);
      case "back":
        return held.back();
      case "end":
        return held.end(wish.id);
      case "pin":
        return held.mark(wish.id, { pinned: rows.find((r) => r.id === wish.id)?.pinned ? undefined : true });
      case "name":
        return held.mark(wish.id, { name: wish.text || undefined });
      case "begin": {
        if (/^\/(?:quit|exit)$/.test(wish.text.trim())) return exit();
        const done = held.begin(wish.text);
        return setS("problem" in done ? { ...state, problem: done.problem } : { ...state, editor: EMPTY, picked: done.id });
      }
      case "say": {
        const problem = held.say(wish.id, wish.text);
        return setS(problem ? { ...state, problem } : { ...state, editor: EMPTY });
      }
    }
  });
  const { model, isRepo, latest } = held.talk.state;
  const busy = rows.filter((r) => r.state === "working" || r.state === "asks").length;
  const top = headerRows(isRepo);
  return (
    <Box flexDirection="column" width={columns} height={height}>
      <Header version={version} latest={latest} root={paths.root} model={model} isRepo={isRepo} width={columns} />
      <Sessions
        state={s}
        rows={rows}
        input={(editor, hint) => <InputBox editor={editor} ghost="" color={ACCENT} hintText={hint} search={null} history={[]} width={columns} most={SESSION_INPUT_ROWS} />}
        quitting={quitArmed ? `Press ctrl+c again to exit${busy ? `; ${busy} at work will stop` : ""}` : null}
        now={now}
        frame={frame}
        width={columns}
        height={height - top}
      />
    </Box>
  );
}

function Talk({ talk, held, onScreen, paths, version }: { talk: Conversation; held: Held; onScreen: OnScreen; paths: MandrillPaths; version: string }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const onPanel = useRef((_: Tab) => {});
  const onProviders = useRef(() => {});
  const onSettings = useRef(() => {});
  const others = useSyncExternalStore(held.subscribe, () => held.others);
  const s = useSyncExternalStore(talk.subscribe, () => talk.state);
  const { model, verbose, models, busy, snap, planning } = s;
  const typedPlugins = () => (PICKS_PLUGIN.test(editor.text) ? talk.plugins() : []);
  const typedSkills = () => (editor.text.startsWith("/skill ") ? talk.skills() : []);
  const mentionFiles = () => (atToken(editor.text) === null ? [] : talk.mentionFiles());
  // Animate, and so redraw, only while something runs.
  const moving = busy !== null || Object.values(snap?.state?.nodes ?? {}).some((n) => n.status === "running");
  useEffect(() => talk.resize(columns - 4, rows), [talk, columns, rows]);
  const { frame } = useAnimation({ interval: 100, isActive: moving });
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [editor, setEditor] = useState<EditorState>(() => at(held.draftOf(talk)));
  const [search, setSearch] = useState<Search | null>(null);
  const [scroll, setScroll] = useState(0);
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [providers, setProviders] = useState<ProvidersState | null>(null);
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const [themes, setThemes] = useState<ThemesState | null>(null);
  const themeInUse = () => currentTheme(paths.config);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  // The row picked and the words typed on it belong to one question.
  const [choice, setChoice] = useState({ since: 0, picked: 0, note: "" });
  const permit: PermitState | null = s.permit && { ...s.permit, ...(choice.since === s.permit.since ? choice : { picked: 0, note: "" }) };
  const setPermit = (p: PermitState) => setChoice({ since: p.since, picked: p.picked, note: p.note });
  // The same for questions: what was picked and typed belongs to one asking.
  const asking = askingIn(s);
  const askedAt = useRef({ id: "", since: 0 });
  if (askedAt.current.id !== (asking?.id ?? "")) askedAt.current = { id: asking?.id ?? "", since: Date.now() };
  const { since } = askedAt.current;
  const [answering, setAnswering] = useState<{ since: number; state: Answering } | null>(null);
  const asked = asking ? { asked: asking, state: answering?.since === since ? answering.state : begin(asking) } : null;
  const [asideScroll, setAsideScroll] = useState(0);
  const besides = s.aside === null ? null : s.asides[s.aside];
  const aside: AsideState | null = besides ? { ...besides, at: s.aside!, of: s.asides.length, scroll: asideScroll } : null;
  const asideRef = useRef(aside);
  asideRef.current = aside;
  useEffect(() => setAsideScroll(0), [s.aside, besides?.question]);
  /** ctrl+x was typed: the next key belongs to it. */
  const chord = useRef(false);
  const [menuIdx, setMenuIdx] = useState(0);
  const [quitArmed, setQuitArmed] = useState(false);
  const [now, setNow] = useState(Date.now());
  const history = talk.history;
  const historyAt = useRef(history.length);
  const draft = useRef("");

  useEffect(() => {
    if (mouseWorks()) process.stdout.write(MOUSE_ON + FOCUS_ON);
    const off = () => process.stdout.write(MOUSE_OFF + FOCUS_OFF);
    process.once("exit", off); // also if the process dies, so the terminal is not left reporting the mouse
    Object.assign(onScreen, {
      talk,
      panel: (tab: Tab) => onPanel.current(tab),
      providers: () => onProviders.current(),
      settings: () => onSettings.current(),
      themes: () => setThemes(openThemes(allThemes(), themeInUse().id)),
      draft: (text: string) => setEditor((s) => at(s.text.trim() ? `${text}\n${s.text}` : text)),
    } satisfies OnScreen);
    return () => {
      off();
      process.off("exit", off);
      onScreen.talk = null;
    };
  }, [talk, onScreen]);
  // The clock only shows in running times.
  useEffect(() => {
    if (!moving) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [moving]);
  useEffect(() => setScroll(0), [busy?.since, verbose]);
  // Up is towards the start: of the conversation, or of the panel when it is open.
  const scrollBy = useRef((_: number) => {});
  scrollBy.current = (up) => {
    if (!panelRef.current && asideRef.current && !talk.state.permit) {
      const { lines, room } = asideRows(asideRef.current, columns, panelSize(rows - headerRows(s.isRepo) - 1).height);
      return setAsideScroll((n) => Math.min(Math.max(0, lines.length - room), Math.max(0, n - up)));
    }
    if (!panelRef.current) return setScroll((s) => Math.max(0, s + up));
    setPanel((p) => {
      if (!p) return p;
      const most = Math.max(0, layRows(p.rows, columns - 4).length - panelSize(rows - headerRows(s.isRepo) - 1).room);
      return { ...p, scroll: Math.min(most, Math.max(0, p.scroll - up)) };
    });
  };
  // Selecting: the screen as it was when the button went down, from there to where the mouse is. Letting go copies.
  const viewRef = useRef<ReactNode>(null);
  const selection = useRef<{ lines: string[]; from: Cell; parts: Part[]; held: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const screen = () => renderToString(viewRef.current, { columns }).split("\n");
  const unselect = () => {
    const sel = selection.current;
    selection.current = null;
    if (sel?.parts.length) process.stdout.write(paint(screen(), sel.parts.map((p) => p.row), []));
  };
  const copySelection = (parts: Part[]) => {
    const text = textOf(parts);
    if (!text) return unselect();
    copy(text, (s) => process.stdout.write(s));
    const n = text.split("\n").length;
    setNotice(n > 1 ? `Copied ${n} lines` : "Copied");
  };
  const onMouse = useRef((_: { kind: "press" | "drag" | "release" } & Cell) => {});
  onMouse.current = ({ kind, row, col }) => {
    if (kind === "press") {
      unselect();
      selection.current = { lines: screen(), from: { row, col }, parts: [], held: true };
      return;
    }
    const sel = selection.current;
    if (!sel?.held) return;
    if (kind === "drag") {
      const before = sel.parts;
      sel.parts = selectedParts(sel.lines, sel.from, { row, col });
      process.stdout.write(paint(sel.lines, new Set([...before, ...sel.parts].map((p) => p.row)), sel.parts));
      return;
    }
    sel.held = false;
    if (sel.parts.length) copySelection(sel.parts);
    else selection.current = null; // only a click
  };
  // What Ink draws goes over the selection: it is painted again, or dropped once other text stands there.
  useEffect(() => {
    if (!selection.current) return;
    const later = setImmediate(() => {
      const sel = selection.current;
      if (!sel?.parts.length) return;
      const now = sel.held ? sel.lines : screen();
      if (sel.parts.some((p) => now[p.row] !== sel.lines[p.row])) unselect();
      else process.stdout.write(paint(now, [], sel.parts));
    });
    return () => clearImmediate(later);
  });
  // The wheel and the button: Ink drops mouse sequences before any handler sees them, so read the same chunks it reads.
  // With Ink's 'readable' listener in charge of the flow, a 'data' listener only sees what Ink's read() returns.
  const { stdin } = useStdin();
  useEffect(() => {
    const onData = (chunk: Buffer | string) => {
      const focus = String(chunk).match(/\x1b\[[IO]/g)?.at(-1);
      if (focus) talk.away(focus.endsWith("O"));
      for (const e of mouseEvents(String(chunk))) {
        if (e.kind === "wheel") scrollBy.current(e.up ? WHEEL_LINES : -WHEEL_LINES);
        else onMouse.current(e);
      }
    };
    stdin.on("data", onData);
    return () => void (stdin.off("data", onData), talk.away(false));
  }, [stdin, talk]);
  useEffect(() => setMenuIdx(0), [editor.text]);
  useEffect(() => talk.typing(editor.text), [talk, editor.text]);
  // The session list is read when the /resume picker opens, not every tick.
  const picking = editor.text.startsWith("/resume ");
  useEffect(() => {
    if (picking) setSessions(talk.sessions());
  }, [picking, talk]);
  const pickingModel = picksModel(editor.text);
  useEffect(() => {
    if (pickingModel) void talk.loadModels();
  }, [pickingModel, talk]);

  const openPanel = (tab: Tab) => setPanel({ tab, rows: talk.panel(tab), scroll: 0, picked: 0 });
  onPanel.current = openPanel;
  onSettings.current = () => {
    void talk.loadModels();
    try {
      setSettings(openSettings(talk.settings(), !!paths.plain));
    } catch (err) {
      talk.note((err as Error).message);
    }
  };
  const change = (state: SettingsState, wish: SettingsWish | undefined) => {
    if (!wish) return setSettings(state);
    if (wish.kind === "close") return setSettings(null);
    if (wish.kind === "providers") return setSettings(null), onProviders.current();
    if (wish.kind === "try") {
      setSettings({ ...state, said: { ok: true, text: "trying…" } });
      return void talk.tryConnection().then(({ ok, said }) => setSettings((s) => s && { ...s, said: { ok, text: said } }));
    }
    const { ok, said } = talk.saveSetting(wish.scope, wish.path, wish.value);
    if (!ok) return setSettings({ ...state, said: { ok, text: said } });
    setSettings({ ...state, views: talk.settings(), form: null, said: { ok, text: said || (wish.value === null ? "Taken back" : "Saved") } });
  };
  const dress = ({ state, wish }: ReturnType<typeof themesKey>) => {
    if (!wish) {
      applyTheme(shownTheme(state)); // seen on the whole screen before it is chosen
      return setThemes(state);
    }
    try {
      if (wish.kind === "remove") {
        removeTheme(wish.id);
        if (wish.id === state.now) talk.saveSetting("user", "theme", null);
        const left = { ...openThemes(allThemes(), themeInUse().id) };
        applyTheme(shownTheme(left));
        return setThemes(left);
      }
      if (wish.kind !== "close") {
        const { ok, said } = talk.saveSetting("user", "theme", wish.kind === "save" ? saveTheme(wish.theme).id : wish.id);
        if (!ok) throw new Error(said);
      }
    } catch (err) {
      return setThemes({ ...state, problem: (err as Error).message });
    }
    applyTheme(themeInUse());
    setThemes(null);
  };
  onProviders.current = () => setProviders(openProviders(talk.providers()));
  const tryProvider = (name: string) => {
    const tell = (said: ProvidersState["tried"][string]) => setProviders((s) => s && { ...s, tried: { ...s.tried, [name]: said } });
    tell("trying");
    void talk.testProvider(name).then(tell);
  };
  const grant = (state: ProvidersState, wish: ProvidersWish | undefined) => {
    if (!wish) return setProviders(state);
    if (wish.kind === "close") return setProviders(null);
    if (wish.kind === "try") return setProviders(state), tryProvider(wish.name);
    if (wish.kind === "models") return setProviders(null), setEditor(at(`/model ${wish.name}/`));
    if (wish.kind === "save") {
      const problem = talk.saveProvider(wish.edit);
      if (problem) return setProviders({ ...state, form: state.form && { ...state.form, problem } });
      const name = wish.edit.name.trim().toLowerCase();
      const views = talk.providers();
      setProviders({ ...state, views, form: null, picked: Math.max(0, views.findIndex((v) => v.name === name)) });
      return tryProvider(name);
    }
    const problem = talk.removeProvider(wish.name);
    const { [wish.name]: _gone, ...tried } = state.tried;
    const views = talk.providers();
    return setProviders({ ...state, views, tried, problem, picked: Math.min(state.picked, views.length) });
  };

  const submit = (text: string) => {
    setEditor(EMPTY);
    setScroll(0);
    draft.current = "";
    talk.submit(text);
    historyAt.current = history.length;
  };

  const recall = (step: -1 | 1) => {
    if (historyAt.current === history.length) draft.current = editor.text; // keep what was being typed
    historyAt.current = Math.min(history.length, Math.max(0, historyAt.current + step));
    setEditor(at(historyAt.current === history.length ? draft.current : history[historyAt.current]!));
  };
  const page = Math.max(1, rows - 10);
  const settlePermit = (p: PermitState) => talk.settlePermit(answerOf(p));

  const onAnswer = (step: ReturnType<typeof press>) => {
    if ("state" in step) return setAnswering({ since, state: step.state });
    if ("answers" in step) return talk.answer(step.answers);
    if (talk.working) talk.interrupt();
    else talk.leave();
  };

  usePaste((text) => {
    if (permit) return setPermit({ ...permit, picked: choices(permit.question).length - 1, note: permit.note + text.replace(/\s+/g, " ") });
    if (themes) return dress({ state: themesPaste(themes, text) });
    if (settings) return setSettings(settingsPaste(settings, text));
    if (providers) return setProviders(providersPaste(providers, text));
    if (aside && !panel) return;
    if (asked && !panel) return onAnswer({ state: paste(asked.asked, asked.state, text) });
    if (search) setSearch((s) => s && { query: s.query + text.replace(/\s+/g, " "), back: 0 });
    else setEditor((s) => insert(s, text.replace(/\r\n?/g, "\n")));
  });

  useInput((ch, key) => {
    if (isFocus(ch)) return;
    const sel = selection.current;
    if (sel?.parts.length && !sel.held) {
      // As in other programs, ctrl+c on a selection copies it; it must not stop the work.
      if (key.ctrl && ch === "c") copySelection(sel.parts);
      unselect();
      if (key.ctrl && ch === "c") return;
    }
    if (themes && !permit) return dress(themesKey(themes, ch, key));
    if (settings && !permit) {
      const { state, wish } = settingsKey(settings, ch, key, modelIds(models));
      return change(state, wish);
    }
    if (providers && !permit) {
      const { state, wish } = providersKey(providers, ch, key);
      return grant(state, wish);
    }
    if (key.pageUp) return scrollBy.current(page);
    if (key.pageDown) return scrollBy.current(-page);
    if (permit) {
      if (key.ctrl && ch === "c") return talk.interrupt();
      // Keys meant for the input when the question appeared must not answer it.
      if (Date.now() - permit.since < PERMIT_GUARD_MS) return;
      const no = choices(permit.question).length - 1;
      if (key.leftArrow && !permit.note) return held.look();
      if (key.escape) return settlePermit({ ...permit, picked: no, note: "" });
      if (key.return) return settlePermit(permit);
      if (key.upArrow || key.downArrow) return setPermit({ ...permit, picked: Math.min(no, Math.max(0, permit.picked + (key.upArrow ? -1 : 1))) });
      if (permit.picked === no && (key.backspace || key.delete)) return setPermit({ ...permit, note: permit.note.slice(0, -1) });
      if (key.ctrl || key.meta || key.tab || !ch) return;
      if (permit.picked !== no && /^[1-9]$/.test(ch)) {
        const picked = Number(ch) - 1;
        if (picked > no) return;
        return picked === no ? setPermit({ ...permit, picked }) : settlePermit({ ...permit, picked });
      }
      return setPermit({ ...permit, picked: no, note: permit.note + ch.replace(/[\r\n]+/g, " ") });
    }
    if (aside && !panel) {
      if (key.ctrl && ch === "o") return talk.setVerbose(!verbose);
      if (key.escape || key.return || ch === " " || (key.ctrl && ch === "c")) return talk.showAside(null);
      if (key.upArrow || key.downArrow) return scrollBy.current(key.upArrow ? 1 : -1);
      if (ch === "[" || ch === "]") return talk.showAside(aside.at + (ch === "[" ? -1 : 1));
      if (ch === "c" && aside.answer) {
        copy(aside.answer, (s) => process.stdout.write(s));
        setNotice("Copied");
      }
      return;
    }
    if (asked && !panel) {
      if (key.ctrl && ch === "o") return talk.setVerbose(!verbose);
      if (key.ctrl && ch === "g") return talk.showGraph(!s.graphShown);
      if (key.ctrl && ch === "c" && !talk.working) return exit();
      // As with a command: keys meant for the input must not answer.
      if (Date.now() - since < PERMIT_GUARD_MS) return;
      if (key.leftArrow && asked.asked.questions.length === 1 && !asked.state.typed.some(Boolean)) return held.look(); // no tabs to go through
      return onAnswer(key.escape || (key.ctrl && ch === "c") ? { cancel: true } : press(asked.asked, asked.state, ch, key));
    }
    if (panel) {
      if (key.escape || (key.ctrl && ch === "c") || ch === "q") return setPanel(null);
      const settings = panel.rows.filter((r) => r.kind === "set");
      if (key.leftArrow || key.rightArrow || key.tab) {
        const step = key.leftArrow || (key.tab && key.shift) ? TABS.length - 1 : 1;
        return openPanel(TABS[(TABS.indexOf(panel.tab) + step) % TABS.length]!);
      }
      if (key.upArrow || key.downArrow) {
        if (!settings.length) return scrollBy.current(key.upArrow ? 1 : -1);
        return setPanel({ ...panel, picked: Math.min(settings.length - 1, Math.max(0, panel.picked + (key.upArrow ? -1 : 1))), scroll: 0 });
      }
      const set = settings[panel.picked];
      if (set && (key.return || ch === " ")) {
        if (set.id === "verbose") {
          talk.setVerbose(!verbose);
          return openPanel("Config");
        }
        setPanel(null);
        if (set.id === "providers") return onProviders.current();
        if (set.id === "settings") return onSettings.current();
        setEditor(at(`/${set.id} `));
      }
      return;
    }

    if (search) {
      const matches = searchHistory(history, search.query);
      if (key.ctrl && ch === "r") setSearch({ ...search, back: Math.min(search.back + 1, Math.max(0, matches.length - 1)) });
      else if (key.return || key.tab || key.rightArrow) {
        if (matches[search.back] !== undefined) setEditor(at(matches[search.back]!));
        setSearch(null);
      } else if (key.escape || (key.ctrl && (ch === "g" || ch === "c"))) setSearch(null);
      else if (key.backspace || key.delete) setSearch({ query: search.query.slice(0, -1), back: 0 });
      else if (ch && !key.ctrl && !key.meta) setSearch({ query: search.query + ch, back: 0 });
      return;
    }
    const inChord = chord.current;
    chord.current = key.ctrl && ch === "x";
    if (chord.current) return;
    if ((inChord && key.ctrl && ch === "s") || ch === "\n") {
      if (editor.text.trim()) submit(editor.text);
      return talk.sendNow();
    }
    if (key.ctrl && ch === "r") return setSearch({ query: "", back: 0 });
    if (key.ctrl && ch === "o") return talk.setVerbose(!verbose);
    if (key.ctrl && ch === "g") return talk.showGraph(!s.graphShown);

    if (key.ctrl && ch === "c") {
      if (editor.text) setEditor(EMPTY);
      else if (talk.working) talk.interrupt();
      else if (quitArmed) exit();
      else {
        setQuitArmed(true);
        setTimeout(() => setQuitArmed(false), CTRL_C_WINDOW_MS).unref();
      }
      return;
    }
    const menu = menuItems(editor.text, { plans: s.plans, sessions, shownPlan: snap?.graph.id ?? null, session: s.session, model, effort: s.effort, models, files: mentionFiles(), themes: editor.text.startsWith("/theme ") ? allThemes() : [], skills: typedSkills(), plugins: typedPlugins() });
    const picked = menu[Math.min(menuIdx, menu.length - 1)];
    const ghost = menu.length || editor.cursor !== editor.text.length ? "" : ghostFor(editor.text, history);
    if (key.tab) {
      if (key.shift) return talk.setMode(s.mode === "plan" ? "build" : "plan");
      if (picked) setEditor(at(picked.complete));
      else if (ghost) setEditor(at(editor.text + ghost));
      else if (!editor.text) talk.setMode(s.mode === "plan" ? "build" : "plan");
      return;
    }
    if (key.rightArrow && ghost) return setEditor(at(editor.text + ghost));
    if (key.return) {
      // alt+enter, or a line ending in "\", starts a new line instead of sending.
      if (key.meta) return setEditor((s) => insert(s, "\n"));
      if (editor.text[editor.cursor - 1] === "\\") return setEditor((s) => insert({ text: s.text.slice(0, s.cursor - 1) + s.text.slice(s.cursor), cursor: s.cursor - 1 }, "\n"));
      // Enter on the menu runs the pick, or waits for an argument the pick still needs.
      if (picked) return picked.submit ? submit(picked.submit) : setEditor(at(picked.complete));
      return submit(editor.text);
    }
    if (key.escape) {
      if (talk.working) talk.interrupt();
      else if (editor.text) setEditor(at(""));
      else talk.leave();
      return;
    }
    if ((key.upArrow || key.downArrow) && menu.length) {
      setMenuIdx((i) => (i + (key.upArrow ? menu.length - 1 : 1)) % menu.length);
      return;
    }
    if (key.upArrow && !editor.text && s.queued.length) return talk.takeBack();
    if (key.upArrow || key.downArrow) {
      const moved = verticalMove(editor, key.upArrow, inputWidth(columns));
      if (moved) setEditor(moved);
      else recall(key.upArrow ? -1 : 1);
      return;
    }
    if (key.leftArrow && !editor.text && !key.ctrl && !key.meta) return held.look();
    const edited = edit(editor, ch, key);
    if (edited) return setEditor(edited);
    if (key.ctrl || key.meta || !ch) return;
    // Typed keys can arrive in one chunk ("/status\r"); a line break in it sends the line.
    const [first = "", ...more] = ch.split(/\r\n?|\n/);
    if (more.length) submit(insert(editor, first).text);
    else setEditor((s) => insert(s, first));
  });

  const view = (
    <View
      version={version}
      root={paths.root}
      model={model}
      verbose={verbose}
      snap={snap}
      working={s.working}
      crew={s.crew}
      steers={s.steers}
      effort={s.effort}
      plans={s.plans}
      sessions={sessions}
      session={s.session}
      models={models}
      following={s.pinned === null}
      graphShown={s.graphShown}
      fastDo={s.fastDo}
      entries={s.entries}
      editor={editor}
      planning={planning}
      writing={s.writing}
      thought={s.thought}
      todo={s.todo}
      queued={s.queued}
      hurries={s.hurries}
      recapping={s.recapping}
      aside={aside}
      asked={asked}
      status={s.status}
      mode={s.mode}
      search={search}
      history={history}
      files={mentionFiles()}
      panel={panel}
      providers={providers}
      settings={settings}
      themes={themes}
      skills={typedSkills()}
      plugins={typedPlugins()}
      permit={permit}
      latest={s.latest}
      scroll={scroll}
      menuIdx={menuIdx}
      isRepo={s.isRepo}
      others={others}
      busy={busy}
      quitArmed={quitArmed}
      notice={notice}
      now={now}
      frame={frame}
      width={columns}
      height={rows}
    />
  );
  viewRef.current = view;
  return view;
}

export async function runTui(props: LiveProps): Promise<void> {
  applyTheme(currentTheme(props.paths.config));
  // Incremental: only changed lines are rewritten. 60: a key typed shows without waiting for the next of 30 frames.
  // Terminals differ in how wide some signs are. A row that turns out too wide is cut, instead of going on over the one below.
  const wrap = (on: boolean) => process.stdout.write(on ? "\x1b[?7h" : "\x1b[?7l");
  wrap(false);
  process.once("exit", () => wrap(true));
  await render(<Live {...props} />, { alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false }).waitUntilExit();
}
