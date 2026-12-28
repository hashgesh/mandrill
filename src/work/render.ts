import { styleText } from "node:util";
import { openPointLines, type OpenPoint } from "../graph/open.js";
import type { RunRecord } from "./run.js";
import type { GateResult } from "./gates.js";

function gateLine(g: GateResult): string {
  const mark = g.passed ? "pass" : "FAIL";
  switch (g.type) {
    case "contract":
      return `    ${mark}  contract${g.passed ? "" : `: ${g.violations.join("; ")}`}`;
    case "command":
      return `    ${mark}  ${g.command}${g.passed ? "" : g.timedOut ? " (timed out)" : ` (exit ${g.exitCode})`} · ${(g.durationMs / 1000).toFixed(1)}s`;
    case "review":
      return `    ${mark}  review${g.passed ? "" : `: ${g.blocking.length} blocking finding(s)`} · ${g.reportPath}`;
  }
}

export function renderRun(record: RunRecord, recordPath: string, color = process.stdout.isTTY ?? false, open: OpenPoint[] = []): string {
  const paint = (style: Parameters<typeof styleText>[0], text: string) =>
    color ? styleText(style, text, { validateStream: false }) : text;

  const lines: string[] = [paint("bold", `Task: ${record.node.goal}`), ""];
  record.attempts.forEach((a, i) => {
    const who = a.agent === "capuchin" ? "Capuchin" : `Macaque (repair ${i})`;
    lines.push(`${paint("bold", who)} · ${a.turns} turns · $${a.costUsd.toFixed(4)}`);
    lines.push(`  ${a.summary}`);
    if (a.notes) lines.push(paint("gray", `  notes: ${a.notes}`));
    for (const d of a.denied) lines.push(paint("yellow", `  refused: ${d}`));
    for (const g of a.gates) lines.push(g.passed ? paint("green", gateLine(g)) : paint("red", gateLine(g)));
    lines.push("");
  });

  lines.push(...openPointLines(open, (t) => paint("yellow", t)));
  const status =
    record.status === "passed"
      ? paint("green", record.apart ? `Passed: all gates green. The change is on branch ${record.apart.branch}; mandrill merge ${record.apart.id} brings it into yours.` : "Passed: all gates green. Changes are in your working tree, uncommitted.")
      : paint("red", `${record.status[0]?.toUpperCase()}${record.status.slice(1)}: ${record.reason ?? ""}`);
  lines.push(status);
  if (record.apart && record.status !== "passed") lines.push(`What was done is on branch ${record.apart.branch}; mandrill do --on ${record.apart.id} "…" goes on with it.`);
  if (record.files.length) lines.push(`Files: ${record.files.join(", ")}`);
  lines.push(paint("gray", `${record.model} · total $${record.costUsd.toFixed(4)} · ${recordPath}`));
  return lines.join("\n");
}
