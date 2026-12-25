import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { Box, render, Text, useAnimation, useApp, useInput, usePaste, useStdin, useWindowSize } from "ink";
import { useEffect, useRef, useState, type ReactNode } from "react";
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
  menuItems,
  MODE_HELP,
  MODE_LABEL,
  MODES,
  atToken,
  ghostFor,
  parseInput,
  withAnswers,
  type AskedQuestion,
  type MenuItem,
  type Mode,
  type ModelChoice,
} from "./commands.js";
import { duration, loadPlans, loadSnapshot, planMark, planTime, repoFiles, usd, type PlanRow, type Snapshot, wrapRow } from "./data.js";
import { at, edit, EMPTY, insert, verticalMove, type EditorState } from "./editor.js";
import { Banner, bannerRows, gradient } from "./banner.js";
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

const TICK_MS = 1000;
const MODE_COLOR: Record<Mode, string> = { plan: "cyan", do: "magenta", review: "yellow" };
const SHELL_COLOR = "#ff6ac1";
const RUN_COLOR = "green";
const MAX_SUGGESTIONS = 8;
const CTRL_C_WINDOW_MS = 2000;
const WHEEL_LINES = 3;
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
  /** The folder the TUI works in, shown in the banner. */
  root: string;
  model: string;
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
  mode: Mode;
  planning: Planning;
  search: Search | null;
  history: string[];
  /** The repository's files, for "@" mentions; empty unless one is being typed. */
  files: string[];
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
        <Text key={i} color={s.color} bold={s.bold}>
          {s.text}
        </Text>
      ))}
    </Text>
  );
}

/** Open points as at most `room` rows; whole points only, the last row counting those left out. */
export function openLines(open: OpenPoint[], width: number, room: number): string[] {
  const points = open.map((o) => wrapRow(`- [${o.from}] ${o.text.split(/\s+/).join(" ").trim()}`, width));
  if (points.flat().length <= room) return points.flat();
  const rows: string[] = [];
  let shown = 0;
  while (rows.length + points[shown]!.length < room) rows.push(...points[shown++]!);
  return room > 0 ? [...rows, `${shown ? "…" : ""}${open.length - shown} ${shown ? "more" : "point(s)"}: /status`] : [];
}

