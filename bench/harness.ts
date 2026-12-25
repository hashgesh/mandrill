import { execFileSync, execSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { configureLedger, memorySink, type AgentName, type LedgerEntry, type Usage } from "../src/obs/ledger.js";
import { median } from "../src/obs/stats.js";
import { runCommandGate } from "../src/work/gates.js";
import { checkLine, judgeRun, LimitsSchema, runFacts, verdict, type Limits } from "./criteria.js";

/**
 * Mandrill's benchmark. Each task is a small repository (repo/), a goal, the
 * gate commands both systems are told about, and hidden acceptance tests
 * (accept/) that no agent sees; a reference solution (solution/) proves the
 * acceptance tests are right. Every system runs every task in a fresh copy;
 * cost and tokens come from the same ledger for every system, and the result
 * is judged only by the hidden tests.
 */

/**
 * A replay task starts from the parent of a real fix in another repository
 * (instead of repo/) and is judged by test files taken from the fix itself
 * (plus accept/, if any); the fix is the reference solution.
 */
export const ReplaySchema = z.object({
  /** Clone URL or local path. */
  repo: z.string(),
  fix: z.string(),
  /** Test files the fix changed, written over the run's copies before judging. */
  acceptFrom: z.array(z.string()).default([]),
  /** Run once in the cached clone at the fix's parent, e.g. ["npm ci"]. */
  setup: z.array(z.string()).default([]),
  /** Directories the setup installs once, moved to a history-free cache and symlinked into every run, e.g. ["node_modules"]. */
  shareDirs: z.array(z.string()).default([]),
});

export const TaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  gates: z.array(z.string()),
  accept: z.string(),
  tags: z.array(z.string()).default([]),
  timeoutSec: z.number().int().positive().default(1800),
  /** How Mandrill runs it: `plan` + `run`, or a single `do` node with `writes`. */
  mode: z.enum(["plan", "do"]).default("plan"),
  writes: z.array(z.string()).min(1).default(["**"]),
  replay: ReplaySchema.optional(),
  /** What a good run of this task may cost and take (criteria.ts). */
  limits: LimitsSchema.optional(),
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
      const { replay } = parsed.data;
      for (const sub of replay ? [] : ["repo", "accept"]) {
        if (!existsSync(path.join(dir, sub))) throw new BenchError(`${dir} has no ${sub}/ directory.`);
      }
      if (replay && !replay.acceptFrom.length && !existsSync(path.join(dir, "accept"))) {
        throw new BenchError(`${dir}: a replay task needs replay.acceptFrom or an accept/ directory.`);
      }
      return { ...parsed.data, dir };
    });
  if (!ids?.length) return all;
  const unknown = ids.filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new BenchError(`Unknown task(s): ${unknown.join(", ")}. Known: ${all.map((t) => t.id).join(", ")}.`);
  return all.filter((t) => ids.includes(t.id));
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

type Replay = z.infer<typeof ReplaySchema>;

/** Bump when the cache layout changes, so old clones are rebuilt rather than reused. */
const BENCH_CACHE_VERSION = 2;

function benchCache(): string {
  return process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
}

/** Dependencies installed by a replay task's setup, kept outside the clone so no run can see its history. */
function replayDepsDir(task: BenchTask): string {
  return path.join(benchCache(), "mandrill", "bench-deps", task.id);
}

/**
 * The replay task's clone, checked out at the fix's parent and set up once, then reused
 * by every run. One per task, since tasks from different years need different setups.
 * Setup output in `shareDirs` is moved to a separate cache: a run that can read the
 * clone's dependencies must not also be one `git -C` away from the fix.
 */
function replayClone(task: BenchTask, replay: Replay): string {
  const dir = path.join(benchCache(), "mandrill", "bench-repos", task.id);
  const deps = replayDepsDir(task);
  const ready = path.join(dir, ".git", "mandrill-bench-ready");
  const key = JSON.stringify({ version: BENCH_CACHE_VERSION, repo: replay.repo, fix: replay.fix, setup: replay.setup });
  if (existsSync(ready) && readFileSync(ready, "utf8") === key) return dir;
  rmSync(dir, { recursive: true, force: true });
  rmSync(deps, { recursive: true, force: true });
  mkdirSync(path.dirname(dir), { recursive: true });
  try {
    git(path.dirname(dir), "clone", "-q", replay.repo, dir);
    git(dir, "checkout", "-q", "--detach", `${replay.fix}^`);
    for (const cmd of replay.setup) execSync(cmd, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    for (const d of replay.shareDirs) {
      const src = path.join(dir, d);
      if (!existsSync(src)) throw new Error(`setup did not create shareDirs entry ${d}`);
      const dest = path.join(deps, d);
      mkdirSync(path.dirname(dest), { recursive: true });
      renameSync(src, dest);
    }
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message: string };
    throw new BenchError(`${task.id}: preparing ${replay.repo} at ${replay.fix}^ failed: ${String(e.stderr ?? "").slice(-2000) || e.message}`);
  }
  writeFileSync(ready, key);
  return dir;
}

