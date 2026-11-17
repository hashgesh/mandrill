import { styleText } from "node:util";
import type { Severity } from "./findings.js";
import type { ReviewReport } from "./review.js";

const SEVERITY_STYLE: Record<Severity, Parameters<typeof styleText>[0]> = {
  critical: ["bold", "red"],
  major: "red",
  minor: "yellow",
  nit: "gray",
};

export function renderReport(report: ReviewReport, color = process.stdout.isTTY ?? false): string {
  const paint = (style: Parameters<typeof styleText>[0], text: string) =>
    color ? styleText(style, text, { validateStream: false }) : text;

  const lines: string[] = [];
  lines.push(paint("bold", `Howler · ${report.diff.label}`) + paint("gray", ` (${report.diff.files.length} files)`));
  lines.push("");
  lines.push(report.summary);
  lines.push("");

  if (report.findings.length === 0) {
    lines.push(paint("green", "No findings."));
  } else {
    for (const f of report.findings) {
      const where = f.line != null ? `${f.file}:${f.line}` : f.file;
      lines.push(`${paint(SEVERITY_STYLE[f.severity], f.severity.toUpperCase().padEnd(8))} ${paint("bold", where)}  ${f.title}`);
      lines.push(`         ${paint("gray", `[${f.category}]`)} ${f.detail}`);
      if (f.suggestion) lines.push(`         ${paint("cyan", "→")} ${f.suggestion}`);
      lines.push("");
    }
  }

  const gate = report.gate.passed
    ? paint("green", `Gate passed (fail-on: ${report.gate.failOn})`)
    : paint("red", `Gate failed: ${report.gate.blocking.length} finding(s) at or above ${report.gate.failOn}`);
  lines.push(gate);
  const indexNote = report.index ? ` · map ${report.index.included}/${report.index.total} files` : "";
  lines.push(
    paint(
      "gray",
      `${report.model}${indexNote} · ${report.turns} turns · ${(report.durationMs / 1000).toFixed(1)}s · $${report.costUsd.toFixed(4)}`,
    ),
  );
  return lines.join("\n");
}
