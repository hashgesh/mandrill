import { execFileSync } from "node:child_process";
import { isStatePath, type MandrillPaths } from "../core/paths.js";
import type { Graph, GraphState } from "../graph/schema.js";
import { listGraphs, loadGraph, loadState } from "../graph/store.js";
import { summarize } from "../graph/troop.js";

/**
 * What the TUI shows, read fresh from .mandrill/ on every tick. It only reads:
 * the run writes graph.json and state.json atomically, so a watcher never
 * sees a half-written file.
 */
export interface Snapshot {
  graph: Graph;
  state: GraphState | null;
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

export function loadSnapshot(paths: MandrillPaths, planId: string): Snapshot {
  return { graph: loadGraph(paths, planId), state: loadState(paths, planId) };
}

/** Plans, newest first. */
export function loadPlans(paths: MandrillPaths): PlanRow[] {
  return listGraphs(paths).map((id) => {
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
  });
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

export const duration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
};

export const usd = (n: number): string => `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : 2)}`;