/** The live graph (of a plan, or of a fast-do change's steps) in place of the conversation; the running node is kept in view. */
function PlanPanel(p: { snap: Snapshot | null; phases: Record<string, string>; planPhase: string | null; following: boolean; reviewing: boolean; now: number; frame: number; width: number; height: number }) {
  const head = !p.snap
    ? " ◇ Plan "
    : p.snap.graph.id === FAST_DO_ID
      ? " ◇ fast-do "
      : ` ◇ ${p.snap.graph.id}${p.following ? "" : " (pinned)"}${p.reviewing ? " · reviewing" : ""} `;
  const hint = " ctrl+g conversation ─";
  if (!p.snap) {
    return (
      <Box flexDirection="column" width={p.width} height={p.height}>
        <Text color="gray">╭─{head}{"─".repeat(Math.max(0, p.width - 3 - head.length - hint.length))}{hint}╮</Text>
        <Box flexDirection="column" flexGrow={1} borderStyle="round" borderTop={false} borderColor="gray" paddingX={1}>
          <Text color="gray">No plan yet.</Text>
          <Text color="gray">Describe a goal in plan mode; its graph shows here and follows the run live.</Text>
        </Box>
      </Box>
    );
  }
  const { graph, state } = p.snap;
  const sum = state ? summarize(state) : null;
  const running = state ? Object.values(state.nodes).filter((n) => n.status === "running").length : 0;
  const progress = sum
    ? [`${sum.passed}/${graph.nodes.length} passed`, running && `${running} running`, sum.failed && `${sum.failed} failed`, sum.blocked && `${sum.blocked} blocked`]
        .filter(Boolean)
        .join(" · ")
    : `${graph.nodes.length} nodes · not run yet`;
  const review = state?.finalReview ? (state.finalReview.passed ? " · final review passed" : " · final review failed") : "";
  const color = running || p.planPhase ? "cyan" : sum?.failed ? "red" : sum?.done ? "green" : "gray";
  const view = graphLines(graph, state, p.now, p.frame, p.phases, p.width - 4);
  const room = Math.max(1, p.height - 2 - 4 - (p.planPhase ? 1 : 0)); // borders, goal (2) + progress + gap, phase
  // Below the graph, in the rows it leaves free (less a gap and the title): what the run left to look at.
  const openRows = openLines(p.planPhase ? [] : (p.snap.open ?? []), p.width - 4, room - view.lines.length - 2);
  const start = Math.min(Math.max(0, view.focusRow - Math.floor(room / 4)), Math.max(0, view.lines.length - room));
  return (
    <Box flexDirection="column" width={p.width} height={p.height}>
      <Text>
        <Text color={color}>╭─</Text>
        <Text color="cyan" bold>
          {head}
        </Text>
        <Text color={color}>{"─".repeat(Math.max(0, p.width - 3 - head.length - hint.length))}</Text>
        <Text color="gray">{hint.slice(0, -1)}</Text>
        <Text color={color}>─╮</Text>
      </Text>
      <Box flexDirection="column" flexGrow={1} borderStyle="round" borderTop={false} borderColor={color} paddingX={1} overflow="hidden">
        <Box height={2} overflow="hidden">
          <Text bold wrap="wrap">
            {graph.goal.split("\n")[0]}
          </Text>
        </Box>
        <Text wrap="truncate-end">
          <Text color={sum?.failed ? "red" : sum?.done ? "green" : "white"}>{progress}</Text>
          <Text color="gray">
            {review} · {usd((sum?.costUsd ?? 0) + graph.costUsd)}
          </Text>
        </Text>
        <Text> </Text>
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          {start > 0 && <Text color="gray">↑ {start} more row(s)</Text>}
          {view.lines.slice(start + (start > 0 ? 1 : 0), start + room).map((segs, i) => (
            <Segments key={i} segs={segs} />
          ))}
        </Box>
        {openRows.length > 0 && (
          <Box flexDirection="column" flexShrink={0}>
            <Text color="yellow">Not blocking, worth a look:</Text>
            {openRows.map((row, i) => (
              <Text key={i} color="gray" wrap="truncate-end">
                {row}
              </Text>
            ))}
          </Box>
        )}
        {p.planPhase && (
          <Text color="cyan" wrap="truncate-end">
            {SPINNER[p.frame % SPINNER.length]} {p.planPhase}
          </Text>
        )}
      </Box>
    </Box>
  );
}