/** Writes the files of `rev` into `dir`, without the history (the fix must not be one `git log` away). */
function extractRev(clone: string, rev: string, dir: string): void {
  const tar = execFileSync("git", ["archive", rev], { cwd: clone, maxBuffer: 1024 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
}

/** A fresh git repository holding the task's starting point. */
export function prepareRepo(task: BenchTask, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const clone = task.replay && replayClone(task, task.replay);
  if (clone) extractRev(clone, `${task.replay!.fix}^`, dir);
  else cpSync(path.join(task.dir, "repo"), dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "bench@mandrill.local");
  git(dir, "config", "user.name", "Mandrill bench");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  if (!clone) return;
  for (const d of task.replay!.shareDirs) {
    const shared = path.join(replayDepsDir(task), d);
    if (!existsSync(shared)) throw new BenchError(`${task.id}: shared directory ${d} is missing from the replay cache; remove the cache and rerun.`);
    symlinkSync(shared, path.join(dir, d));
    // "node_modules/" in a .gitignore does not match a symlink, so exclude the name itself.
    mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
    appendFileSync(path.join(dir, ".git", "info", "exclude"), `/${d}\n`);
  }
}

export interface Score {
  passed: boolean;
  outputTail: string;
}

/** Copies the hidden acceptance tests into `dir` and runs them. */
export async function scoreRepo(task: BenchTask, dir: string): Promise<Score> {
  if (existsSync(path.join(task.dir, "accept"))) {
    cpSync(path.join(task.dir, "accept"), path.join(dir, "accept"), { recursive: true, force: true });
  }
  if (task.replay) {
    const clone = replayClone(task, task.replay);
    for (const file of task.replay.acceptFrom) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), git(clone, "show", `${task.replay.fix}:${file}`));
    }
  }
  const res = await runCommandGate(task.accept, dir, 300_000);
  return { passed: res.passed, outputTail: res.outputTail.slice(-2000) };
}

/** Removes files the fix deleted, so the reference solution is exactly the fix's tree. */
function removeDeleted(clone: string, from: string, to: string, dir: string): void {
  const out = git(clone, "diff", "--name-only", "--diff-filter=D", "-z", from, to);
  for (const rel of out.split("\0").filter(Boolean)) rmSync(path.join(dir, rel), { force: true });
}

/** Proves a task's acceptance tests: they fail on the fixture and pass with the reference solution. */
export async function selfCheck(task: BenchTask, workDir: string): Promise<{ fixtureFails: boolean; solutionPasses: boolean; detail: string }> {
  const fixture = path.join(workDir, "fixture");
  prepareRepo(task, fixture);
  const before = await scoreRepo(task, fixture);
  const solved = path.join(workDir, "solved");
  prepareRepo(task, solved);
  if (task.replay) {
    extractRev(replayClone(task, task.replay), task.replay.fix, solved);
    removeDeleted(replayClone(task, task.replay), `${task.replay.fix}^`, task.replay.fix, solved);
  } else if (existsSync(path.join(task.dir, "solution"))) {
    cpSync(path.join(task.dir, "solution"), solved, { recursive: true, force: true });
  } else {
    return { fixtureFails: !before.passed, solutionPasses: false, detail: "no solution/ directory" };
  }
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
  /** From a Mandrill plan run's records; absent for other systems. */
  finalReview?: boolean;
  repairs?: number;
  limits?: Limits;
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
  /** Copies each run's .mandrill records here, so they outlive a temporary --work-root. */
  archiveDir?: string;
  signal?: AbortSignal;
  onEvent?: (line: string) => void;
  onResult?: (r: BenchResult) => void;
}

/** Keeps a run's graph, node records and reviews after a temporary work root is gone. */
export function archiveRunRecords(dir: string, dest: string): void {
  for (const sub of ["graphs", "reviews"]) {
    const src = path.join(dir, ".mandrill", sub);
    if (existsSync(src)) cpSync(src, path.join(dest, sub), { recursive: true });
  }
}

/** How the SDK reports a spent plan or rate limit, e.g. "You've hit your 5-hour limit". */
export const USAGE_LIMIT = /hit your .*limit|usage limit|rate[ _-]?limit|too many requests|\b429\b[^\n]*(?:too many requests|rate[ _-]?limit)/i;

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
          ...(system.name === "mandrill" && task.mode === "plan" ? runFacts(dir) : {}),
          ...(task.limits ? { limits: task.limits } : {}),
        };
        const checks = judgeRun(result, task.limits);
        results.push(result);
        if (opts.archiveDir) archiveRunRecords(dir, path.join(opts.archiveDir, task.id, system.name, String(rep)));
        opts.onResult?.(result);
        log(`${result.passed ? "✔" : "✘"} ${task.id} · ${system.name}: $${result.costUsd.toFixed(4)}, ${(wallMs / 1000).toFixed(0)}s${error ? ` — ${error}` : ""}`);
        log(`  ${verdict(checks)}: ${checkLine(checks)}`);
        // Every later run would fail at its first call and look like a system's failure.
        if (error && USAGE_LIMIT.test(error)) {
          log("Stopping: the usage limit was hit. This run is not a result of the system; rerun it after the limit resets.");
          return results;
        }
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
  /** How Mandrill differed from its defaults (--config, --index). */
  variant?: string;
}

export function renderReport(results: BenchResult[], meta: ReportMeta): string {
  const lines = [
    `# Mandrill benchmark — ${meta.date}`,
    "",
    `Model: \`${meta.model}\`${meta.variant ? " by default; the variant below may override it" : " for every agent of every system"} · ${meta.repeat} run(s) per task and system · judged by hidden acceptance tests only.`,
    "",
    ...(meta.variant ? [`Mandrill variant: ${meta.variant}.`, ""] : []),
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
    "## Verdicts",
    "",
    "By the fixed criteria in `bench/criteria.ts`: bad = the work itself is not acceptable, weak = it is, but took too much.",
    "",
    ...results.map((r) => {
      const checks = judgeRun(r, r.limits);
      return `- ${r.task} · ${r.system} · run ${r.rep}: **${verdict(checks)}** (${checkLine(checks)})`;
    }),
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
