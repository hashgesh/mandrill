import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { buildWorkPrompt, CAPUCHIN_SYSTEM_PROMPT, shellNote, withExpertise, type WorkBrief } from "../agents/capuchin.js";
import type { ReviewRunner } from "../agents/howler.js";
import { buildRepairPrompt, MACAQUE_SYSTEM_PROMPT } from "../agents/macaque.js";
import type { Shell, WorkerRole, WorkerRunner } from "../agents/worker.js";
import type { LookRunner } from "../agents/vervet.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import { isStatePath, type MandrillPaths } from "../core/paths.js";
import type { AgentSpec } from "../graph/schema.js";
import { asJob, during } from "../agents/working.js";
import { record as recordEvent, withCtx } from "../obs/ledger.js";
import { buildRepoMap } from "../index/map.js";
import { IndexStoreError, loadIndex } from "../index/store.js";
import { skillList } from "../agents/skill.js";
import { loadSkills } from "../skills/store.js";
import { memoryAccess } from "../memory/access.js";
import { collectDiff } from "../review/diff.js";
import { ReviewInputError, runReview } from "../review/review.js";
import { compileContext } from "./context.js";
import { WriteGuard } from "./contract.js";
import { mayRun } from "./permit.js";
import { judgeCommand, shellEnv, type Permissions } from "./shell.js";
import { describeFailures, formatCommand, type CommandRunner, type GateResult } from "./gates.js";

/**
 * `mandrill do`: one work node, run deterministically. No LLM decides what
 * happens next; this function does.
 *
 *   Capuchin → gates (contract → commands → review) → pass, or
 *   Macaque  → gates → … until the gates pass or maxRepairs is used up.
 *
 * The run record is written to .mandrill/graphs/<id>/run.json after every step.
 */

export type RunStatus = "running" | "passed" | "failed" | "cancelled" | "error";

export interface Attempt {
  agent: WorkerRole;
  /** Paths this attempt created, modified or deleted (measured, not self-reported). */
  changed: string[];
  summary: string;
  filesChanged: string[];
  notes: string | null;
  denied: string[];
  /** Commands the agent ran in its shell; null = stopped before it ended. */
  commands?: { command: string; exitCode: number | null }[];
  costUsd: number;
  turns: number;
  durationMs: number;
  gates: GateResult[];
}

export interface RunRecord {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  reason: string | null;
  node: { kind: "work"; goal: string; writes: string[]; commands: string[]; review: boolean; maxRepairs: number };
  model: string;
  /** The crew agent that did the work and its repairs; absent = Capuchin and Macaque. */
  crewAgent?: string;
  attempts: Attempt[];
  /** Done beside other work, on a branch of its own that holds the changes: src/graph/apart.ts. */
  apart?: { id: string; branch: string };
  /** Files the agents changed (not counting changes present before the run). */
  files: string[];
  /** Files changed by gate commands (formatters, builds, lockfiles); not checked against the contract. */
  gateFiles: string[];
  costUsd: number;
}

export class WorkInputError extends Error {}

/** A gate that cannot run at all; no repair can fix it, so the run fails. */
class GateSetupError extends Error {}

export interface WorkAgents {
  worker: WorkerRunner;
  reviewer: ReviewRunner;
  command: CommandRunner;
  /** The user's word on agents' commands; absent = nobody to ask and nothing allowed beforehand. */
  permissions?: Permissions;
  /** Looks at commands in auto mode; absent = the user is asked about them. */
  look?: LookRunner;
}

export interface WorkOptions {
  goal: string;
  /** The specialist Mandrill assigned: its expertise, model and effort for the work and its repairs. */
  agent?: AgentSpec;
  writes?: string[];
  commands?: string[];
  review?: boolean;
  maxRepairs?: number;
  allowDirty?: boolean;
  /** Where to write the run record (default: .mandrill/graphs/<run id>/run.json). */
  recordPath?: string;
  /** Globs of files to put into the worker's prompt up front, up to work.contextBytes. */
  contextGlobs?: string[];
  /** Repository-relative files to put first in the repository map. */
  mapFocus?: string[];
  /** Run id (default: generated from the start time). */
  runId?: string;
  signal?: AbortSignal;
  onEvent?: (event: string) => void;
  now?: () => Date;
}

