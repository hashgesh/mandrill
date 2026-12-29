import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ReviewRunner } from "../agents/howler.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { buildRepoMap } from "../index/map.js";
import { record } from "../obs/ledger.js";
import { IndexStoreError, loadIndex } from "../index/store.js";
import { collectDiff, type DiffSource } from "./diff.js";
import { evaluateGate, sortFindings, type Finding, type GateResult, type Severity } from "./findings.js";

export interface ReviewReport {
  version: 1;
  createdAt: string;
  agent: "howler";
  model: string;
  diff: { label: string; files: string[]; bytes: number };
  /** Index entries given to Howler as a repository map, or null when no map was used. */
  index: { included: number; total: number } | null;
  /** Problems that did not stop the review, e.g. an unreadable index. */
  warnings: string[];
  summary: string;
  findings: Finding[];
  gate: GateResult;
  costUsd: number;
  turns: number;
  durationMs: number;
}

export type ReviewOutcome = { kind: "empty"; label: string; withheld: string[] } | { kind: "reviewed"; report: ReviewReport; savedTo: string };

export class ReviewInputError extends Error {}

export interface ReviewOptions {
  source: DiffSource;
  failOn?: Severity;
  /** false skips the repository map even when config enables it. */
  useIndex?: boolean;
  /** The task the change was made for; Howler checks its stated requirements and constraints. */
  goal?: string;
  /** Commands that already passed, and the agents' notes on the change, for Howler to look where those did not. */
  checks?: string[];
  notes?: string[];
  signal?: AbortSignal;
  now?: () => Date;
}

export async function runReview(
  paths: MandrillPaths,
  config: MandrillConfig,
  runner: ReviewRunner,
  opts: ReviewOptions,
): Promise<ReviewOutcome> {
  const diff = collectDiff(paths.root, opts.source);
  if (!diff.text.trim()) return { kind: "empty", label: diff.label, withheld: diff.withheld };

  const bytes = Buffer.byteLength(diff.text);
  if (bytes > config.review.maxDiffBytes) {
    throw new ReviewInputError(
      `The diff is ${bytes} bytes, above review.maxDiffBytes (${config.review.maxDiffBytes}). ` +
        `Review a smaller range, or raise the limit in ${path.relative(paths.root, paths.config)}. ` +
        `Mandrill does not truncate diffs.`,
    );
  }

  const rules = existsSync(paths.reviewRules) ? readFileSync(paths.reviewRules, "utf8") : "";
  const model = config.review.model ?? config.model;

  let repoMap: string | undefined;
  let indexInfo: ReviewReport["index"] = null;
  const warnings: string[] = diff.withheld.length ? [`Not sent to the model, as they look like secrets: ${diff.withheld.join(", ")}`] : [];
  if (config.review.useIndex && opts.useIndex !== false) {
    try {
      const index = loadIndex(paths.index);
      if (index && Object.keys(index.entries).length > 0) {
        const map = buildRepoMap(index, diff.files, config.review.indexMapBytes);
        repoMap = map.text;
        indexInfo = { included: map.included, total: map.total };
      }
    } catch (err) {
      if (!(err instanceof IndexStoreError)) throw err;
      warnings.push(`Reviewing without the repository map: ${err.message}`);
    }
  }

  const run = await runner({
    cwd: paths.root,
    diff: diff.text,
    diffLabel: diff.label,
    files: diff.files,
    rules,
    repoMap,
    goal: opts.goal,
    checks: opts.checks,
    notes: opts.notes,
    model,
    effort: effortOf(config),
    maxTurns: config.review.maxTurns,
    signal: opts.signal,
  });

  const findings = sortFindings(run.output.findings);
  const createdAt = (opts.now ?? (() => new Date()))().toISOString();
  const report: ReviewReport = {
    version: 1,
    createdAt,
    agent: "howler",
    model,
    diff: { label: diff.label, files: diff.files, bytes },
    index: indexInfo,
    warnings,
    summary: run.output.summary,
    findings,
    gate: evaluateGate(findings, opts.failOn ?? config.review.failOn),
    costUsd: run.costUsd,
    turns: run.turns,
    durationMs: run.durationMs,
  };

  mkdirSync(paths.reviews, { recursive: true });
  const savedTo = path.join(paths.reviews, `${createdAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(savedTo, JSON.stringify(report, null, 2) + "\n");
  const count = (s: Severity) => findings.filter((f) => f.severity === s).length;
  record({
    type: "gate",
    gate: "review",
    passed: report.gate.passed,
    findings: { critical: count("critical"), major: count("major"), minor: count("minor"), nit: count("nit") },
    costUsd: report.costUsd,
  });
  return { kind: "reviewed", report, savedTo };
}
