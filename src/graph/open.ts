import { readFileSync } from "node:fs";
import path from "node:path";
import type { MandrillPaths } from "../core/paths.js";
import type { ReviewReport } from "../review/review.js";
import { nodeRecords } from "./kept.js";
import type { Graph, GraphState } from "./schema.js";

/**
 * What a run that passed still leaves to look at: what the agents noted, and review
 * findings below the failing severity. "Passed" only means no gate objected.
 */
export interface OpenPoint {
  from: string;
  text: string;
}

/** The notes of each passed node's last try, repairs included. */
export const agentNotes = (paths: MandrillPaths, graph: Graph, state: GraphState): OpenPoint[] =>
  graph.nodes
    .filter((n) => state.nodes[n.id]?.status === "passed")
    .flatMap((n) => (nodeRecords(paths, graph.id, n.id).at(-1)?.attempts ?? []).flatMap((a) => (a.notes ? [{ from: n.id, text: a.notes }] : [])));

/** The notes, and the final review's findings that did not block; the nodes' own reviews' when there was no final one. */
export function openPoints(paths: MandrillPaths, graph: Graph, state: GraphState): OpenPoint[] {
  const reports = state.finalReview
    ? [state.finalReview.reportPath]
    : graph.nodes.flatMap((n) => nodeRecords(paths, graph.id, n.id).at(-1)?.attempts.at(-1)?.gates.flatMap((g) => (g.type === "review" ? [g.reportPath] : [])) ?? []);
  const findings = reports.flatMap((file) => {
    if (!file) return [];
    try {
      const report = JSON.parse(readFileSync(path.join(paths.root, file), "utf8")) as ReviewReport;
      const blocking = new Set(report.gate.blocking.map((f) => `${f.file}:${f.title}`));
      return report.findings
        .filter((f) => !blocking.has(`${f.file}:${f.title}`))
        .map((f) => ({ from: `Howler, ${f.severity}`, text: `${f.file}${f.line === null ? "" : `:${f.line}`} ${f.title}` }));
    } catch {
      return []; // reviews are generated state and may be gone
    }
  });
  return [...findings, ...agentNotes(paths, graph, state)];
}