/** Paths with uncommitted changes, tracked or untracked (ignored files excluded). */
export function dirtyPaths(root: string): string[] {
  const res = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
  if (res.status !== 0) throw new WorkInputError(`git status failed: ${res.stderr.trim()}`);
  const entries = res.stdout.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as string;
    const p = e.slice(3);
    if (!isStatePath(p)) paths.push(p);
    if (e[0] === "R" || e[0] === "C") i++; // rename/copy: the next entry is the source path
  }
  return paths;
}

/** Fingerprint of every uncommitted path; comparing two snapshots shows who changed what. */
export function snapshotDirty(root: string): Map<string, string> {
  const snap = new Map<string, string>();
  for (const rel of dirtyPaths(root)) {
    const abs = path.join(root, rel);
    let print = "deleted";
    if (existsSync(abs) || isSymlink(abs)) {
      const st = lstatSync(abs);
      print = st.isSymbolicLink()
        ? `link:${readlinkSync(abs)}`
        : st.isFile()
          ? createHash("sha256").update(readFileSync(abs)).digest("hex")
          : `other:${st.mode}`;
    }
    snap.set(rel, print);
  }
  return snap;
}

function isSymlink(abs: string): boolean {
  try {
    return lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Paths that differ between two snapshots, including ones that became clean again. */
export function changedBetween(a: Map<string, string>, b: Map<string, string>): string[] {
  const out = new Set<string>();
  for (const [p, v] of b) if (a.get(p) !== v) out.add(p);
  for (const p of a.keys()) if (!b.has(p)) out.add(p);
  return [...out].sort();
}

export function newRunId(now: Date): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
}

function saveRecord(file: string, record: RunRecord): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Runs one work node; everything it records in the ledger carries its run id. */
export async function runWork(
  paths: MandrillPaths,
  config: MandrillConfig,
  agents: WorkAgents,
  opts: WorkOptions,
): Promise<{ record: RunRecord; recordPath: string }> {
  const startedAt = (opts.now ?? (() => new Date()))();
  const runId = opts.runId ?? newRunId(startedAt);
  return withCtx({ runId }, () => runWorkInner(paths, config, agents, { ...opts, runId }, startedAt));
}

async function runWorkInner(
  paths: MandrillPaths,
  config: MandrillConfig,
  agents: WorkAgents,
  opts: WorkOptions,
  created: Date,
): Promise<{ record: RunRecord; recordPath: string }> {
  const now = opts.now ?? (() => new Date());
  const goal = opts.goal.trim();
  if (!goal) throw new WorkInputError("Give the task as text, e.g. mandrill do \"add input validation to parseConfig\".");

  const initialDirty = dirtyPaths(paths.root);
  if (initialDirty.length > 0 && !opts.allowDirty) {
    throw new WorkInputError(
      `The working tree has ${initialDirty.length} uncommitted change(s). Commit or stash them first, so the run's changes ` +
        `can be told apart, or pass --allow-dirty (gates then also see your existing changes).`,
    );
  }

  const writes = opts.writes?.length ? opts.writes : config.work.writes;
  const commands = opts.commands ?? config.work.gates;
  const review = opts.review ?? config.work.review;
  const maxRepairs = opts.maxRepairs ?? config.work.maxRepairs;
  const model = opts.agent?.model ?? config.work.model ?? config.model;
  const nameOf = (role: WorkerRole) => opts.agent?.name ?? (role === "capuchin" ? "Capuchin" : "Macaque");
  const guard = new WriteGuard(paths.root, writes);
  const inContract = picomatch(writes, { dot: true });

  const id = opts.runId ?? newRunId(created);
  const recordPath = opts.recordPath ?? path.join(paths.graphs, id, "run.json");
  const record: RunRecord = {
    version: 1,
    id,
    createdAt: created.toISOString(),
    updatedAt: created.toISOString(),
    status: "running",
    reason: null,
    node: { kind: "work", goal, writes, commands, review, maxRepairs },
    model,
    ...(opts.agent ? { crewAgent: opts.agent.name } : {}),
    attempts: [],
    files: [],
    gateFiles: [],
    costUsd: 0,
  };
  const save = () => {
    record.updatedAt = now().toISOString();
    saveRecord(recordPath, record);
  };
  const finish = (status: RunStatus, reason: string | null) => {
    record.status = status;
    record.reason = reason;
    save();
    recordEvent({
      type: "work",
      status: status === "running" ? "error" : status,
      reason,
      attempts: record.attempts.length,
      costUsd: record.costUsd,
      durationMs: now().getTime() - created.getTime(),
      files: record.files.length,
    });
    return { record, recordPath };
  };
  save();

  let repoMap: string | undefined;
  try {
    const index = loadIndex(paths.index);
    if (index && Object.keys(index.entries).length > 0) {
      repoMap = buildRepoMap(index, opts.mapFocus ?? [], config.review.indexMapBytes).text;
    }
  } catch (err) {
    if (!(err instanceof IndexStoreError)) throw err;
    opts.onEvent?.(`warning: working without the repository map: ${err.message}`);
  }

  const gateNames = [
    ...config.work.format.map((c) => `format: ${c} (Mandrill runs it on the files you changed, before the gates; don't repair formatting by hand)`),
    ...commands.map((c) => `command: ${c} (must exit 0)`),
    ...(review ? [`review: Howler, no findings at or above ${config.review.failOn}`] : []),
  ];
  const gateRunLimit = commands.length ? config.work.agentGateRuns : 0;
  const contextFiles = compileContext(guard, opts.contextGlobs ?? [], { maxFileBytes: config.work.largeFileBytes, budgetBytes: config.work.contextBytes });
  // A task bound to certain files gets the notes about them; an open one, the notes its words match.
  const memory = memoryAccess(paths, config);
  const globs = [...writes, ...(opts.contextGlobs ?? [])].filter((g) => g !== "**");
  const { mode, ask, deny, timeoutSec } = config.work.shell;
  const given = () => [...config.work.shell.allow, ...(agents.permissions?.rules() ?? [])];
  const shell = mode === "off" ? undefined : shellNote({ asks: agents.permissions?.asks ?? false, mode, rules: given() });
  const skills = loadSkills(paths, config);
  const brief: WorkBrief = { goal, writes, memory: memory?.related(globs.length ? { globs } : { query: goal }), gates: gateNames, repoMap, contextFiles, shell: shell ?? shellNote(null), gateRuns: gateRunLimit, skills: skillList(skills) };

  // Who changed what: agents' paths are checked and reviewed; gate commands' paths are only recorded.
  const agentFiles = new Set<string>();
  const gateFiles = new Set<string>();
  // Paths the agents' own gate runs (run_gates) changed, with their state right after: gate output, not the agent's work.
  const agentGateFiles = new Map<string, string | undefined>();
  const syncFiles = () => {
    record.files = [...agentFiles].sort();
    record.gateFiles = [...new Set([...gateFiles, ...agentGateFiles.keys()])].filter((f) => !agentFiles.has(f)).sort();
  };
  const agentDiff = () =>
    collectDiff(paths.root, { kind: "worktree", includeUntracked: true, paths: [...agentFiles] });

  const evaluateGates = async (attempt: Attempt): Promise<GateResult[]> => {
    const gates: GateResult[] = [];
    // The contract is checked against what this attempt measurably changed, before any command runs.
    const violations = attempt.changed.flatMap((f) => {
      const c = guard.check(f);
      return c.ok ? [] : [c.reason];
    });
    gates.push({ type: "contract", passed: violations.length === 0, violations });
    recordEvent({ type: "gate", gate: "contract", passed: violations.length === 0, violations: violations.length });
    if (violations.length > 0) return gates;

    const toFormat = attempt.changed.filter((f) => lstatSync(path.join(paths.root, f), { throwIfNoEntry: false })?.isFile());
    for (const template of toFormat.length ? config.work.format : []) {
      if (opts.signal?.aborted) return gates;
      opts.onEvent?.(`format: ${template}`);
      const snap = snapshotDirty(paths.root);
      const res = await during("formatting", () => agents.command(formatCommand(template, toFormat), paths.root, config.work.gateTimeoutSec * 1000, opts.signal));
      for (const f of changedBetween(snap, snapshotDirty(paths.root))) gateFiles.add(f);
      syncFiles();
      // Not a gate: whether the files are good enough is for the gates to say.
      if (!res.passed) opts.onEvent?.(`warning: format command ${res.timedOut ? "timed out" : `exited with ${res.exitCode}`}: ${res.outputTail.trim().slice(-300)}`);
    }

    for (const command of commands) {
      if (opts.signal?.aborted) return gates;
      opts.onEvent?.(`gate: ${command}`);
      const snap = snapshotDirty(paths.root);
      const res = await during(`running ${command}`, () => agents.command(command, paths.root, config.work.gateTimeoutSec * 1000, opts.signal));
      for (const f of changedBetween(snap, snapshotDirty(paths.root))) gateFiles.add(f);
      syncFiles();
      gates.push(res);
      recordEvent({ type: "gate", gate: "command", command, passed: res.passed, timedOut: res.timedOut, durationMs: res.durationMs });
      if (!res.passed) return gates; // later gates would review broken code; repair this first
    }

    if (review) {
      opts.onEvent?.("gate: Howler review");
      let outcome: Awaited<ReturnType<typeof runReview>>;
      try {
        outcome = await runReview(paths, config, agents.reviewer, {
          source: { kind: "worktree", includeUntracked: true, paths: [...agentFiles] },
          goal,
          checks: commands,
          notes: attempt.notes ? [attempt.notes] : [],
          signal: opts.signal,
        });
      } catch (err) {
        if (err instanceof ReviewInputError) throw new GateSetupError(`The review gate could not run: ${err.message}`);
        throw err;
      }
      if (outcome.kind === "empty") {
        throw new GateSetupError("The review gate found no diff to review.");
      } else {
        const r = outcome.report;
        record.costUsd += r.costUsd;
        // A finding in a file this task may not write is another plan node's part: no repair here can
        // touch it, so it does not block this task. The plan's final review still sees the whole change.
        const blocking = r.gate.blocking.filter((f) => !f.file || inContract(f.file));
        if (blocking.length < r.gate.blocking.length) {
          opts.onEvent?.(`Howler: ${r.gate.blocking.length - blocking.length} finding(s) in files outside this task's writes, left to the rest of the plan`);
        }
        gates.push({
          type: "review",
          passed: blocking.length === 0,
          summary: r.summary,
          blocking,
          // Relative to the repository whose .mandrill/ holds it (a plan node's root is its worktree).
          reportPath: path.relative(path.dirname(paths.dir), outcome.savedTo),
          costUsd: r.costUsd,
        });
      }
    }
    return gates;
  };

  const runAgent = async (role: WorkerRole, prompt: string, systemPrompt: string): Promise<Attempt> => {
    opts.onEvent?.(role === "capuchin" ? `${nameOf(role)} is working…` : `${nameOf(role)} is repairing (attempt ${record.attempts.length} of ${maxRepairs})…`);
    const snap = snapshotDirty(paths.root);
    /** A gate the agent runs itself: what it changes is the gate's output, not the agent's work. */
    const runGate = async (command: string) => {
      const before = snapshotDirty(paths.root);
      const res = await agents.command(command, paths.root, config.work.gateTimeoutSec * 1000, opts.signal);
      const after = snapshotDirty(paths.root);
      for (const f of changedBetween(before, after)) {
        // A path the agent had already changed stays the agent's, whatever the gate did to it.
        if (agentFiles.has(f) || before.get(f) !== snap.get(f)) continue;
        agentGateFiles.set(f, after.get(f));
      }
      return res;
    };

    const denied: string[] = [];
    const ran: NonNullable<Attempt["commands"]> = [];
    let moved: string | null = null;
    // Files commands left outside the contract, as they left them.
    const strays = new Map<string, string | undefined>();
    const head = () => spawnSync("git", ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], { cwd: paths.root, encoding: "utf8" }).stdout;
    const runShell: Shell = async (raw, { why, timeoutMs }) => {
      const command = raw.trim();
      const judge = () => {
        let now: Map<string, string> | undefined;
        const undoable = (f: string) => strays.has(f) && (now ??= snapshotDirty(paths.root)).get(f) === strays.get(f);
        return judgeCommand(command, guard, { mode: mode === "off" ? "ask" : mode, allow: given(), ask, deny, gates: commands, undoable });
      };
      const no = (reason: string) => {
        denied.push(`Bash ${command.split("\n")[0]!.slice(0, 200)}: ${reason}`);
        return { text: `Not run: ${reason}`, isError: true };
      };
      const refused = await mayRun(judge, { root: paths.root, agent: nameOf(role), command, why, task: goal, mode, model: config.work.shell.model ?? config.model, shell: config.work.shell, permissions: agents.permissions, look: agents.look, signal: opts.signal, onEvent: opts.onEvent });
      if (refused !== null) return no(refused);
      opts.signal?.throwIfAborted();
      const gate = commands.includes(command);
      const before = snapshotDirty(paths.root);
      const headBefore = head();
      const limit = Math.min(timeoutMs ?? timeoutSec * 1000, timeoutSec * 1000);
      const res = gate ? await runGate(command) : await agents.command(command, paths.root, limit, opts.signal, shellEnv());
      ran.push({ command, exitCode: res.exitCode });
      if (head() !== headBefore) moved = command;
      const parts = [res.timedOut ? "Timed out and was stopped." : `Exit code ${res.exitCode ?? "none"}.`, res.outputTail.trim() || "(no output)"];
      if (!gate) {
        const after = snapshotDirty(paths.root);
        const outside = changedBetween(before, after).filter((f) => after.has(f) && !guard.check(f).ok);
        // What had changes of its own before the command cannot be undone by going back to the last commit.
        for (const f of outside) if (!before.has(f)) strays.set(f, after.get(f));
        if (outside.length) parts.push(`This changed files outside your writes contract: ${outside.join(", ")}. The task fails if they stay. Undo them: git restore <file> for a file that was there before, rm <file> for a new one.`);
      }
      return { text: parts.join("\n\n"), isError: false };
    };
    // One at a time, so what each command changed can be told.
    let turn: Promise<unknown> = Promise.resolve();
    const inTurn: Shell = (command, o) => {
      const next = turn.then(() => runShell(command, o));
      turn = next.catch(() => {});
      return next;
    };

    const run = await asJob("macaque", `repairing (${record.attempts.length} of ${maxRepairs})`, () => agents.worker({
      role,
      ...(opts.agent ? { as: opts.agent.name } : {}),
      cwd: paths.root,
      systemPrompt: withExpertise(systemPrompt, opts.agent),
      prompt,
      guard,
      model,
      effort: effortOf(config, "main", opts.agent?.effort),
      maxTurns: config.work.maxTurns,
      largeFileBytes: config.work.largeFileBytes,
      maxRangeLines: config.work.maxRangeLines,
      gateRuns: gateRunLimit
        ? {
            commands,
            limit: gateRunLimit,
            run: async (command) => {
              opts.onEvent?.(`${nameOf(role)} runs gate: ${command}`);
              return runGate(command);
            },
          }
        : undefined,
      shell: shell ? inTurn : undefined,
      recall: memory?.recall,
      skills,
      signal: opts.signal,
    }));
    record.costUsd += run.costUsd;
    // A path still exactly as a gate run left it is the gate's; one the agent edited afterwards is the agent's.
    const now = snapshotDirty(paths.root);
    const changed = changedBetween(snap, now).filter((f) => !agentGateFiles.has(f) || agentGateFiles.get(f) !== now.get(f));
    for (const f of changed) agentFiles.add(f);
    syncFiles();
    const attempt: Attempt = {
      agent: role,
      changed,
      ...run.output,
      denied: [...run.denied, ...denied],
      ...(ran.length ? { commands: ran } : {}),
      costUsd: run.costUsd,
      turns: run.turns,
      durationMs: run.durationMs,
      gates: [],
    };
    record.attempts.push(attempt);
    save();
    if (moved !== null) throw new GateSetupError(`${nameOf(role)} ran a command that moved the branch or made a commit (${moved}), so its change can no longer be told apart. Look at git log and git reflog.`);
    return attempt;
  };

  try {
    let attempt = await runAgent("capuchin", buildWorkPrompt(brief), CAPUCHIN_SYSTEM_PROMPT);
    for (;;) {
      if (opts.signal?.aborted) return finish("cancelled", "Interrupted.");
      if (attempt.changed.length === 0) {
        return finish("failed", `${nameOf(attempt.agent)} made no changes.`);
      }
      attempt.gates = await evaluateGates(attempt);
      save();
      if (opts.signal?.aborted) return finish("cancelled", "Interrupted.");

      const failed = attempt.gates.filter((g) => !g.passed);
      if (failed.length === 0) return finish("passed", null);
      if (failed.some((g) => g.type === "contract")) {
        return finish("failed", "Changes outside the writes contract; not repairable automatically.");
      }
      const repairsUsed = record.attempts.length - 1;
      if (repairsUsed >= maxRepairs) {
        return finish("failed", `Gates still failing after ${maxRepairs} repair attempt(s).`);
      }
      const diff = agentDiff().text;
      attempt = await runAgent(
        "macaque",
        buildRepairPrompt({ ...brief, diff, failures: describeFailures(attempt.gates), attempt: repairsUsed + 1, maxAttempts: maxRepairs }),
        MACAQUE_SYSTEM_PROMPT,
      );
    }
  } catch (err) {
    if (opts.signal?.aborted) return finish("cancelled", "Interrupted.");
    if (err instanceof GateSetupError) return finish("failed", err.message);
    finish("error", (err as Error).message);
    throw err;
  }
}
