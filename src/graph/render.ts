import { styleText } from "node:util";
import { waves, type Graph, type GraphState, type NodeStatus } from "./schema.js";
import { summarize } from "./troop.js";

type Paint = (style: Parameters<typeof styleText>[0], text: string) => string;
const painter = (color: boolean): Paint => (style, text) => (color ? styleText(style, text, { validateStream: false }) : text);

const MARK: Record<NodeStatus, string> = {
  pending: "·",
  running: "▶",
  passed: "✔",
  failed: "✘",
  blocked: "⊘",
  cancelled: "■",
};

const STYLE: Record<NodeStatus, Parameters<typeof styleText>[0]> = {
  pending: "gray",
  running: "cyan",
  passed: "green",
  failed: "red",
  blocked: "yellow",
  cancelled: "yellow",
};

export function renderPlan(graph: Graph, color = process.stdout.isTTY ?? false): string {
  const paint = painter(color);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lines = [paint("bold", `Plan ${graph.id}`), `Goal: ${graph.goal}`, "", graph.summary, ""];
  waves(graph.nodes).forEach((wave, i) => {
    lines.push(paint("bold", `Wave ${i + 1}${wave.length > 1 ? ` (${wave.length} in parallel)` : ""}`));
    for (const id of wave) {
      const n = byId.get(id);
      if (!n) continue;
      const deps = n.dependsOn.length ? paint("gray", ` ← ${n.dependsOn.join(", ")}`) : "";
      const kind = n.kind === "explore" ? paint("cyan", " (explore)") : "";
      lines.push(`  ${paint("bold", n.id)}${kind}${deps}`);
      lines.push(`    ${n.goal.split("\n").join("\n    ")}`);
      const gates = [
        n.gates.commands === null ? "default commands" : n.gates.commands.length ? n.gates.commands.join("; ") : "no commands",
        n.gates.review === null ? "default review" : n.gates.review ? "review" : "no review",
      ].join(", ");
      lines.push(
        paint("gray", n.kind === "explore" ? "    investigates, then adds the work nodes it finds are needed" : `    writes: ${n.writes.join(", ")} · gates: ${gates}`),
      );
    }
    lines.push("");
  });
  lines.push(paint("gray", `${graph.nodes.length} node(s) · planned with ${graph.model} · $${graph.costUsd.toFixed(4)}`));
  return lines.join("\n");
}

export function renderState(graph: Graph, state: GraphState, color = process.stdout.isTTY ?? false): string {
  const paint = painter(color);
  const width = Math.max(...graph.nodes.map((n) => n.id.length));
  const addedBy = new Map(graph.expansions.flatMap((e) => e.added.map((id) => [id, e.by] as const)));
  const lines = [paint("bold", `Plan ${graph.id}`) + paint("gray", ` · branch ${state.branch}`), `Goal: ${graph.goal}`, ""];
  for (const n of graph.nodes) {
    const s = state.nodes[n.id];
    if (!s) continue;
    const took =
      s.startedAt && s.finishedAt ? `  ${((Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 1000).toFixed(0).padStart(4)}s` : "";
    const head = `${MARK[s.status]} ${n.id.padEnd(width)}  ${s.status.padEnd(9)} $${s.costUsd.toFixed(4)}${took}`;
    const tail = s.commit ? `  ${s.commit.slice(0, 9)}` : s.reason ? `  ${s.reason}` : "";
    const origin = addedBy.has(n.id) ? paint("gray", `  (added by ${addedBy.get(n.id)})`) : "";
    lines.push(paint(STYLE[s.status], head) + tail + origin);
  }
  const sum = summarize(state);
  lines.push("");
  if (state.finalReview) {
    const fr = state.finalReview;
    lines.push(
      fr.passed
        ? paint("green", `Final review: passed${fr.reportPath ? ` (${fr.reportPath})` : ""}`)
        : paint("red", `Final review: failed${fr.findings ? ` (${fr.findings} blocking finding(s))` : ""}${fr.error ? `: ${fr.error}` : ""}`),
    );
  }
  lines.push(
    `${sum.passed}/${graph.nodes.length} passed` +
      (sum.failed ? `, ${sum.failed} failed` : "") +
      (sum.blocked ? `, ${sum.blocked} blocked` : "") +
      (sum.cancelled ? `, ${sum.cancelled} cancelled` : "") +
      (sum.pending ? `, ${sum.pending} not run` : "") +
      ` · total $${(sum.costUsd + graph.costUsd).toFixed(4)} (incl. planning)`,
  );
  lines.push(
    sum.done && state.finalReview?.passed !== false
      ? paint("green", `Done. Review and merge: git log ${state.baseCommit.slice(0, 9)}..${state.branch} && git merge ${state.branch}`)
      : paint("yellow", `Not finished. Fix what failed (see each node's run record), then: mandrill run ${graph.id}`),
  );
  return lines.join("\n");
}
