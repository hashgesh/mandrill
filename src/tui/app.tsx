import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { Box, render, Text, useAnimation, useApp, useInput, usePaste, useStdin, useWindowSize } from "ink";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AskOutput, Intent } from "../agents/bonobo.js";
import { MODEL_ENV } from "../core/config.js";
import { findRepoRoot, type MandrillPaths } from "../core/paths.js";
import { currentBranch } from "../graph/merge.js";
import { renderPlanMarkdown } from "../graph/render.js";
import type { OpenPoint } from "../graph/open.js";
import type { Graph, GraphState } from "../graph/schema.js";
import { summarize } from "../graph/troop.js";
import { supportedModels } from "../agents/sdk.js";
import {
  answerMenu,
  argHint,
  COMMANDS,
  intentsFor,
  menuItems,
  atToken,
  ghostFor,
  parseInput,
  talkOf,
  withAnswers,
  type AskedQuestion,
  type MenuItem,
  type ModelChoice,
} from "./commands.js";
import { duration, loadPlans, loadSnapshot, planMark, planTime, repoFiles, usd, type PlanRow, type Snapshot, wrapRow } from "./data.js";
import { at, edit, EMPTY, insert, verticalMove, type EditorState } from "./editor.js";
import { Gradient, gradient, Header, headerRows, Welcome } from "./banner.js";
import { Mascot, MASCOT_COLS } from "./mascot.js";
import { activeAgents, AGENTS, agentsIn, doSnapshot, FAST_DO_ID, graphLines, SPINNER, stopsOf, type DoStep, type Segment } from "./graph.js";
import {
  appendEntry,
  appendHistory,
  listSessions,
  loadHistory,
  loadSession,
  loadSettings,
  newSessionId,
  saveSettings,
  sessionsDir,
  type SessionEntry,
  type SessionInfo,
} from "./session.js";
import { condense } from "./condense.js";
import { layRows, panelRows, panelSize, TABS, type Tab } from "./panel.js";
import { Panel, type PanelState } from "./panelview.js";
import { answerOf, choices, Permit, permitHeight, type PermitState } from "./permit.js";
import { ASK_ENV, type PermissionMessage, type PermissionReply } from "../cli-ask.js";
import { updateNotice } from "../core/update.js";
import { ACCENT, INK, MUTED, RUN_COLOR, SHELL_COLOR, STATUS_COLOR, SURFACE } from "./theme.js";

const TICK_MS = 1000;
const MAX_SUGGESTIONS = 8;
const CTRL_C_WINDOW_MS = 2000;
const WHEEL_LINES = 3;
const PERMIT_GUARD_MS = 600;
// SGR mouse reporting (buttons and wheel); terminals then select with shift+drag.
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";

export type Entry = SessionEntry;

export interface Busy {
  label: string;
  since: number;
}

/**
 * Where an interactive conversation is: Silverback's questions being answered one by one (before a plan
 * or a fast-do change), a plan under review, or a fast-do change that follow-ups keep changing.
 */
export type Planning =
  | { stage: "answering"; for: "plan" | "do"; goal: string; questions: AskedQuestion[]; answers: string[]; round: number }
  | { stage: "confirming"; goal: string }
  | { stage: "approving"; draftId: string }
  | { stage: "reviewing"; planId: string }
  | { stage: "following"; task: string }
  | { stage: "merging"; planId: string; into: string }
  | null;

/** The question waiting for an answer: Silverback's next one, whether to plan or write a plan, or whether to merge a finished one. */
const asking = (p: Planning): AskedQuestion | undefined =>
  p?.stage === "answering"
    ? p.questions[p.answers.length]
    : p?.stage === "confirming"
      ? { question: "Plan this?", options: ["yes, plan it", "no, stop"] }
      : p?.stage === "approving"
        ? { question: `Write plan ${p.draftId}?`, options: ["yes, write it", "no, keep it as a draft"] }
        : p?.stage === "merging"
          ? { question: `Merge mandrill/${p.planId} into ${p.into}?`, options: [`yes, merge it into ${p.into}`, "no, keep the branch for now"] }
          : undefined;

/** Interview rounds before planning: questions, then follow-ups the answers opened. */
const INTERVIEW_ROUNDS = 3;
const YES = /^\s*(y|yes|e|evet)\b/i;
const NO = /^\s*(n|no|h|hay[ıi]r)\b/i;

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
  /** What each running node is doing, from the run's own progress lines. */
  phases: Record<string, string>;
  /** Plan-wide progress, e.g. the final review. */
  planPhase: string | null;
  /** The agents the running command's output last named at work (a plan run's nodes go by phases). */
  crew: string[];
  plans: PlanRow[];
  sessions: SessionInfo[];
  session: string | null;
  /** For the /model list; undefined until read. */
  models?: ModelChoice[];
  following: boolean;
  /** The graph in place of the conversation (ctrl+g switches). */
  graphShown: boolean;
  /** A fast-do change at work: its task and the steps so far. */
  fastDo: { task: string; steps: DoStep[] } | null;
  entries: Entry[];
  editor: EditorState;
  planning: Planning;
  search: Search | null;
  history: string[];
  /** The repository's files, for "@" mentions; empty unless one is being typed. */
  files: string[];
  /** /status, in place of the input; null when closed. */
  panel: PanelState | null;
  /** A command an agent wants to run, in place of the input and any panel. */
  permit?: PermitState | null;
  /** A newer version than this one, when there is one. */
  latest?: string | null;
  /** Transcript lines scrolled up from the bottom. */
  scroll: number;
  /** The highlighted row of the menu under the input. */
  menuIdx: number;
  isRepo: boolean;
  busy: Busy | null;
  /** Shown after one ctrl+c: a second one quits. */
  quitArmed: boolean;
  now: number;
  frame: number;
  width: number;
  height: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

