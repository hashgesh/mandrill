import { readFileSync } from "node:fs";
import path from "node:path";
import type { MandrillPaths } from "../core/paths.js";
import type { ReviewReport } from "../review/review.js";
import type { Finding } from "../review/findings.js";
import type { RunRecord } from "../work/run.js";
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

/** A saved review. `blocking`: what the gate held against the node, which leaves out files it may not write; the report's own when absent. */
interface SavedReview {
  file: string | null;
  blocking?: Finding[];
}

/** The reviews of a run's last attempt. */
const lastReviews = (record: RunRecord | undefined): SavedReview[] =>
  record?.attempts.at(-1)?.gates.flatMap((g) => (g.type === "review" ? [{ file: g.reportPath, blocking: g.blocking }] : [])) ?? [];

/** The findings of these reviews that did not block. */
function reviewPoints(paths: MandrillPaths, reviews: SavedReview[]): OpenPoint[] {
  return reviews.flatMap(({ file, blocking: held }) => {
    if (!file) return [];
    try {
      const report = JSON.parse(readFileSync(path.join(paths.root, file), "utf8")) as ReviewReport;
      const blocking = new Set((held ?? report.gate.blocking).map((f) => `${f.file}:${f.title}`));
      return report.findings
        .filter((f) => !blocking.has(`${f.file}:${f.title}`))
        .map((f) => ({ from: `Howler, ${f.severity}`, text: `${f.file}${f.line === null ? "" : `:${f.line}`} ${f.title}` }));
    } catch {
      return []; // reviews are generated state and may be gone
    }
  });
}

/** The notes, and the final review's findings that did not block; the nodes' own reviews' when there was no final one. */
export function openPoints(paths: MandrillPaths, graph: Graph, state: GraphState): OpenPoint[] {
  const reviews = state.finalReview ? [{ file: state.finalReview.reportPath }] : graph.nodes.flatMap((n) => lastReviews(nodeRecords(paths, graph.id, n.id).at(-1)));
  return [...reviewPoints(paths, reviews), ...agentNotes(paths, graph, state)];
}

/** What a passed `mandrill do` leaves open: its last review's findings. The agents' notes are already in its output. */
export const runPoints = (paths: MandrillPaths, record: RunRecord): OpenPoint[] =>
  record.status === "passed" ? reviewPoints(paths, lastReviews(record)) : [];

/** The open points as output lines under their title; none when there are none. */
export const openPointLines = (open: OpenPoint[], title: (text: string) => string): string[] =>
  open.length ? [title("Not blocking, worth a look:"), ...open.map((o) => `  - [${o.from}] ${o.text.split("\n").filter((l) => l.trim()).join("\n    ")}`), ""] : [];