/** Transcript entries as screen lines, Claude Code style: ● a step, ⎿ before its first output line. */
function transcriptLines(entries: Entry[], width: number): ReactNode[] {
  const lines: ReactNode[] = [];
  let underStep = false;
  let firstOutput = false;
  entries.forEach((e, i) => {
    // Long rows wrap beside their mark; an agent's tool call stays one row, so results stand out.
    const room = Math.max(20, width - (e.kind === "user" || e.kind === "ask" || e.kind === "step" ? 2 : 5));
    const rows = e.text.split("\n").flatMap((row) => (/ › /.test(row) ? [row] : wrapRow(row, room)));
    rows.forEach((row, j) => {
      const key = `${i}-${j}`;
      if (e.kind === "user") {
        if (j === 0) lines.push(<Text key={`${key}-gap`}> </Text>);
        lines.push(
          <Text key={key} wrap="truncate-end">
            <Text color={e.shell ? SHELL_COLOR : "gray"}>{j === 0 ? (e.shell ? "! " : "> ") : "  "}</Text>
            {row}
            {j === 0 && e.mode && <Text color={MODE_COLOR[e.mode]}> ({MODE_LABEL[e.mode]})</Text>}
          </Text>,
        );
        underStep = false;
      } else if (e.kind === "ask") {
        if (j === 0) lines.push(<Text key={`${key}-gap`}> </Text>);
        lines.push(
          <Text key={key} wrap="truncate-end">
            <Text color="cyan" bold>
              {j === 0 ? "? " : "  "}
            </Text>
            <Text bold>{row}</Text>
          </Text>,
        );
        underStep = false;
      } else if (e.kind === "step") {
        lines.push(
          <Text key={key} wrap="truncate-end">
            <Text color="cyan">{j === 0 ? "● " : "  "}</Text>
            <Text bold>{row}</Text>
          </Text>,
        );
        underStep = true;
        firstOutput = true;
      } else {
        const lead = firstOutput ? "  ⎿  " : "     ";
        firstOutput = false;
        // An agent's tool call ("Capuchin › Edit src/a.ts") is muted, so results stand out.
        const color = e.kind === "ok" ? "green" : e.kind === "bad" ? "red" : e.kind === "info" || / › /.test(row) ? "gray" : undefined;
        lines.push(
          <Text key={key} wrap="truncate-end">
            <Text color="gray">{e.kind === "info" && !underStep ? "" : lead}</Text>
            <Text color={color}>{row}</Text>
          </Text>,
        );
        if (e.kind === "ok" || e.kind === "bad") underStep = false;
      }
    });
  });
  return lines;
}

function placeholder(mode: Mode, planning: Planning): string {
  if (planning?.stage === "answering") return asking(planning)?.options.length ? "pick an answer below (↑↓ enter), type your own, or - to let it decide" : "type your answer, or - to let it decide";
  if (planning?.stage === "reviewing" && mode === "plan") return "say what to change in the plan, or /run to execute it";
  if (planning?.stage === "following" && mode === "do") return "say what to change next, or esc when it is done";
  if (planning?.stage === "merging") return "pick below (↑↓ enter), or type y or n";
  if (planning?.stage === "confirming") return "pick below, or say what Silverback got wrong";
  if (planning?.stage === "approving") return "pick below, or say what to change in the plan";
  return MODE_HELP[mode];
}

/** The prompt, Claude Code style: a rounded box in the mode's colour, a block cursor, lines after the first indented. */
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
              {i === 0 ? (shell ? "! " : "> ") : "  "}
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
    <Box flexDirection="column" paddingLeft={2}>
      {items.slice(start, start + MAX_SUGGESTIONS).map((it, i) => {
        const on = start + i === selected;
        return (
          <Text key={it.key} wrap="truncate-end">
            <Text color={on ? "cyan" : undefined} bold={on}>
              {it.label.padEnd(width)}
            </Text>
            <Text color={on ? "cyan" : "gray"}>{it.detail}</Text>
          </Text>
        );
      })}
    </Box>
  );
}