/** A progress line of mandrill run ("  [node] Capuchin is working…", "final review: …") or of mandrill do ("gate: npm test"). */
export function parsePhase(line: string): { node: string | null; text: string } | null {
  const node = /^\s*\[([^\]]+)\] (.+?)…?$/.exec(line);
  if (node) return { node: node[1]!, text: node[2]! };
  const plan = /^final review: (.+)$/.exec(line.trim());
  if (plan) return { node: null, text: `final review: ${plan[1]}` };
  const step = /^((?:Capuchin|Macaque) is .+?|gate: .+?|\w+ runs gate: .+?)…?$/.exec(line.trim());
  return step ? { node: null, text: step[1]! } : null;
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
function PlanPanel(p: { snap: Snapshot; phases: Record<string, string>; planPhase: string | null; following: boolean; now: number; frame: number; width: number; height: number }) {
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
  const room = Math.max(1, p.height - 3 - (p.planPhase ? 2 : 0)); // goal, progress, gap; a gap and the phase
  const view = graphLines(graph, state, p.now, p.frame, p.phases, inner, room);
  // Below the graph, in the rows it leaves free (less a gap and the title): what the run left to look at.
  const openRows = openLines(p.planPhase ? [] : (p.snap.open ?? []), inner, room - view.lines.length - 2);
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
          {out && !cut && <Text color="yellow"> · {out} out of view</Text>}
        </Text>
      </Box>
      <Text> </Text>
      <Box flexDirection="column" flexShrink={0}>
        {view.lines.slice(start, start + shown).map((segs, i) => (
          <Segments key={i} segs={segs.length ? segs : [{ text: " " }]} />
        ))}
        {cut && <Text color="yellow">{out} out of view</Text>}
      </Box>
      {openRows.length > 0 && (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Text color="yellow">Not blocking, worth a look:</Text>
          {openRows.map((row, i) => (
            <Text key={i} color={MUTED} wrap="truncate-end">
              {row}
            </Text>
          ))}
        </Box>
      )}
      {p.planPhase && (
        <Box marginTop={1} height={1} flexShrink={0}>
          <Text color={RUN_COLOR} wrap="truncate-end">
            {SPINNER[p.frame % SPINNER.length]} {p.planPhase}
          </Text>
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
    if (fenced) return <Text key={i} color="#79c0ff">{row}</Text>;
    if (heading) return <Text key={i} bold color={ACCENT}>{row}</Text>;
    // Marks can open on one row and close on the next.
    const parts = row.split(/(`|\*\*)/).flatMap((t, j) => {
      if (t === "`") return (code = !code), [];
      if (t === "**" && !code) return (bold = !bold), [];
      return t ? [<Text key={j} bold={bold} color={code ? "#79c0ff" : undefined}>{t}</Text>] : [];
    });
    return <Text key={i}>{parts}</Text>;
  });
}

