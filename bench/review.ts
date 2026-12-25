#!/usr/bin/env node
/**
 * npm run bench:review -- [--cases a,b] [--repeat 2] [--model id] [--out file.json] [--yes]
 *
 * Judges Howler against changes whose right verdict is known (bench/reviews/), by the fixed
 * criteria in criteria.ts. Real, paid calls: it needs --yes. Reviews run a few at a time.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { howler, type ReviewRunner } from "../src/agents/howler.js";
import { ConfigSchema } from "../src/core/config.js";
import { initProject } from "../src/core/init.js";
import { mandrillPaths } from "../src/core/paths.js";
import type { Finding } from "../src/review/findings.js";
import { runReview } from "../src/review/review.js";
import { checkLine, judgeReviews, verdict, type ReviewResult } from "./criteria.js";
import { BenchError, loadTasks, prepareRepo, type BenchTask } from "./harness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const AT_ONCE = 5;

export const CaseSchema = z.object({
  /** The bench task the change was made for; change.patch applies to its starting point. */
  task: z.string(),
  why: z.string(),
  /** A known defect: findings in `file` whose text matches `match` are about it. null for a sound change. */
  defect: z.object({ file: z.string(), match: z.string() }).nullable(),
  /** The notes the agents left, as the final review gets them. */
  notes: z.array(z.string()).default([]),
});
export type ReviewCase = z.infer<typeof CaseSchema> & { id: string; dir: string };

export const loadCases = (dir: string): ReviewCase[] =>
  readdirSync(dir).sort().map((id) => ({ ...CaseSchema.parse(JSON.parse(readFileSync(path.join(dir, id, "case.json"), "utf8"))), id, dir: path.join(dir, id) }));

/** Scores one review's findings; `blocking` is what the gate held against the change. */
export function scoreReview(c: ReviewCase, findings: Finding[], blocking: Finding[], costUsd: number): ReviewResult {
  const about = (f: Finding) => f.file === c.defect?.file && new RegExp(c.defect.match, "i").test(`${f.title} ${f.detail}`);
  return c.defect
    ? { case: c.id, expect: "block", seen: findings.some(about), blocked: blocking.some(about), costUsd }
    : { case: c.id, expect: "pass", seen: null, blocked: blocking.length > 0, costUsd };
}

/** Commits the case's change on its task's starting point in `dir` and has it reviewed as a plan's final review would. */
export async function reviewCase(c: ReviewCase, task: BenchTask, dir: string, reviewer: ReviewRunner, model: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  prepareRepo(task, dir);
  const paths = mandrillPaths(dir);
  initProject(paths);
  git("add", "-A");
  git("commit", "-q", "-m", "mandrill init");
  const ref = git("rev-parse", "HEAD").trim();
  git("apply", "--index", path.join(c.dir, "change.patch"));
  git("commit", "-q", "-m", "change");
  const out = await runReview(paths, ConfigSchema.parse({ model }), reviewer, { source: { kind: "base", ref }, goal: task.goal, checks: task.gates, notes: c.notes });
  if (out.kind === "empty") throw new BenchError(`${c.id}: change.patch changes nothing.`);
  return { ...scoreReview(c, out.report.findings, out.report.gate.blocking, out.report.costUsd), findings: out.report.findings };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { cases: { type: "string" }, repeat: { type: "string", default: "2" }, model: { type: "string", default: "claude-opus-5-5" }, out: { type: "string" }, yes: { type: "boolean", default: false } },
  });
  const wanted = values.cases?.split(",");
  const cases = loadCases(path.join(here, "reviews")).filter((c) => !wanted || wanted.includes(c.id));
  const repeat = Number(values.repeat);
  if (!cases.length || (wanted && cases.length !== wanted.length)) throw new BenchError("Unknown case in --cases.");
  if (!Number.isInteger(repeat) || repeat < 1) throw new BenchError("--repeat must be a positive integer.");
  console.log(`${cases.length} case(s) × ${repeat} = ${cases.length * repeat} paid review(s) with ${values.model}.`);
  if (!values.yes) throw new BenchError("Add --yes to spend money on these reviews.");

  const root = mkdtempSync(path.join(tmpdir(), "mandrill-review-"));
  const queue = cases.flatMap((c) => Array.from({ length: repeat }, (_, i) => ({ c, dir: path.join(root, c.id, String(i + 1)), task: loadTasks(path.join(here, "tasks"), [c.task])[0]! })));
  const results: Awaited<ReturnType<typeof reviewCase>>[] = [];
  let failed = 0;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          const r = await reviewCase(job.c, job.task, job.dir, howler, values.model);
          results.push(r);
          const right = r.blocked === (r.expect === "block");
          console.log(`${right ? "✔" : "✘"} ${r.case}: ${r.blocked ? "blocked" : "passed"}, should ${r.expect}${r.seen === false ? ", defect not found" : ""} · $${r.costUsd.toFixed(2)}`);
          for (const f of r.findings) console.log(`    ${f.severity}: ${f.title}`);
        } catch (err) {
          failed++; // not a verdict, so not in the rates
          console.error(`${job.c.id}: ${(err as Error).message}`);
        }
      }
    }),
  );
  if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2) + "\n");
  const checks = judgeReviews(results);
  console.log(`\nHowler: ${verdict(checks)} · ${checkLine(checks)}${failed ? ` · ${failed} review(s) did not run` : ""}`);
  return !failed && verdict(checks) === "good" ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (err: Error) => {
    console.error(`bench:review: ${err instanceof BenchError ? err.message : err.stack}`);
    process.exit(2);
  });
}
