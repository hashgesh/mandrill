import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configureLedger, memorySink, type AgentName, type LedgerEntry, type Usage } from "../src/obs/ledger.js";
import { median } from "../src/obs/stats.js";
import { runCommandGate } from "../src/work/gates.js";

/**
 * Mandrill's benchmark. Each task is a small repository (repo/), a goal, the
 * gate commands both systems are told about, and hidden acceptance tests
 * (accept/) that no agent sees; a reference solution (solution/) proves the
 * acceptance tests are right. Every system runs every task in a fresh copy;
 * cost and tokens come from the same ledger for every system, and the result
 * is judged only by the hidden tests.
 */

export const TaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  gates: z.array(z.string()),
  accept: z.string(),
  tags: z.array(z.string()).default([]),
  timeoutSec: z.number().int().positive().default(1800),
});
export type BenchTask = z.infer<typeof TaskSchema> & { dir: string };

export class BenchError extends Error {}

export function loadTasks(tasksDir: string, ids?: string[]): BenchTask[] {
  const all = readdirSync(tasksDir)
    .filter((d) => existsSync(path.join(tasksDir, d, "task.json")))
    .sort()
    .map((d) => {
      const dir = path.join(tasksDir, d);
      const parsed = TaskSchema.safeParse(JSON.parse(readFileSync(path.join(dir, "task.json"), "utf8")));
      if (!parsed.success) throw new BenchError(`${dir}/task.json: ${parsed.error.message}`);
      for (const sub of ["repo", "accept"]) {
        if (!existsSync(path.join(dir, sub))) throw new BenchError(`${dir} has no ${sub}/ directory.`);
      }
      return { ...parsed.data, dir };
    });
  if (!ids?.length) return all;
  const unknown = ids.filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new BenchError(`Unknown task(s): ${unknown.join(", ")}. Known: ${all.map((t) => t.id).join(", ")}.`);
  return all.filter((t) => ids.includes(t.id));
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

/** A fresh git repository holding the task's starting point. */
export function prepareRepo(task: BenchTask, dir: string): void {
  mkdirSync(dir, { recursive: true });
  cpSync(path.join(task.dir, "repo"), dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "bench@mandrill.local");
  git(dir, "config", "user.name", "Mandrill bench");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
}

export interface Score {
  passed: boolean;
  outputTail: string;
}

/** Copies the hidden acceptance tests into `dir` and runs them. */
export async function scoreRepo(task: BenchTask, dir: string): Promise<Score> {
  cpSync(path.join(task.dir, "accept"), path.join(dir, "accept"), { recursive: true, force: true });
  const res = await runCommandGate(task.accept, dir, 300_000);
  return { passed: res.passed, outputTail: res.outputTail.slice(-2000) };
}

/** Proves a task's acceptance tests: they fail on the fixture and pass with the reference solution. */
export async function selfCheck(task: BenchTask, workDir: string): Promise<{ fixtureFails: boolean; solutionPasses: boolean; detail: string }> {
  const fixture = path.join(workDir, "fixture");
  prepareRepo(task, fixture);
  const before = await scoreRepo(task, fixture);
  const solved = path.join(workDir, "solved");
  prepareRepo(task, solved);
  if (!existsSync(path.join(task.dir, "solution"))) {
    return { fixtureFails: !before.passed, solutionPasses: false, detail: "no solution/ directory" };
  }
  cpSync(path.join(task.dir, "solution"), solved, { recursive: true, force: true });
  const after = await scoreRepo(task, solved);
  return { fixtureFails: !before.passed, solutionPasses: after.passed, detail: after.passed ? "" : after.outputTail };
}

// ---- running systems -----------------------------------------------------------------------

export interface SystemContext {
  task: BenchTask;
  /** A fresh repository with the fixture committed; the result must end up here, checked out. */
  dir: string;
  model: string;
  signal?: AbortSignal;
  log: (line: string) => void;
}

export interface BenchSystem {
  name: string;
  description: string;
  run(ctx: SystemContext): Promise<{ notes?: string }>;
}

export interface BenchResult {
  task: string;
  system: string;
  rep: number;
  passed: boolean;
  error: string | null;
  notes: string | null;
  costUsd: number;
  usage: Usage;
  agentCalls: number;
  failedAgentCalls: number;
  byAgent: Partial<Record<AgentName, number>>;
  wallMs: number;
  acceptTail: string;
  dir: string;
}

export function costFrom(entries: LedgerEntry[]): Pick<BenchResult, "costUsd" | "usage" | "agentCalls" | "failedAgentCalls" | "byAgent"> {
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const byAgent: BenchResult["byAgent"] = {};
  let costUsd = 0;
  let agentCalls = 0;
  let failedAgentCalls = 0;
  for (const e of entries) {
    if (e.type !== "agent") continue;
    agentCalls++;
    if (!e.ok) failedAgentCalls++;
    costUsd += e.costUsd;
    byAgent[e.agent] = (byAgent[e.agent] ?? 0) + e.costUsd;
    usage.input += e.usage.input;
    usage.output += e.usage.output;
    usage.cacheRead += e.usage.cacheRead;
    usage.cacheWrite += e.usage.cacheWrite;
  }
  return { costUsd, usage, agentCalls, failedAgentCalls, byAgent };
}

export interface BenchOptions {
  tasks: BenchTask[];
  systems: BenchSystem[];
  repeat: number;
  workRoot: string;
  model: string;
  signal?: AbortSignal;
  onEvent?: (line: string) => void;
  onResult?: (r: BenchResult) => void;
}

/** Runs every system on every task, `repeat` times, one run at a time (so ledger costs never mix). */
export async function runBench(opts: BenchOptions): Promise<BenchResult[]> {
  const results: BenchResult[] = [];
  const log = opts.onEvent ?? (() => {});
  for (let rep = 1; rep <= opts.repeat; rep++) {
    for (const task of opts.tasks) {
      for (const system of opts.systems) {
        if (opts.signal?.aborted) return results;
        const dir = path.join(opts.workRoot, task.id, system.name, String(rep));
        prepareRepo(task, dir);
        log(`▶ ${task.id} · ${system.name} · run ${rep}`);
        const sink = memorySink();
        configureLedger(sink);
        const started = Date.now();
        let error: string | null = null;
        let notes: string | null = null;
        // Each run gets its own deadline as well as the overall stop signal.
        const deadline = AbortSignal.timeout(task.timeoutSec * 1000);
        const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
        try {
          const out = await system.run({ task, dir, model: opts.model, signal, log: (l) => log(`  ${l}`) });
          notes = out.notes ?? null;
        } catch (err) {
          error = deadline.aborted ? `timed out after ${task.timeoutSec}s` : (err as Error).message;
        } finally {
          configureLedger(null);
        }
        const wallMs = Date.now() - started;
        // Judge whatever the system left behind, even after an error.
        const score = await scoreRepo(task, dir);
        const result: BenchResult = {
          task: task.id,
          system: system.name,
          rep,
          passed: score.passed,
          error,
          notes,
          ...costFrom(sink.entries),
          wallMs,
          acceptTail: score.passed ? "" : score.outputTail,
          dir,
        };
        results.push(result);
        opts.onResult?.(result);
        log(`${result.passed ? "✔" : "✘"} ${task.id} · ${system.name}: $${result.costUsd.toFixed(4)}, ${(wallMs / 1000).toFixed(0)}s${error ? ` — ${error}` : ""}`);
      }
    }
  }
  return results;
}

// ---- reporting -----------------------------------------------------------------------------------

export interface SystemSummary {
  system: string;
  runs: number;
  passed: number;
  passRate: number;
  meanCostUsd: number;
  costPerPassUsd: number | null;
  medianWallMs: number | null;
  meanWallMs: number;
  tokensIn: number;
  tokensOut: number;
  cacheHitRate: number | null;
  errors: number;
}

export function summarizeBench(results: BenchResult[]): SystemSummary[] {
  const systems = [...new Set(results.map((r) => r.system))];
  return systems.map((system) => {
    const rs = results.filter((r) => r.system === system);
    const passed = rs.filter((r) => r.passed).length;
    const cost = rs.reduce((a, r) => a + r.costUsd, 0);
    const tokensIn = rs.reduce((a, r) => a + r.usage.input + r.usage.cacheRead + r.usage.cacheWrite, 0);
    const cacheRead = rs.reduce((a, r) => a + r.usage.cacheRead, 0);
    return {
      system,
      runs: rs.length,
      passed,
      passRate: rs.length ? passed / rs.length : 0,
      meanCostUsd: rs.length ? cost / rs.length : 0,
      costPerPassUsd: passed ? cost / passed : null,
      medianWallMs: median(rs.map((r) => r.wallMs)),
      meanWallMs: rs.length ? rs.reduce((a, r) => a + r.wallMs, 0) / rs.length : 0,
      tokensIn,
      tokensOut: rs.reduce((a, r) => a + r.usage.output, 0),
      cacheHitRate: tokensIn ? cacheRead / tokensIn : null,
      errors: rs.filter((r) => r.error).length,
    };
  });
}

const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(2)}`);
const secs = (ms: number | null) => (ms === null ? "—" : `${Math.round(ms / 1000)}s`);
const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const tok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(0)}k`);