/** The conversation as screen lines: what was typed on a filled row, ● a step, its output indented under it. */
function transcriptLines(all: Entry[], width: number, verbose: boolean): ReactNode[] {
  const entries = verbose ? all : condense(all);
  const lines: ReactNode[] = [];
  const gap = (key: string) => lines.length > 0 && lines.push(<Text key={`${key}-gap`}> </Text>);
  entries.forEach((e, i) => {
    if (e.kind === "answer") {
      gap(`${i}`);
      let fenced = false;
      e.text.split("\n").forEach((line, j) => {
        if (/^\s*```/.test(line)) return void (fenced = !fenced);
        for (const [k, row] of markdownRows(line, width - 4, fenced).entries()) {
          lines.push(<Text key={`${i}-${j}-${k}`} wrap="truncate-end">{"  "}{line ? row : " "}</Text>);
        }
      });
      return;
    }
    // Long rows wrap beside their mark; an agent's tool call stays one row, so results stand out.
    const rows = e.text.split("\n").flatMap((row) => (/ › /.test(row) ? [row] : wrapRow(row, Math.max(20, width - 5))));
    if (e.kind === "user" || e.kind === "ask" || e.kind === "step" || entries[i - 1]?.kind === "user") gap(`${i}`);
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
          call ? (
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
  });
  return lines;
}

function placeholder(planning: Planning): string {
  switch (planning?.stage) {
    case "answering":
      return asking(planning)?.options.length ? "pick an answer below (↑↓ enter), type your own, or - to let it decide" : "type your answer, or - to let it decide";
    case "reviewing":
      return "say what to change in the plan, ask about it, or say run it";
    case "following":
      return "say what to change next, or start something else";
    case "merging":
      return "pick below (↑↓ enter), or type y or n";
    case "confirming":
      return "pick below, or say what Silverback got wrong";
    case "approving":
      return "pick below, or say what to change in the plan";
    default:
      return "ask a question, or say what to change or build";
  }
}

/** The prompt, Claude Code style: a rounded box, a block cursor, lines after the first indented. */
function InputBox({ editor, ghost, color, hintText, search, history, width }: { editor: EditorState; ghost: string; color: string; hintText: string; search: Search | null; history: string[]; width: number }) {
  if (search) {
    const found = searchHistory(history, search.query)[search.back];
    return (
      <Box borderStyle="round" borderColor="yellow" paddingX={1} width={width}>
        <Text wrap="truncate-end">
          <Text color="yellow">(reverse-i-search) </Text>
          <Text bold>{search.query}</Text>
          <Text inverse> </Text>
          <Text color="gray">{found === undefined ? "  no match" : `  ${found.split("\n")[0]}`}</Text>
        </Text>
      </Box>
    );
  }
  const { text, cursor } = editor;
  const shell = text.startsWith("!");
  const hint = argHint(text);
  const shown = shell ? text.slice(1) : text;
  const c = shell ? Math.max(0, cursor - 1) : cursor;
  const rows = shown.split("\n");
  let offset = 0;
  return (
    <Box borderStyle="round" borderColor={shell ? SHELL_COLOR : color} paddingX={1} width={width} flexDirection="column">
      {rows.map((row, i) => {
        const start = offset;
        offset += row.length + 1;
        const here = c >= start && c <= start + row.length;
        const col = c - start;
        return (
          // A long line keeps its end, where the cursor is; the empty prompt's hint keeps its start.
          <Text key={i} wrap={text ? "truncate-start" : "truncate-end"}>
            <Text color={shell ? SHELL_COLOR : color} bold>
              {i === 0 ? (shell ? "! " : "❯ ") : "  "}
            </Text>
            {here ? (
              <Text>
                {row.slice(0, col)}
                {/* An earlier prompt's rest, greyed after the cursor: → or tab takes it. */}
                {ghost ? (
                  <Text>
                    <Text inverse color="gray">
                      {ghost[0]}
                    </Text>
                    <Text color="gray">{ghost.slice(1)}</Text>
                  </Text>
                ) : (
                  <Text inverse>{row[col] ?? " "}</Text>
                )}
                {row.slice(col + 1)}
                {i === rows.length - 1 && hint && <Text color="gray">{hint}</Text>}
                {!text && <Text color="gray">{hintText}</Text>}
              </Text>
            ) : (
              row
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
    </Box>
  );
}

const STAGE_HINT: Record<NonNullable<Planning>["stage"], string> = {
  answering: "answering Silverback's questions · esc stops",
  confirming: "the brief: plan it? · esc stops",
  approving: "the plan is reviewed: write it? · esc keeps the draft",
  reviewing: "reviewing the plan: type changes, /run executes it · esc stops",
  following: "type changes to go on with this change · esc when done",
  merging: "the plan is done: merge it? · esc keeps the branch",
};

/** The line under the input: where things stand and the keys that matter now. */
function StatusLine(p: { planning: Planning; shell: boolean; quitArmed: boolean; graph: "shown" | "hidden" | null; verbose: boolean; width: number }) {
  const count = p.planning?.stage === "answering" ? `${p.planning.answers.length + 1}/${p.planning.questions.length} · ` : "";
  return (
    <Box justifyContent="space-between" width={p.width} paddingX={2} height={1}>
      <Box flexShrink={1} overflow="hidden">
        <Text color={MUTED} wrap="truncate-end">
          {p.quitArmed ? (
            <Text color="yellow">Press ctrl+c again to exit</Text>
          ) : p.shell ? (
            <Text>
              <Text color={SHELL_COLOR}>shell command</Text>, runs in the repository
            </Text>
          ) : p.planning ? (
            <Text color={ACCENT}>
              {count}
              {STAGE_HINT[p.planning.stage]}
            </Text>
          ) : (
            `/ commands · @ files · ! shell · ctrl+o ${p.verbose ? "less" : "more"} detail`
          )}
        </Text>
      </Box>
      {p.graph && (
        <Box flexShrink={0} paddingLeft={2}>
          <Text color={MUTED}>ctrl+g {p.graph === "shown" ? "conversation" : "graph"}</Text>
        </Box>
      )}
    </Box>
  );
}

/** Above the input: who is at work, on what and for how long. The row stays when idle, so the input does not jump. */
function Activity({ busy, active, now, frame, width }: { busy: Busy | null; active: string[]; now: number; frame: number; width: number }) {
  const names = [...AGENTS.filter((a) => active.includes(a)), ...new Set(active.filter((a) => !AGENTS.includes(a)))];
  return (
    <Box width={width} paddingX={2} height={1} overflow="hidden">
      {busy && (
        <Text wrap="truncate-end">
          {(names.length ? names : [""]).map((a, i) => (
            <Text key={a} bold>
              {i > 0 ? "  " : ""}
              <Text color={a ? gradient(0.5, stopsOf(a)) : ACCENT}>{SPINNER[frame % SPINNER.length]} </Text>
              <Gradient text={a} stops={stopsOf(a)} />
            </Text>
          ))}
          <Text color={MUTED}>
            {names.length ? "  " : ""}
            {busy.label === "run" ? "executing the plan" : busy.label} · {duration(now - busy.since)} · esc to interrupt
          </Text>
        </Text>
      )}
    </Box>
  );
}

export function View(p: ViewProps) {
  const menu = p.search || p.panel || p.permit
    ? []
    : [...answerMenu(asking(p.planning), p.editor.text), ...menuItems(p.editor.text, { plans: p.plans, sessions: p.sessions, shownPlan: p.snap?.graph.id ?? null, session: p.session, model: p.model, models: p.models, files: p.files })];
  const ghost = menu.length || p.search || p.editor.cursor !== p.editor.text.length ? "" : ghostFor(p.editor.text, p.history);
  const sugg = Math.min(MAX_SUGGESTIONS, menu.length);
  const inputRows = (p.search ? 1 : p.editor.text.split("\n").length) + 2;
  const top = headerRows(p.isRepo);
  const body = p.height - top;
  const size = panelSize(body - 1);
  const permitRows = p.permit ? permitHeight(p.permit.question, p.width, body - 1) : 0;
  const fixed = 1 + (p.permit ? permitRows : p.panel ? size.height : inputRows + 1 + sugg); // activity, then the panel, or input box, status line and menu
  const rows = Math.max(0, body - fixed);
  const all = transcriptLines(p.entries, p.width, p.verbose);
  const scroll = Math.min(p.scroll, Math.max(0, all.length - rows));
  // When scrolled up, the last row says how much is below.
  const shown = scroll > 0 ? all.slice(all.length - scroll - rows + 1, all.length - scroll) : rows ? all.slice(-rows) : [];
  const executing = p.busy?.label === "run";
  // The mascot sits in the corner beside the activity row, the input and the status line: just its height, so it takes no rows.
  const mascot = !p.permit && !p.panel && p.width >= MASCOT_MIN_WIDTH;
  const wide = mascot ? p.width - MASCOT_COLS - 1 : p.width;
  // While a fast-do change is at work the graph is its steps; otherwise the plan shown.
  const graphSnap = p.fastDo?.steps.length && p.busy ? doSnapshot(p.fastDo.task, p.fastDo.steps) : p.snap;
  const graphOn = p.graphShown && graphSnap !== null && !(p.fastDo && p.busy && !p.fastDo.steps.length);
  // At work: who the running command's output names, and who each running plan node or fast-do step names.
  const atWork = p.busy ? [...p.crew, ...activeAgents(p.phases), ...(p.planPhase ? activeAgents({ "": p.planPhase }) : [])] : [];
  const last = p.snap && `Last plan: ${p.snap.graph.id} (${p.snap.state ? `${summarize(p.snap.state).passed}/${p.snap.graph.nodes.length} passed` : "not run yet"}). ctrl+g shows its graph.`;
  return (
    <Box flexDirection="column" width={p.width} height={p.height}>
      <Header version={p.version} latest={p.latest} root={p.root} model={p.model} isRepo={p.isRepo} width={p.width} />
      <Box flexDirection="column" width={p.width} height={body}>
        {rows === 0 ? null : graphOn ? (
          <PlanPanel
            snap={graphSnap!}
            phases={p.fastDo && p.busy ? {} : p.phases}
            planPhase={p.fastDo ? null : p.planPhase}
            following={p.following}
            now={p.now}
            frame={p.frame}
            width={p.width}
            height={rows}
          />
        ) : shown.length ? (
          <Box flexDirection="column" height={rows} overflow="hidden">
            {shown}
            {scroll > 0 && <Text color="yellow">  ↓ {scroll} more line(s) below · PgDn or the wheel to go down</Text>}
          </Box>
        ) : (
          <Welcome width={p.width} height={rows} plan={last ?? undefined} />
        )}
        <Box width={p.width} alignItems="flex-end" justifyContent="space-between">
          <Box flexDirection="column" width={wide}>
            <Activity busy={p.busy} active={atWork} now={p.now} frame={p.frame} width={wide} />
            {p.permit ? (
              <Permit permit={p.permit} width={p.width} height={permitRows} />
            ) : p.panel ? (
              <Panel panel={p.panel} width={p.width} height={size.height} room={size.room} />
            ) : (
              <>
                <InputBox editor={p.editor} ghost={ghost} color={executing ? RUN_COLOR : ACCENT} hintText={placeholder(p.planning)} search={p.search} history={p.history} width={wide} />
                {sugg > 0 && <Suggestions items={menu} selected={p.menuIdx} />}
                <StatusLine planning={p.planning} shell={p.editor.text.startsWith("!")} quitArmed={p.quitArmed} graph={graphSnap ? (graphOn ? "shown" : "hidden") : null} verbose={p.verbose} width={wide} />
              </>
            )}
          </Box>
          {mascot && <Mascot />}
        </Box>
      </Box>
    </Box>
  );
}

/** Narrower than this, the input needs the mascot's room. */
const MASCOT_MIN_WIDTH = 80;

/** What a command does, in words, for its step in the conversation; null = it speaks for itself. */
export function stepLabel(args: string[]): string | null {
  const [command, ...rest] = args;
  if (command === "ask") return null;
  if (args.includes("--questions")) return command === "plan" ? "Work for a plan: seeing what to ask first" : "One change: seeing what to ask first";
  if (command === "plan") return args.includes("--save") ? "Writing the plan" : args.includes("--revise") ? "Changing the plan" : "Planning";
  if (command === "do") return args.includes("--allow-dirty") ? "Going on with the change" : "Making the change";
  if (command === "review") return "Reviewing the uncommitted changes";
  if (command === "describe") return "Describing the project";
  if (command === "index") return "Summarizing the repository";
  if (command === "run") return `Running plan ${rest.at(-1)}`;
  if (command === "update") return "Updating Mandrill";
  if (command === "merge") return `Merging plan ${rest.at(-1)}`;
  return `mandrill ${args.join(" ")}`;
}

/** The plan on screen, for Bonobo: agents cannot read .mandrill/ themselves. */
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

const HELP = [
  "Type what you want and press enter. Bonobo reads it and works out what it asks for: it answers questions from the code, and hands work on:",
  "  one change      Capuchin makes it and the gates check it; keep typing to change it further",
  "  a bigger goal   Silverback plans it as a graph with you, then the plan runs",
  "  a look          Howler reviews the uncommitted changes",
  "/do, /plan and /review say it yourself instead.",
  "Planning is a conversation: Silverback asks what it needs, one question at a time, plans, then revises the plan as you say until you /run it.",
  "Commands:",
  ...COMMANDS.map((c) => `  /${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(18)}${c.description}`),
  "  !<command>          run a shell command in the repository, e.g. !git status",
  "/status opens a panel over the input: ←→ its tabs, esc closes it.",
  "/run, /open, /resume and /model list what to pick from; type to narrow the list.",
  "Editing: ←→ move · alt+b/f by word · ctrl+a/e line start/end · ctrl+w/u/k delete · \\ then enter or alt+enter for a new line",
  "Keys: ↑↓ history · ctrl+g graph or conversation · ctrl+o more or less detail · ctrl+r search history · PgUp/PgDn or the wheel scroll (shift+drag selects) · esc interrupt · ctrl+c clear, twice to quit",
  "Start with mandrill -c to continue the last conversation.",
].join("\n");

export interface LiveProps {
  paths: MandrillPaths;
  packageName: string;
  version: string;
  model: string;
  initialPlan?: string;
  /** Continue the most recent session (mandrill -c). */
  continueLast?: boolean;
}

function Live({ paths, packageName, version, model: configModel, initialPlan, continueLast }: LiveProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const dir = sessionsDir(paths.root);
  const [model, setModel] = useState(() => loadSettings(dir).model ?? configModel);
  const [verbose, setVerbose] = useState(() => loadSettings(dir).verbose ?? false);
  const [models, setModels] = useState<ModelChoice[] | undefined>(undefined);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [phases, setPhases] = useState<Record<string, string>>({});
  const [planPhase, setPlanPhase] = useState<string | null>(null);
  const [crew, setCrew] = useState<string[]>([]);
  // Read when an "@" mention starts, and again after each command (it may have added files).
  const files = useRef<string[] | null>(null);
  const mentionFiles = () => (atToken(editor.text) === null ? [] : (files.current ??= repoFiles(paths.root)));
  const [graphShown, setGraphShown] = useState(false);
  const [fastDo, setFastDo] = useState<{ task: string; steps: DoStep[] } | null>(null);
  // Animate, and so redraw, only while something runs.
  const moving = busy !== null || Object.values(snap?.state?.nodes ?? {}).some((n) => n.status === "running");
  const { frame } = useAnimation({ interval: 100, isActive: moving });
  const movingRef = useRef(moving);
  movingRef.current = moving;
  const [pinned, setPinned] = useState<string | null>(initialPlan ?? null);
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [session, setSession] = useState<string>(() => (continueLast ? listSessions(dir)[0]?.id : undefined) ?? newSessionId());
  const [entries, setEntries] = useState<Entry[]>(() => {
    const last = continueLast ? listSessions(dir)[0] : undefined;
    return last ? [...loadSession(dir, last.id), { kind: "info", text: `Continuing the conversation from ${new Date(last.updatedAt).toLocaleString()}.` }] : [];
  });
  const [editor, setEditor] = useState<EditorState>(EMPTY);
  const [planning, setPlanning] = useState<Planning>(null);
  const [search, setSearch] = useState<Search | null>(null);
  const [scroll, setScroll] = useState(0);
  const [panel, setPanel] = useState<PanelState | null>(null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const [permit, setPermit] = useState<PermitState | null>(null);
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => void updateNotice(packageName, version).then(setLatest), [packageName, version]);
  const startedAt = useRef(Date.now());
  const [menuIdx, setMenuIdx] = useState(0);
  const [isRepo, setIsRepo] = useState(true);
  const [quitArmed, setQuitArmed] = useState(false);
  const [now, setNow] = useState(Date.now());
  const history = useRef<string[]>(loadHistory(dir));
  const historyAt = useRef(history.current.length);
  const draft = useRef("");
  const child = useRef<ChildProcess | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const add = (...e: Entry[]) => {
    setEntries((all) => [...all, ...e]);
    try {
      for (const entry of e) appendEntry(dir, sessionRef.current, entry);
    } catch {
      // The conversation goes on without being saved; nothing else depends on it.
    }
  };

  useEffect(() => {
    // Set state only on change, so an idle screen is not redrawn.
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const tick = () => {
      if (movingRef.current) setNow(Date.now()); // the clock only shows in running times
      setIsRepo(findRepoRoot(paths.root) !== null); // !git init can change it
      try {
        const all = loadPlans(paths);
        setPlans((old) => (same(old, all) ? old : all));
        const id = pinned ?? all[0]?.id ?? null;
        const next = id ? loadSnapshot(paths, id) : null;
        setSnap((old) => (same(old, next) ? old : next));
      } catch {
        // A plan being written or removed; the next tick reads it.
      }
    };
    tick();
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [paths, pinned]);

  useEffect(() => {
    process.stdout.write(MOUSE_ON);
    const off = () => process.stdout.write(MOUSE_OFF);
    process.once("exit", off); // also if the process dies, so the terminal is not left reporting the mouse
    return () => {
      off();
      process.off("exit", off);
      child.current?.kill("SIGINT");
    };
  }, []);
  // Up is towards the start: of the conversation, or of the panel when it is open.
  const scrollBy = useRef((_: number) => {});
  scrollBy.current = (up) => {
    if (!panelRef.current) return setScroll((s) => Math.max(0, s + up));
    setPanel((p) => {
      if (!p) return p;
      const most = Math.max(0, layRows(p.rows, columns - 4).length - panelSize(rows - headerRows(isRepo) - 1).room);
      return { ...p, scroll: Math.min(most, Math.max(0, p.scroll - up)) };
    });
  };
  // The wheel: Ink drops mouse sequences before any handler sees them, so read the same chunks it reads.
  // With Ink's 'readable' listener in charge of the flow, a 'data' listener only sees what Ink's read() returns.
  const { stdin } = useStdin();
  useEffect(() => {
    const onData = (chunk: Buffer | string) => {
      for (const m of String(chunk).matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)) {
        const button = Number(m[1]);
        if (button & 64) scrollBy.current(button & 1 ? -WHEEL_LINES : WHEEL_LINES);
      }
    };
    stdin.on("data", onData);
    return () => void stdin.off("data", onData);
  }, [stdin]);
  useEffect(() => setMenuIdx(0), [editor.text]);
  // The session list is read when the /resume picker opens, not every tick.
  const picking = editor.text.startsWith("/resume ");
  useEffect(() => {
    if (picking) setSessions(listSessions(dir));
  }, [picking, dir]);
  // The model list, once, when /model opens: asked of the Agent SDK, which costs nothing.
  const pickingModel = editor.text.startsWith("/model ");
  useEffect(() => {
    if (!pickingModel || models) return;
    supportedModels(paths.root).then(setModels, (err: Error) => {
      setModels([]);
      add({ kind: "bad", text: `Could not read the models: ${err.message}. /model <id> still sets one.` });
    });
  }, [pickingModel, models, paths.root]);

  /** Runs a command and streams its output into the conversation; one at a time. `then` gets the exit code and stdout. */
  const runProcess = (
    label: string | null, // null: no step of its own in the conversation
    busyLabel: string,
    command: string,
    args: string[],
    then?: (code: number | null, stdout: string) => void,
    echoStdout = true,
    lead: string[] = [],
    shown?: string, // the command as verbose shows it
  ) => {
    if (child.current) {
      add({ kind: "info", text: "Busy with the last command; esc interrupts it." });
      return;
    }
    const started = Date.now();
    if (label) add({ kind: "step", text: label, ...(shown ? { command: shown } : {}) });
    setBusy({ label: busyLabel, since: started });
    setCrew(lead);
    if (busyLabel === "run") setGraphShown(true); // a plan at work shows its graph
    setNow(started);
    setScroll(0);
    // Mandrill's own commands ask over the channel when an agent wants to run something.
    const own = command === process.execPath;
    const proc = spawn(command, args, { cwd: paths.root, env: { ...process.env, NO_COLOR: "1", [MODEL_ENV]: model, ...(own ? { [ASK_ENV]: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe", ...(own ? (["ipc"] as const) : [])] }) as ChildProcessWithoutNullStreams;
    proc.on("message", (m: PermissionMessage) => {
      if (m?.type === "permission") setPermit({ id: m.id, question: m.question, picked: 0, note: "", since: Date.now() });
    });
    child.current = proc;
    let stdout = "";
    for (const stream of [proc.stdout, proc.stderr]) {
      let rest = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (stream === proc.stdout) stdout += chunk;
        if (stream === proc.stdout && !echoStdout) return;
        const parts = (rest + chunk).split(/\r?\n/);
        rest = parts.pop() ?? "";
        for (const line of parts) {
          // A plan run's nodes work in parallel; who is at work there comes from each node's phase.
          const named = busyLabel === "run" ? null : agentsIn(line);
          if (named) setCrew(named);
          const ph = parsePhase(line);
          if (ph?.node) setPhases((all) => ({ ...all, [ph.node!]: ph.text }));
          else if (ph) {
            setPlanPhase(ph.text);
            // A gate Capuchin runs while it works is part of its step, not a step of its own.
            if (!/ runs gate: /.test(ph.text)) setFastDo((f) => f && (f.steps.at(-1)?.text === ph.text ? f : { ...f, steps: [...f.steps, { text: ph.text, at: Date.now() }] }));
          }
        }
        const text = parts.filter((l, i) => l.trim() || (i > 0 && parts[i - 1]!.trim())).join("\n");
        if (text.trim()) add({ kind: "out", text });
      });
      stream.on("end", () => rest.trim() && (stream !== proc.stdout || echoStdout) && add({ kind: "out", text: rest }));
    }
    proc.on("close", (code, signal) => {
      child.current = null;
      setPermit(null);
      setBusy(null);
      setCrew([]);
      files.current = null;
      setPhases({});
      setPlanPhase(null);
      if (busyLabel === "run") setGraphShown(false); // back to the conversation, where the result is
      const took = duration(Date.now() - started);
      if (code !== 0) add({ kind: "bad", text: signal || code === 130 ? `interrupted after ${took}` : `exited with ${code} after ${took}` });
      else if (label) add({ kind: "ok", text: `done in ${took}` });
      then?.(code, stdout);
    });
    proc.on("error", (err) => add({ kind: "bad", text: err.message }));
  };

  // The CLI itself, as this process was started (node + its flags + cli.js); the crew bar shows the agent it starts with.
  const AT_WORK: Record<string, string> = { plan: "planning", review: "reviewing", index: "indexing", describe: "reading the project", do: "working" };
  const LEAD: Record<string, string> = { plan: "Silverback", review: "Howler", index: "Tarsier", describe: "Chimp", do: "Capuchin", ask: "Bonobo" };
  const runCli = (args: string[], then?: (code: number | null, stdout: string) => void, echoStdout = true) =>
    runProcess(
      stepLabel(args),
      args.includes("--questions") ? "seeing what to ask" : args.includes("--save") ? "writing the plan" : args[0] === "ask" ? "reading your message" : (AT_WORK[args[0]!] ?? args[0]!),
      process.execPath,
      [...process.execArgv, process.argv[1]!, ...args],
      then,
      echoStdout,
      args.includes("--questions") ? ["Silverback"] : args.includes("--save") || !LEAD[args[0]!] ? [] : [LEAD[args[0]!]!],
      ["mandrill", ...args].map((a) => (/^[\w./=-]+$/.test(a) ? a : JSON.stringify(a))).join(" "),
    );

  // Interactive planning: questions in rounds, a brief to approve, a reviewed draft to write, then revisions until /run.
  const reviewPlan = (id: string) => (code: number | null) => {
    if (code !== 0) return;
    setPinned(null);
    setPlanning({ stage: "reviewing", planId: id });
    setGraphShown(true);
    add({ kind: "info", text: "Review the plan (ctrl+g switches between its graph and this conversation). Say what to change and Silverback revises it, or run it." });
  };
  // A draft from mandrill plan --json: shown in full, with the reviewers' verdict, then offered for writing.
  const offerDraft = (code: number | null, stdout: string) => {
    let graph: Graph | undefined;
    try {
      graph = code === 0 ? (JSON.parse(stdout) as Graph) : undefined;
    } catch {
      // Not a plan; the error is already in the conversation.
    }
    if (!graph) return setPlanning(null);
    add({ kind: "answer", text: renderPlanMarkdown(graph) });
    const verdict = !graph.review
      ? "The plan was not reviewed."
      : graph.review.approved
        ? `Orangutan and Baboon approved the plan (${graph.review.rounds} round(s)).`
        : `Orangutan and Baboon did not approve it after ${graph.review.rounds} round(s); their last findings are under Plan review.`;
    setPlanning({ stage: "approving", draftId: graph.id });
    add({ kind: "ask", text: `${verdict} Write it as plan ${graph.id}?` });
  };
  const draftPlan = (goal: string) => runCli(["plan", "--json", "--", goal], offerDraft, false);
  // fast-do: one change; afterwards follow-ups keep changing it (its result is uncommitted, so --allow-dirty).
  const doTask = (task: string, followUp = false) => {
    if (!child.current) {
      setFastDo({ task, steps: [] }); // its steps show as a graph while it works
      setGraphShown(true);
    }
    runCli(["do", ...(followUp ? ["--allow-dirty"] : []), "--", task], (code) => {
      setFastDo(null);
      setGraphShown(false);
      if (code !== 0 && code !== 1) return setPlanning(null); // 1: a gate failed, the change is still there to follow up
      setPlanning({ stage: "following", task });
      add({ kind: "info", text: "The change is in your working tree, uncommitted (!git diff shows it). Say what to change next, or start something else." });
    });
  };
  // After a run: a finished plan whose final review did not fail is offered for merging into the branch checked out.
  const offerMerge = (planId: string) => {
    let state: GraphState | null;
    try {
      state = loadSnapshot(paths, planId).state;
    } catch {
      return;
    }
    if (!state || !summarize(state).done || state.finalReview?.passed === false) return;
    const into = currentBranch(paths.root);
    if (!into || into === `mandrill/${planId}`) {
      return add({ kind: "info", text: `The plan is done. Check out the branch to merge it into, then /merge ${planId}.` });
    }
    setPlanning({ stage: "merging", planId, into });
    add({ kind: "ask", text: `The plan is done and checked. Merge mandrill/${planId} into ${into}?` });
  };
  const ask = (q: AskedQuestion, n: number, of: number) => add({ kind: "ask", text: `Silverback asks (${n}/${of}): ${q.question}` });
  // First Silverback's questions, one at a time; then the plan or the change.
  const startInterview = (work: "plan" | "do", goal: string, round = 1) =>
    runCli(
      [work, "--questions", "--json", "--", goal],
      (code, stdout) => {
        if (code !== 0) return setPlanning(null);
        let interview: { questions?: AskedQuestion[]; brief?: string } = {};
        try {
          interview = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as typeof interview;
        } catch {
          // No questions to show; go straight on.
        }
        const questions = interview.questions ?? [];
        if (!questions.length) return work === "plan" ? confirmPlan(goal, interview.brief ?? "") : doTask(goal);
        setPlanning({ stage: "answering", for: work, goal, questions, answers: [], round });
        ask(questions[0]!, 1, questions.length);
      },
      false,
    );
  // Silverback's brief (what it understood and will plan); the plan is made only once the user agrees.
  const confirmPlan = (goal: string, brief: string) => {
    setPlanning({ stage: "confirming", goal });
    add({ kind: "ask", text: brief ? `Silverback's brief:\n${brief}\n\nPlan this?` : "Plan this?" });
  };
  const answer = (p: Extract<Planning, { stage: "answering" }>, text: string) => {
    const answers = [...p.answers, text];
    const next = p.questions[answers.length];
    if (next) {
      setPlanning({ ...p, answers });
      ask(next, answers.length + 1, p.questions.length);
      return;
    }
    setPlanning(null);
    const task = withAnswers(p.goal, p.questions, answers);
    if (p.for === "do") return doTask(task);
    // The answers may open follow-ups; after the last round Silverback plans with what it has.
    if (p.round < INTERVIEW_ROUNDS) startInterview("plan", task, p.round + 1);
    else confirmPlan(task, "");
  };

  const revisePlan = (id: string, change: string) => runCli(["plan", "--revise", id, "--json", "--", change], offerDraft, false);
  const runPlanNow = (args: string[]) => {
    setPlanning(null); // planning is over; the screen shows the run
    runCli(args, () => offerMerge(args.at(-1)!));
  };
  /** Plain text: Bonobo answers it, or says what it asks for and code starts that. */
  const askBonobo = (text: string) => {
    const intents = intentsFor({ stage: planning?.stage, state: snap?.state, hasPlan: !!snap });
    const situation = [
      snap && planFacts(snap),
      planning?.stage === "reviewing" && "The user is reviewing that plan before it runs.",
      planning?.stage === "following" && `A change was just made and is uncommitted: ${planning.task.split("\n")[0]}`,
    ].filter(Boolean).join("\n");
    const talk = talkOf(entries);
    const args = ["ask", "--json", `--intents=${intents.join(",")}`, ...(situation ? [`--situation=${situation}`] : []), ...(talk ? [`--conversation=${talk}`] : []), "--", text];
    runCli(
      args,
      (code, stdout) => {
        if (code !== 0) return;
        let said: AskOutput | undefined;
        try {
          said = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as AskOutput;
        } catch {
          // Handled with an intent that was not offered.
        }
        if (!said || !intents.includes(said.intent)) return add({ kind: "bad", text: "Could not tell what that asks for. /do, /plan or /review say it directly." });
        // The user's own words go on; what they point back to is added, never put in their place.
        startWork(said.intent, said.context ? `${text}\n\nWhat this refers to, from the conversation: ${said.context}` : text, said.answer);
      },
      false,
    );
  };
  const startWork = (intent: Intent, task: string, reply: string) => {
    switch (intent) {
      case "answer":
        return add({ kind: "answer", text: reply });
      case "review":
        return runCli(["review", `--goal=${task}`]);
      case "run":
        return runPlanNow(["run", "--yes", snap!.graph.id]);
      case "merge":
        return offerMerge(snap!.graph.id);
      case "revise":
        return planning?.stage === "reviewing" ? revisePlan(planning.planId, task) : undefined;
      case "continue":
        return planning?.stage === "following" ? doTask(`${planning.task}\n\nThen, after looking at the result, the user asked: ${task}`, true) : undefined;
      case "plan":
      case "do":
        if (intent === "plan") setPinned(null);
        setPlanning(null);
        return startInterview(intent, task);
    }
  };

  // Everything is kept either way, so switching also changes what is already on screen.
  const switchVerbose = (on: boolean) => {
    setVerbose(on);
    setScroll(0);
    try {
      saveSettings(dir, { ...loadSettings(dir), verbose: on });
    } catch {
      // Used for this session even if it cannot be kept.
    }
  };

  const openPanel = (tab: Tab, now: { verbose?: boolean } = {}) => {
    const input = {
      paths,
      version,
      model,
      picked: loadSettings(dir).model === model,
      verbose: now.verbose ?? verbose,
      isRepo,
      session: { id: session, title: entries.find((e) => e.kind === "user")?.text ?? null, startedAt: startedAt.current },
      snap,
      now: Date.now(),
    };
    setPanel({ tab, rows: panelRows(tab, input), scroll: 0, picked: 0 });
  };

  const submit = (text: string) => {
    setEditor(EMPTY);
    setScroll(0);
    draft.current = "";
    if (!text.trim()) return;
    if (history.current.at(-1) !== text) {
      history.current.push(text);
      try {
        appendHistory(dir, text);
      } catch {
        // History is a convenience; a write error must not stop the command.
      }
    }
    historyAt.current = history.current.length;
    const action = parseInput(text, snap?.graph.id ?? null);
    if (!action) return;
    if (action.kind === "panel") return openPanel(action.tab); // looked at and closed; nothing for the conversation
    const shell = action.kind === "shell";
    add({ kind: "user", text: shell ? text.trim().slice(1).trim() : text, ...(shell ? { shell } : {}) });
    setGraphShown(false); // what follows is said in the conversation; work that has a graph shows it again
    // Plain text answers what is being asked; anything else goes to Bonobo.
    if (planning && !text.startsWith("/") && !shell) {
      if (planning.stage === "answering") return answer(planning, text);
      if (planning.stage === "confirming") {
        setPlanning(null);
        if (YES.test(text)) return draftPlan(planning.goal);
        if (NO.test(text)) return add({ kind: "info", text: "Stopped; nothing was planned." });
        // A correction to the brief: Silverback takes it in, may ask once more, and briefs again.
        return startInterview("plan", `${planning.goal}\n\nThe user added, after reading Silverback's brief: ${text.trim()}`, INTERVIEW_ROUNDS);
      }
      if (planning.stage === "approving") {
        setPlanning(null);
        if (YES.test(text)) return runCli(["plan", "--save", planning.draftId], reviewPlan(planning.draftId));
        if (NO.test(text)) return add({ kind: "info", text: `Not written; the draft stays. mandrill plan --save ${planning.draftId} writes it later.` });
        return runCli(["plan", "--revise", planning.draftId, "--json", "--", text.trim()], offerDraft, false);
      }
      if (planning.stage === "merging") {
        setPlanning(null);
        if (YES.test(text)) return runCli(["merge", planning.planId]);
        return add({ kind: "info", text: `Kept mandrill/${planning.planId}. /merge merges it later.` });
      }
    }
    switch (action.kind) {
      case "ask":
        return askBonobo(action.text);
      case "shell":
        runProcess(action.command, "shell", process.env.SHELL || "/bin/sh", ["-c", action.command]);
        return;
      case "cli":
        if (action.args[0] === "plan" || action.args[0] === "do") {
          if (action.args[0] === "plan") setPinned(null);
          setPlanning(null);
          startInterview(action.args[0], action.args[1]!);
          return;
        }
        if (action.args[0] === "run") {
          return runPlanNow(action.args);
        }
        if (action.args[0] === "describe") return runCli(action.args, (code, stdout) => code === 0 && add({ kind: "answer", text: stdout.trim() }), false);
        runCli(action.args);
        return;
      case "quit":
        exit();
        return;
      case "clear":
        // A new session; the old one stays on disk for /resume.
        setSession(newSessionId());
        setEntries([]);
        setPlanning(null);
        return;
      case "resume": {
        const found = listSessions(dir).find((s) => s.id.startsWith(action.target));
        if (!found) {
          add({ kind: "bad", text: `No conversation ${action.target}; type /resume and a space to see them.` });
          return;
        }
        setSession(found.id);
        sessionRef.current = found.id;
        setEntries([...loadSession(dir, found.id), { kind: "info", text: `Resumed "${found.title}".` }]);
        return;
      }
      case "model": {
        if (!action.target) {
          add({ kind: "info", text: `Model: ${model}. Type /model and a space to pick another.` });
          return;
        }
        setModel(action.target);
        try {
          saveSettings(dir, { ...loadSettings(dir), model: action.target });
        } catch {
          // Used for this session even if it cannot be kept.
        }
        add({ kind: "info", text: `Model: ${action.target}, for every agent from the next command on (a model set per agent in .mandrill/config.json still wins).` });
        return;
      }
      case "verbose": {
        const on = action.on ?? !verbose;
        switchVerbose(on);
        add({ kind: "info", text: on ? "Verbose on: every tool call and the commands behind the steps are shown." : "Verbose off: a line for each agent." });
        return;
      }
      case "help":
        add({ kind: "info", text: HELP });
        return;
      case "follow":
        setPinned(null);
        add({ kind: "info", text: "Showing the newest plan." });
        return;
      case "plans": {
        const all = loadPlans(paths);
        add({
          kind: "info",
          text: all.length
            ? all.map((p, i) => `${String(i + 1).padStart(3)}  ${planMark(p)} ${planTime(p.createdAt)}  ${`${p.passed}/${p.nodes}`.padEnd(5)} ${p.id}  ${p.goal.split("\n")[0]}`).join("\n")
            : "No plans yet.",
        });
        return;
      }
      case "open": {
        const all = loadPlans(paths);
        const n = Number(action.target);
        const found = Number.isInteger(n) && n >= 1 ? all[n - 1] : all.find((p) => p.id.startsWith(action.target));
        if (!found) add({ kind: "bad", text: `No plan ${action.target}; see /plans.` });
        else {
          setPinned(found.id);
          setGraphShown(true);
          add({ kind: "info", text: `Showing plan ${found.id}: ${found.goal.split("\n")[0]}. /follow shows the newest again.` });
        }
        return;
      }
      case "error":
        add({ kind: "bad", text: action.message });
        return;
    }
  };

  const recall = (step: -1 | 1) => {
    const h = history.current;
    if (historyAt.current === h.length) draft.current = editor.text; // keep what was being typed
    historyAt.current = Math.min(h.length, Math.max(0, historyAt.current + step));
    setEditor(at(historyAt.current === h.length ? draft.current : h[historyAt.current]!));
  };
  const page = Math.max(1, rows - 10);

  const settlePermit = (p: PermitState) => {
    const answer = answerOf(p);
    setPermit(null);
    child.current?.send?.({ type: "permission", id: p.id, answer } satisfies PermissionReply, () => {}); // it may be gone already
    const command = p.question.command.split("\n")[0]!;
    add({ kind: "info", text: answer.allow ? `Allowed${answer.remember ? ` from now on (${p.question.rules!.join(", ")})` : ""}: ${command}` : `Not allowed: ${command}${answer.note ? `\nInstead: ${answer.note}` : ""}` });
  };

  usePaste((text) => {
    if (permit) return setPermit((p) => p && { ...p, picked: choices(p.question).length - 1, note: p.note + text.replace(/\s+/g, " ") });
    if (search) setSearch((s) => s && { query: s.query + text.replace(/\s+/g, " "), back: 0 });
    else setEditor((s) => insert(s, text.replace(/\r\n?/g, "\n")));
  });

  useInput((ch, key) => {
    if (key.pageUp) return scrollBy.current(page);
    if (key.pageDown) return scrollBy.current(-page);
    if (permit) {
      if (key.ctrl && ch === "c") return void child.current?.kill("SIGINT");
      // Keys meant for the input when the question appeared must not answer it.
      if (Date.now() - permit.since < PERMIT_GUARD_MS) return;
      const no = choices(permit.question).length - 1;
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
      return setPermit((p) => p && { ...p, picked: no, note: p.note + ch.replace(/[\r\n]+/g, " ") });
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
          switchVerbose(!verbose);
          return openPanel("Config", { verbose: !verbose });
        }
        setPanel(null);
        setEditor(at("/model "));
      }
      return;
    }

    if (search) {
      const matches = searchHistory(history.current, search.query);
      if (key.ctrl && ch === "r") setSearch({ ...search, back: Math.min(search.back + 1, Math.max(0, matches.length - 1)) });
      else if (key.return || key.tab || key.rightArrow) {
        if (matches[search.back] !== undefined) setEditor(at(matches[search.back]!));
        setSearch(null);
      } else if (key.escape || (key.ctrl && (ch === "g" || ch === "c"))) setSearch(null);
      else if (key.backspace || key.delete) setSearch({ query: search.query.slice(0, -1), back: 0 });
      else if (ch && !key.ctrl && !key.meta) setSearch({ query: search.query + ch, back: 0 });
      return;
    }
    if (key.ctrl && ch === "r") return setSearch({ query: "", back: 0 });
    if (key.ctrl && ch === "o") return switchVerbose(!verbose);
    if (key.ctrl && ch === "g") return setGraphShown((g) => !g);

    if (key.ctrl && ch === "c") {
      if (editor.text) setEditor(EMPTY);
      else if (child.current) child.current.kill("SIGINT");
      else if (quitArmed) exit();
      else {
        setQuitArmed(true);
        setTimeout(() => setQuitArmed(false), CTRL_C_WINDOW_MS);
      }
      return;
    }
    const menu = [...answerMenu(asking(planning), editor.text), ...menuItems(editor.text, { plans, sessions, shownPlan: snap?.graph.id ?? null, session, model, models, files: mentionFiles() })];
    const picked = menu[Math.min(menuIdx, menu.length - 1)];
    const ghost = menu.length || editor.cursor !== editor.text.length ? "" : ghostFor(editor.text, history.current);
    if (key.tab) {
      if (key.shift) return;
      if (picked) setEditor(at(picked.complete));
      else if (ghost) setEditor(at(editor.text + ghost));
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
      if (child.current) child.current.kill("SIGINT");
      else if (editor.text) setEditor(at(""));
      else if (planning) {
        setPlanning(null);
        add({
          kind: "info",
          text:
            planning.stage === "following"
              ? "Done with this change. Commit it when it is right: !git commit -am \"…\""
              : planning.stage === "merging"
                ? `Kept mandrill/${planning.planId}. /merge merges it later.`
                : planning.stage === "approving"
                  ? `Not written; the draft stays. mandrill plan --save ${planning.draftId} writes it later.`
                : "Stopped. Anything made so far stays; describe a new goal or task.",
        });
      }
      return;
    }
    if ((key.upArrow || key.downArrow) && menu.length) {
      setMenuIdx((i) => (i + (key.upArrow ? menu.length - 1 : 1)) % menu.length);
      return;
    }
    if (key.upArrow || key.downArrow) {
      const moved = verticalMove(editor, key.upArrow);
      if (moved) setEditor(moved);
      else recall(key.upArrow ? -1 : 1);
      return;
    }
    const edited = edit(editor, ch, key);
    if (edited) return setEditor(edited);
    if (key.ctrl || key.meta || !ch) return;
    // Typed keys can arrive in one chunk ("/status\r"); a line break in it sends the line.
    const [first = "", ...more] = ch.split(/\r\n?|\n/);
    if (more.length) submit(insert(editor, first).text);
    else setEditor((s) => insert(s, first));
  });

  return (
    <View
      version={version}
      root={paths.root}
      model={model}
      verbose={verbose}
      snap={snap}
      phases={phases}
      planPhase={planPhase}
      crew={crew}
      plans={plans}
      sessions={sessions}
      session={session}
      models={models}
      following={pinned === null}
      graphShown={graphShown}
      fastDo={fastDo}
      entries={entries}
      editor={editor}
      planning={planning}
      search={search}
      history={history.current}
      files={mentionFiles()}
      panel={panel}
      permit={permit}
      latest={latest}
      scroll={scroll}
      menuIdx={menuIdx}
      isRepo={isRepo}
      busy={busy}
      quitArmed={quitArmed}
      now={now}
      frame={frame}
      width={columns}
      height={rows}
    />
  );
}

export async function runTui(props: LiveProps): Promise<void> {
  // Incremental: only changed lines are rewritten.
  await render(<Live {...props} />, { alternateScreen: true, incrementalRendering: true, exitOnCtrlC: false }).waitUntilExit();
}