function StatusLine(p: { mode: Mode; planning: Planning; executing: boolean; shell: boolean; model: string; busy: Busy | null; quitArmed: boolean; graphHint: boolean; now: number; frame: number; width: number }) {
  const left = p.quitArmed ? (
    <Text color="yellow">Press ctrl+c again to exit</Text>
  ) : p.executing ? (
    <Text>
      <Text color={RUN_COLOR} bold>
        ▶ executing plan
      </Text>
      <Text color="gray"> (esc to stop)</Text>
    </Text>
  ) : p.shell ? (
    <Text>
      <Text color={SHELL_COLOR} bold>
        ! shell mode
      </Text>
      <Text color="gray"> (runs in the repository)</Text>
    </Text>
  ) : (
    <Text>
      <Text color={MODE_COLOR[p.mode]} bold>
        ⏵⏵ {MODE_LABEL[p.mode]} mode
      </Text>
      <Text color="gray">
        {p.planning?.stage === "answering"
          ? ` · answering questions (${p.planning.answers.length + 1}/${p.planning.questions.length}; esc to stop)`
          : p.planning?.stage === "reviewing" && p.mode === "plan"
            ? " · reviewing the plan: type changes, /run to execute (esc to stop)"
            : p.planning?.stage === "following" && p.mode === "do"
              ? " · type changes to continue this change (esc when done)"
              : p.planning?.stage === "confirming"
                ? " · the brief: plan it? (esc to stop)"
                : p.planning?.stage === "approving"
                  ? " · the plan is reviewed: write it? (esc keeps the draft)"
                  : p.planning?.stage === "merging"
                ? " · the plan is done: merge it? (esc keeps the branch)"
                : " (shift+tab to cycle)"}
      </Text>
    </Text>
  );
  // One line always: the left side is cut before the model name wraps (a second line would push the screen out).
  return (
    <Box justifyContent="space-between" width={p.width} paddingX={1} height={1}>
      <Box flexShrink={1} overflow="hidden">
        <Text wrap="truncate-end">
        {left}
        {p.busy && !p.executing && (
          <Text>
            <Text color="cyan">
              {"   "}
              {SPINNER[p.frame % SPINNER.length]} {p.busy.label}
            </Text>
            <Text color="gray">
              {" "}
              {duration(p.now - p.busy.since)} · esc to interrupt
            </Text>
          </Text>
        )}
        {p.executing && p.busy && <Text color="gray"> {duration(p.now - p.busy.since)}</Text>}
        {p.graphHint && <Text color="gray"> · ctrl+g graph</Text>}
        </Text>
      </Box>
      <Box flexShrink={0} paddingLeft={1}>
        <Text color="gray">{p.model}</Text>
      </Box>
    </Box>
  );
}

/** The agents at work now, above the input in every mode, each with a spinner. */
function CrewBar({ active, frame, width }: { active: string[]; frame: number; width: number }) {
  // The row stays when nobody works, so the input does not jump when an agent starts.
  return (
    <Box width={width} paddingX={1} height={1} overflow="hidden">
      <Text wrap="truncate-end" bold>
        {[...AGENTS.filter((a) => active.includes(a)), ...new Set(active.filter((a) => !AGENTS.includes(a)))].map((a, i) => (
          <Text key={a}>
            {i > 0 ? "   " : ""}
            <Text color={gradient(0, stopsOf(a))}>{SPINNER[frame % SPINNER.length]} </Text>
            {/* The name in its own gradient, letter by letter. */}
            {[...a].map((ch, j) => (
              <Text key={j} color={gradient(j / Math.max(1, a.length - 1), stopsOf(a))}>
                {ch}
              </Text>
            ))}
          </Text>
        ))}
      </Text>
    </Box>
  );
}