export interface ReportMeta {
  date: string;
  model: string;
  repeat: number;
  systems: BenchSystem[];
}

export function renderReport(results: BenchResult[], meta: ReportMeta): string {
  const lines = [
    `# Mandrill benchmark — ${meta.date}`,
    "",
    `Model: \`${meta.model}\` for every agent of every system · ${meta.repeat} run(s) per task and system · judged by hidden acceptance tests only.`,
    "",
    "Systems:",
    ...meta.systems.map((s) => `- **${s.name}**: ${s.description}`),
    "",
    "## Summary",
    "",
    "| system | passed | mean cost | cost per pass | median time | tokens in / out | cache hit | errors |",
    "|---|---|---|---|---|---|---|---|",
    ...summarizeBench(results).map(
      (s) =>
        `| ${s.system} | ${s.passed}/${s.runs} (${pct(s.passRate)}) | ${usd(s.meanCostUsd)} | ${usd(s.costPerPassUsd)} | ${secs(s.medianWallMs)} | ${tok(s.tokensIn)} / ${tok(s.tokensOut)} | ${pct(s.cacheHitRate)} | ${s.errors} |`,
    ),
    "",
    "## Runs",
    "",
    "| task | system | run | result | cost | time | agent calls | notes |",
    "|---|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${r.task} | ${r.system} | ${r.rep} | ${r.passed ? "✔ pass" : "✘ fail"} | ${usd(r.costUsd)} | ${secs(r.wallMs)} | ${r.agentCalls}${r.failedAgentCalls ? ` (${r.failedAgentCalls} failed)` : ""} | ${(r.error ?? r.notes ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 120)} |`,
    ),
    "",
    "## Caveats",
    "",
    "- Small sample: a few tasks and runs say little about variance; repeat with `--repeat` before drawing conclusions.",
    "- The role-based baseline is Mandrill's own implementation of that pattern (an LLM lead delegating to planner, developer and reviewer subagents with full tool and shell access), not any particular product.",
    "- Costs are the Agent SDK's estimates, recorded in the same ledger for every system.",
  ];
  return lines.join("\n") + "\n";
}
