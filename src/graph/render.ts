import { styleText } from "node:util";
import { agentFor } from "./crew.js";
import { openPointLines, type OpenPoint } from "./open.js";
import { waves, type Graph, type GraphState, type NodeStatus } from "./schema.js";
import { summarize } from "./troop.js";

type Paint = (style: Parameters<typeof styleText>[0], text: string) => string;
const painter = (color: boolean): Paint => (style, text) => (color ? styleText(style, text, { validateStream: false }) : text);

export const MARK: Record<NodeStatus, string> = {
  pending: "·",
  running: "▶",
  passed: "✔",
  failed: "✘",
  blocked: "⊘",
  cancelled: "■",
};

export const STYLE: Record<NodeStatus, "gray" | "cyan" | "green" | "red" | "yellow"> = {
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
        paint("gray", n.kind === "explore" ? "    investigates, then adds the work nodes it finds are needed" : `    writes: ${n.writes.join(", ")} · gates: ${gates}${graph.crew ? ` · agent: ${agentFor(graph, id)?.name ?? "Capuchin"}` : ""}`),
      );
    }
    lines.push("");
  });
  if (graph.crew) {
    lines.push(paint("bold", "Crew"));
    for (const a of graph.crew.agents) lines.push(`  ${paint("bold", a.name)} ${paint("gray", `(${[a.model, a.effort].filter(Boolean).join(", ")})`)} ${a.specialty}`);
    lines.push("");
  }
  if (graph.risks?.length) lines.push(paint("bold", "Risks"), ...graph.risks.map((r) => `  - ${r}`), "");
  lines.push(paint("gray", `${graph.nodes.length} node(s) · planned with ${graph.model} · $${graph.costUsd.toFixed(4)}`));
  return lines.join("\n");
}

/** The plan as Markdown, for the person who approves it and for the plan file beside graph.json. */
export function renderPlanMarkdown(graph: Graph): string {
  const list = (items: string[] | undefined) => (items?.length ? items.map((i) => `- ${i}`) : ["- (none)"]);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lines = [`# ${graph.id}`, "", `> ${graph.goal.split("\n").join("\n> ")}`, "", "## TL;DR", "", graph.summary, ""];
  if (graph.decisions?.length) lines.push("**Decisions made for you**", "", ...list(graph.decisions), "");
  lines.push("## Scope", "", "### Delivers", "", ...list(graph.scope), "", "### Must not", "", ...list(graph.mustNot), "");
  lines.push("## Tasks", "");
  let n = 0;
  waves(graph.nodes).forEach((wave, w) => {
    lines.push(`### Wave ${w + 1}${wave.length > 1 ? ` (${wave.length} in parallel)` : ""}`, "");
    for (const id of wave) {
      const node = byId.get(id);
      if (!node) continue;
      lines.push(`- [ ] ${++n}. **${node.id}**${node.kind === "explore" ? " (explore)" : ""}`, "", `  ${node.goal.split("\n").join("\n  ")}`, "");
      if (node.dependsOn.length) lines.push(`  - Depends on: ${node.dependsOn.join(", ")}`);
      if (node.writes.length) lines.push(`  - Writes: ${node.writes.map((g) => `\`${g}\``).join(", ")}`);
      if (node.reads.length) lines.push(`  - References: ${node.reads.map((g) => `\`${g}\``).join(", ")}`);
      if (node.acceptance?.length) lines.push("  - Acceptance:", ...node.acceptance.map((a) => `    - ${a}`));
      const gates = [node.gates.commands === null ? "default commands" : node.gates.commands.join("; ") || "no commands", node.gates.review === false ? "no review" : "review"];
      lines.push(`  - Gates: ${gates.join(", ")}`);
      if (graph.crew && node.kind === "work") lines.push(`  - Agent: ${agentFor(graph, id)?.name ?? "Capuchin"}`);
      lines.push("");
    }
  });
  if (graph.crew) {
    lines.push("## Crew", "");
    for (const a of graph.crew.agents) lines.push(`### ${a.name}`, "", `${a.specialty} (${[a.model, `${a.effort} effort`].filter(Boolean).join(", ")})`, "", a.instructions, "");
  }
  lines.push("## Success criteria", "", ...list(graph.successCriteria), "", "## Risks", "", ...list(graph.risks), "");
  if (graph.review) {
    lines.push("## Plan review", "", `${graph.review.approved ? "Approved" : "Not approved"} after ${graph.review.rounds} round(s).`, "");
    for (const v of graph.review.verdicts) {
      lines.push(`- **${v.agent === "orangutan" ? "Orangutan" : "Baboon"}**: ${v.okay ? "okay" : "reject"}. ${v.summary}`);
      for (const i of v.issues) lines.push(`  - ${i.node ? `[${i.node}] ` : ""}${i.problem} Fix: ${i.fix}`);
    }
    lines.push("");
  }
  lines.push(`_${graph.nodes.length} node(s) · planned with ${graph.model} · $${graph.costUsd.toFixed(4)}_`, "");
  return lines.join("\n");
}

export function renderState(graph: Graph, state: GraphState, color = process.stdout.isTTY ?? false, open: OpenPoint[] = []): string {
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
  lines.push(...openPointLines(open, (t) => paint("yellow", t)));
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
      : sum.done
        ? paint("yellow", `The final review failed. mandrill run ${graph.id} reviews it again and adds a node to fix the findings (run.finalRepairs).`)
        : sum.cancelled && !sum.failed
          ? paint("yellow", `Stopped. What passed is kept; to go on: mandrill run ${graph.id}`)
          : paint("yellow", `Not finished. Fix what failed (see each node's run record), then: mandrill run ${graph.id}`),
  );
  return lines.join("\n");
}