export function View(p: ViewProps) {
  const menu = p.search
    ? []
    : [...answerMenu(asking(p.planning), p.editor.text), ...menuItems(p.editor.text, { plans: p.plans, sessions: p.sessions, shownPlan: p.snap?.graph.id ?? null, session: p.session, model: p.model, models: p.models, files: p.files })];
  const ghost = menu.length || p.search || p.editor.cursor !== p.editor.text.length ? "" : ghostFor(p.editor.text, p.history);
  const sugg = Math.min(MAX_SUGGESTIONS, menu.length);
  const inputRows = (p.search ? 1 : p.editor.text.split("\n").length) + 2;
  const top = bannerRows(p.width, p.height, p.isRepo);
  const body = p.height - top;
  const fixed = 1 + inputRows + 1 + sugg; // crew bar, input box, status line, menu
  const rows = Math.max(1, body - fixed);
  const all = transcriptLines(p.entries, p.width);
  const scroll = Math.min(p.scroll, Math.max(0, all.length - rows));
  // When scrolled up, the last row says how much is below.
  const shown = scroll > 0 ? all.slice(all.length - scroll - rows + 1, all.length - scroll) : all.slice(-rows);
  const executing = p.busy?.label === "run";
  const color = executing ? RUN_COLOR : MODE_COLOR[p.mode];
  // While a fast-do change is at work the graph is its steps; otherwise the plan shown.
  const graphSnap = p.fastDo && p.busy ? doSnapshot(p.fastDo.task, p.fastDo.steps) : p.snap;
  const graphOn = p.graphShown && graphSnap !== null;
  const reviewing = p.planning?.stage === "reviewing";
  // At work: who the running command's output names, and who each running plan node or fast-do step names.
  const atWork = p.busy ? [...p.crew, ...activeAgents(p.phases), ...(p.planPhase ? activeAgents({ "": p.planPhase }) : [])] : [];
  return (
    <Box flexDirection="column" width={p.width} height={p.height}>
      <Banner version={p.version} root={p.root} isRepo={p.isRepo} width={p.width} height={p.height} />
      <Box flexDirection="column" width={p.width} height={body}>
        {graphOn ? (
          <PlanPanel
            snap={graphSnap}
            phases={p.fastDo && p.busy ? { "": p.fastDo.steps.at(-1)?.text ?? "" } : p.phases}
            planPhase={p.fastDo ? null : p.planPhase}
            following={p.following}
            reviewing={reviewing}
            now={p.now}
            frame={p.frame}
            width={p.width}
            height={rows}
          />
        ) : (
          <Box flexDirection="column" height={rows} justifyContent="flex-end" overflow="hidden">
            {shown.length ? shown : <Text color="gray">{p.snap ? "Type a goal, or / for commands." : "No plans yet. Describe a goal below and press enter to plan it."}</Text>}
            {scroll > 0 && (
              <Text color="yellow">
                ↓ {scroll} more line(s) below · PgDn or the wheel to go down
              </Text>
            )}
          </Box>
        )}
        <CrewBar active={atWork} frame={p.frame} width={p.width} />
        <InputBox editor={p.editor} ghost={ghost} color={color} hintText={placeholder(p.mode, p.planning)} search={p.search} history={p.history} width={p.width} />
        {sugg > 0 && <Suggestions items={menu} selected={p.menuIdx} />}
        <StatusLine
          mode={p.mode}
          planning={p.planning}
          executing={executing}
          shell={p.editor.text.startsWith("!")}
          model={p.model}
          busy={p.busy}
          quitArmed={p.quitArmed}
          graphHint={!graphOn && graphSnap !== null && (executing || (p.fastDo !== null && p.busy !== null) || reviewing)}
          now={p.now}
          frame={p.frame}
          width={p.width}
        />
      </Box>
    </Box>
  );
}

const HELP = [
  "Type a goal and press enter: the mode decides what happens (shift+tab to cycle).",
  ...MODES.map((m) => `  ${m.padEnd(8)}${MODE_HELP[m]}`),
  "Planning is a conversation: Silverback asks what it needs, one question at a time, plans, then revises the plan as you say until you /run it.",
  "fast-do is one change without a plan: Silverback asks if something is open, Capuchin makes it, and you keep changing it with follow-ups.",
  "Commands:",
  ...COMMANDS.map((c) => `  /${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(18)}${c.description}`),
  "  !<command>          run a shell command in the repository, e.g. !git status",
  "/run, /open, /resume and /model list what to pick from; type to narrow the list.",
  "Editing: ←→ move · alt+b/f by word · ctrl+a/e line start/end · ctrl+w/u/k delete · \\ then enter or alt+enter for a new line",
  "Keys: ↑↓ history · ctrl+g graph or conversation · ctrl+r search history · PgUp/PgDn or the wheel scroll (shift+drag selects) · esc interrupt · ctrl+c clear, twice to quit",
  "Start with mandrill -c to continue the last conversation.",
].join("\n");

