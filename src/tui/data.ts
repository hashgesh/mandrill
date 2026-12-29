import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileStamp, isStatePath, type MandrillPaths } from "../core/paths.js";
import { openPoints, type OpenPoint } from "../graph/open.js";
import type { Graph, GraphState } from "../graph/schema.js";
import { graphDir, loadGraph, loadState } from "../graph/store.js";
import { summarize } from "../graph/troop.js";

/**
 * What the TUI shows, looked at in .mandrill/ on every tick; a file is read again only when it changed. It only reads:
 * the run writes graph.json and state.json atomically, so a watcher never
 * sees a half-written file.
 */
export interface Snapshot {
  graph: Graph;
  state: GraphState | null;
  /** What a plan whose nodes all passed still leaves to look at. */
  open?: OpenPoint[];
}

export interface PlanRow {
  id: string;
  goal: string;
  createdAt: string;
  nodes: number;
  passed: number;
  failed: number;
  running: boolean;
  /** null: planned but never run. */
  done: boolean | null;
}

/** Tells whether a plan's files are still the ones read. Taken before reading, so a change meanwhile is seen next time. */
const planStamp = (paths: MandrillPaths, id: string) => ["graph.json", "state.json"].map((f) => fileStamp(path.join(graphDir(paths, id), f))).join("|");

/** The plan looked at last: the same object as long as its files are the same. */
let shown: { dir: string; stamp: string; snap: Snapshot } | null = null;
export function loadSnapshot(paths: MandrillPaths, planId: string): Snapshot {
  const dir = graphDir(paths, planId);
  const stamp = planStamp(paths, planId);
  if (shown?.dir !== dir || shown.stamp !== stamp) shown = { dir, stamp, snap: readSnapshot(paths, planId) };
  return shown.snap;
}
function readSnapshot(paths: MandrillPaths, planId: string): Snapshot {
  const graph = loadGraph(paths, planId);
  const state = loadState(paths, planId);
  return { graph, state, ...(state && summarize(state).done ? { open: openPoints(paths, graph, state) } : {}) };
}

const rows = new Map<string, { stamp: string; row: PlanRow }>();
let listed: PlanRow[] = [];
/** Plans, newest first; the same list as long as none changed. */
export function loadPlans(paths: MandrillPaths): PlanRow[] {
  if (!existsSync(paths.graphs)) return [];
  const plans = readdirSync(paths.graphs)
    .filter((id) => existsSync(path.join(graphDir(paths, id), "graph.json")))
    .map((id) => {
      const dir = graphDir(paths, id);
      const stamp = planStamp(paths, id);
      const known = rows.get(dir);
      if (known?.stamp === stamp) return known.row;
      const row = readPlan(paths, id);
      rows.set(dir, { stamp, row });
      return row;
    })
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || (a.id < b.id ? 1 : -1));
  if (plans.length !== listed.length || plans.some((p, i) => p !== listed[i])) listed = plans;
  return listed;
}
function readPlan(paths: MandrillPaths, id: string): PlanRow {
  const graph = loadGraph(paths, id);
  const state = loadState(paths, id);
  const sum = state ? summarize(state) : null;
  return {
    id,
    goal: graph.goal,
    createdAt: graph.createdAt,
    nodes: graph.nodes.length,
    passed: sum?.passed ?? 0,
    failed: (sum?.failed ?? 0) + (sum?.blocked ?? 0),
    running: state ? Object.values(state.nodes).some((n) => n.status === "running") : false,
    done: sum ? sum.done : null,
  };
}

/** ✔ done, ✘ something failed, ◐ partly done, · never run. */
export const planMark = (p: PlanRow): string => (p.done === null ? "·" : p.done ? "✔" : p.failed ? "✘" : "◐");

/** "11-18 13:21" from a plan's createdAt, such as 2026-11-18T13:21:02.579Z (UTC). */
export const planTime = (createdAt: string): string => `${createdAt.slice(5, 10)} ${createdAt.slice(11, 16)}`;

/** The repository's files (tracked, and untracked but not ignored; never Mandrill's own state), for "@" mentions; empty outside git. */
export function repoFiles(root: string): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").filter((f) => f && !isStatePath(f));
  } catch {
    return [];
  }
}

/**
 * A row as screen rows of at most `width`, broken at spaces where it can be; the rest hangs under the row's
 * own indent and list mark. shortcut: counts characters, so a row of double-width ones is still cut.
 */
export function wrapRow(row: string, width: number): string[] {
  if (row.length <= width || row.includes("\x1b")) return [row]; // colour codes must not be split
  const hang = /^\s*(?:(?:[-*•]|\d+\.) +)?/.exec(row)![0].length;
  const indent = " ".repeat(hang < width / 2 ? hang : 0);
  const rows: string[] = [];
  let rest = row;
  while (rest.length > width) {
    const lead = rows.length ? indent.length : hang;
    const space = rest.lastIndexOf(" ", width);
    const cut = space > lead ? space : width;
    rows.push(rest.slice(0, cut).trimEnd());
    rest = indent + rest.slice(cut).trimStart();
  }
  return rest.trim() ? [...rows, rest] : rows;
}

export const duration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
};

export const usd = (n: number): string => `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : 2)}`;