export interface LiveProps {
  paths: MandrillPaths;
  version: string;
  model: string;
  initialPlan?: string;
  /** Continue the most recent session (mandrill -c). */
  continueLast?: boolean;
}

function Live({ paths, version, model: configModel, initialPlan, continueLast }: LiveProps) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const dir = sessionsDir(paths.root);
  const [model, setModel] = useState(() => loadSettings(dir).model ?? configModel);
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
  const [mode, setMode] = useState<Mode>("plan");
  const [planning, setPlanning] = useState<Planning>(null);
  const [search, setSearch] = useState<Search | null>(null);
  const [scroll, setScroll] = useState(0);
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
  // The wheel: Ink drops mouse sequences before any handler sees them, so read the same chunks it reads.
  // With Ink's 'readable' listener in charge of the flow, a 'data' listener only sees what Ink's read() returns.
  const { stdin } = useStdin();
  useEffect(() => {
    const onData = (chunk: Buffer | string) => {
      for (const m of String(chunk).matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)) {
        const button = Number(m[1]);
        if (button & 64) setScroll((s) => Math.max(0, s + (button & 1 ? -WHEEL_LINES : WHEEL_LINES)));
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
  const runProcess = (label: string, busyLabel: string, command: string, args: string[], then?: (code: number | null, stdout: string) => void, echoStdout = true, lead: string[] = []) => {
    if (child.current) {
      add({ kind: "info", text: "Busy with the last command; esc interrupts it." });
      return;
    }
    const started = Date.now();
    add({ kind: "step", text: label });
    setBusy({ label: busyLabel, since: started });
    setCrew(lead);
    if (busyLabel === "run") setGraphShown(true); // a plan at work shows its graph
    setNow(started);
    setScroll(0);
    const proc = spawn(command, args, { cwd: paths.root, env: { ...process.env, NO_COLOR: "1", [MODEL_ENV]: model } });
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
      setBusy(null);
      setCrew([]);
      files.current = null;
      setPhases({});
      setPlanPhase(null);
      if (busyLabel === "run") setGraphShown(false); // back to the conversation, where the result is
      const took = duration(Date.now() - started);
      add(
        code === 0
          ? { kind: "ok", text: `done in ${took}` }
          : { kind: "bad", text: signal || code === 130 ? `interrupted after ${took}` : `exited with ${code} after ${took}` },
      );
      then?.(code, stdout);
    });
    proc.on("error", (err) => add({ kind: "bad", text: err.message }));
  };

  // The CLI itself, as this process was started (node + its flags + cli.js); the crew bar shows the agent it starts with.
  const AT_WORK: Record<string, string> = { plan: "planning", review: "reviewing", index: "indexing", do: "working" };
  const LEAD: Record<string, string> = { plan: "Silverback", review: "Howler", index: "Tarsier", do: "Capuchin" };
  const runCli = (args: string[], then?: (code: number | null, stdout: string) => void, echoStdout = true) =>
    runProcess(
      `mandrill ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a.length > 60 ? `${a.slice(0, 57)}…` : a) : a)).join(" ")}`,
      args.includes("--questions") ? "interviewing" : args.includes("--save") ? "writing the plan" : (AT_WORK[args[0]!] ?? args[0]!),
      process.execPath,
      [...process.execArgv, process.argv[1]!, ...args],
      then,
      echoStdout,
      args.includes("--questions") ? ["Silverback"] : args.includes("--save") || !LEAD[args[0]!] ? [] : [LEAD[args[0]!]!],
    );

  // Interactive planning: questions in rounds, a brief to approve, a reviewed draft to write, then revisions until /run.
  const reviewPlan = (id: string) => (code: number | null) => {
    if (code !== 0) return;
    setPinned(null);
    setPlanning({ stage: "reviewing", planId: id });
    setGraphShown(true);
    add({ kind: "info", text: "Review the plan (ctrl+g switches between its graph and this conversation). Type what to change and Silverback revises it; /run executes it; esc stops planning." });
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
    add({ kind: "out", text: renderPlanMarkdown(graph) });
    const verdict = !graph.review
      ? "The plan was not reviewed."
      : graph.review.approved
        ? `Orangutan and Baboon approved the plan (${graph.review.rounds} round(s)).`
        : `Orangutan and Baboon did not approve it after ${graph.review.rounds} round(s); their last findings are under Plan review.`;
    setPlanning({ stage: "approving", draftId: graph.id });
    add({ kind: "ask", text: `${verdict} Write it as plan ${graph.id}?` });
  };
  const draftPlan = (goal: string) => runCli(["plan", "--json", goal], offerDraft, false);
  // fast-do: one change; afterwards follow-ups keep changing it (its result is uncommitted, so --allow-dirty).
  const doTask = (task: string, followUp = false) => {
    if (!child.current) {
      setFastDo({ task, steps: [] }); // its steps show as a graph while it works
      setGraphShown(true);
    }
    runCli(["do", ...(followUp ? ["--allow-dirty"] : []), task], (code) => {
      setFastDo(null);
      setGraphShown(false);
      if (code !== 0 && code !== 1) return setPlanning(null); // 1: a gate failed, the change is still there to follow up
      setPlanning({ stage: "following", task });
      add({ kind: "info", text: "The change is in your working tree, uncommitted (!git diff shows it). Type what to change next and Capuchin goes on; esc when it is done." });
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
      [work, "--questions", "--json", goal],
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
    const action = parseInput(text, mode, snap?.graph.id ?? null);
    if (!action) return;
    const shell = action.kind === "shell";
    add({ kind: "user", text: shell ? text.trim().slice(1).trim() : text, ...(shell || text.startsWith("/") ? {} : { mode }), ...(shell ? { shell } : {}) });
    // Plain text answers Silverback, revises the plan under review (plan mode), or follows up a fast-do change.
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
        return runCli(["plan", "--revise", planning.draftId, "--json", text.trim()], offerDraft, false);
      }
      if (planning.stage === "merging") {
        setPlanning(null);
        if (YES.test(text)) return runCli(["merge", planning.planId]);
        return add({ kind: "info", text: `Kept mandrill/${planning.planId}. /merge merges it later.` });
      }
      if (planning.stage === "reviewing" && mode === "plan") return runCli(["plan", "--revise", planning.planId, "--json", text.trim()], offerDraft, false);
      if (planning.stage === "following" && mode === "do") {
        const task = `${planning.task}\n\nThen, after looking at the result, the user asked: ${text.trim()}`;
        return doTask(task, true);
      }
    }
    switch (action.kind) {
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
          setPlanning(null); // planning is over; the screen shows the run
          runCli(action.args, () => offerMerge(action.args.at(-1)!));
          return;
        }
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

  usePaste((text) => {
    if (search) setSearch((s) => s && { query: s.query + text.replace(/\s+/g, " "), back: 0 });
    else setEditor((s) => insert(s, text.replace(/\r\n?/g, "\n")));
  });

  useInput((ch, key) => {
    if (key.pageUp) return setScroll((s) => s + page);
    if (key.pageDown) return setScroll((s) => Math.max(0, s - page));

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
    if (key.tab && key.shift) {
      setMode((m) => MODES[(MODES.indexOf(m as (typeof MODES)[number]) + 1) % MODES.length]!);
      return;
    }
    const menu = [...answerMenu(asking(planning), editor.text), ...menuItems(editor.text, { plans, sessions, shownPlan: snap?.graph.id ?? null, session, model, models, files: mentionFiles() })];
    const picked = menu[Math.min(menuIdx, menu.length - 1)];
    const ghost = menu.length || editor.cursor !== editor.text.length ? "" : ghostFor(editor.text, history.current);
    if (key.tab) {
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
      mode={mode}
      planning={planning}
      search={search}
      history={history.current}
      files={mentionFiles()}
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
